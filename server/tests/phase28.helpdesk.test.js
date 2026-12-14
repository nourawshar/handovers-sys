'use strict';
/**
 * Phase 28 — card BE-28: the IT help desk role.
 *
 * `IT_HELPDESK` is the owner handing the system to an IT colleague: FULL data entry across the whole clinic
 * (hospital AND call-center rooms) and NO settings, NO reports and NO passwords. This suite proves both halves:
 *
 *   POSITIVE — assets in a hospital room and in a call-center room (create / edit / archive), an employee, a room
 *              and a department (create / edit / delete), an account, a generic assignment + a phone handover + a
 *              DRAFT that is activated, and a return.
 *   NEGATIVE — categories and the custom-column designer, reports and the report export, users, the audit trail,
 *              backup export/preview/apply, the Excel import (template + preview), the proposal import, the admin
 *              purge and the accounts reveal (`GET /accounts/:id/decrypt`, the endpoint behind the UI's "reveal"
 *              eye) — every one of them a 403 with the STANDARD forbidden body.
 *   SHAPE    — the accounts list he reads carries `hasPassword` and a mask, never a password (no `passwordEnc`).
 *   REGRESSION — a MANAGER still cannot write assets or categories: this role must not leak permissions to others.
 *
 * Talks to a RUNNING server over HTTP only (BASE_URL) and cleans its own rows through Prisma, so the file can be
 * run twice. Point it at your own server + scratch database, never at the dev server behind :4000 or handovers_dev:
 *
 *   createdb p28hd
 *   DATABASE_URL='postgresql://postgres@localhost:5433/p28hd?schema=public' npx prisma migrate deploy && npm run seed
 *   DATABASE_URL='…same…' LOGIN_RATE_LIMIT=1000 PORT=3188 node src/server.js &
 *   DATABASE_URL='…same…' BASE_URL=http://localhost:3188 node --test tests/phase28.helpdesk.test.js
 *
 * The suite sets the passwords of the seed users it logs in as on its own scratch database, so it does not need
 * SEED_*_PASSWORD.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const argon2 = require('argon2');

const BASE = process.env.BASE_URL || '';
if (!BASE) throw new Error('phase28.helpdesk.test.js needs BASE_URL (your own server, e.g. http://localhost:3188)');
if (new URL(BASE).port === '4000') throw new Error('refusing to run against :4000 (the shared dev server) — start your own server on another port');

const DB_URL = process.env.DATABASE_URL || '';
if (!DB_URL) throw new Error('phase28.helpdesk.test.js needs DATABASE_URL (your own scratch database)');
if (/handovers_dev/.test(DB_URL)) throw new Error('refusing to touch handovers_dev — use a scratch database');

const prisma = require('../src/db');

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const MASK = '••••••••';
/** The one body every RBAC refusal sends (middleware/rbac.js → utils/errors.js forbidden()). */
const FORBIDDEN = {
  code: 'FORBIDDEN',
  message: 'You do not have permission to perform this action',
  key: 'forbidden',
  params: {},
};

/* ───────────────────────────── tiny API client (same shape as the other suites) ───────────────────────────── */

const PW = { admin: 'Admin#12345', manager: 'Manager#12345', helpdesk: 'Helpdesk#12345' };

class Client {
  constructor() {
    this.cookies = {};
  }
  cookieHeader() {
    return Object.entries(this.cookies)
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }
  takeCookies(res) {
    for (const sc of res.headers.getSetCookie()) {
      const [pair] = sc.split(';');
      const i = pair.indexOf('=');
      const v = pair.slice(i + 1);
      if (v) this.cookies[pair.slice(0, i)] = v;
      else delete this.cookies[pair.slice(0, i)];
    }
  }
  async req(method, path, { body } = {}) {
    const headers = { Cookie: this.cookieHeader() };
    if (body) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${BASE}/api/v1${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
    this.takeCookies(res);
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: res.status, body: json };
  }
  /** Multipart upload — the import/backup routes only read `req.file` + text fields. */
  async upload(path, fields = {}, filename = 'probe.xlsx') {
    const fd = new FormData();
    fd.append('file', new Blob([Buffer.from('not a real workbook')], { type: XLSX }), filename);
    for (const [k, v] of Object.entries(fields)) fd.append(k, String(v));
    const res = await fetch(`${BASE}/api/v1${path}`, { method: 'POST', headers: { Cookie: this.cookieHeader() }, body: fd });
    this.takeCookies(res);
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: res.status, body: json };
  }
}

const sessions = new Map();
function as(username) {
  if (!sessions.has(username)) {
    const c = new Client();
    sessions.set(
      username,
      (async () => {
        const r = await c.req('POST', '/auth/login', { body: { username, password: PW[username] } });
        assert.equal(r.status, 200, `login ${username}: ${JSON.stringify(r.body)}`);
        return c;
      })(),
    );
  }
  return sessions.get(username);
}

/** Assert a 403 with the ONE standard body, and hand it back (the DoD pastes one of these). */
async function expect403(client, method, path, body) {
  const r = await client.req(method, path, body === undefined ? {} : { body });
  assert.equal(r.status, 403, `${method} ${path}: expected 403, got ${r.status} ${JSON.stringify(r.body)}`);
  assert.deepEqual(r.body, { error: FORBIDDEN }, `${method} ${path}: the standard forbidden body`);
  return r.body;
}

/** The multipart twin of expect403 (the upload wrapper runs before the guard on some import routes). */
async function expect403Upload(client, path, fields = {}) {
  const r = await client.upload(path, fields);
  assert.equal(r.status, 403, `POST ${path}: expected 403, got ${r.status} ${JSON.stringify(r.body)}`);
  assert.deepEqual(r.body, { error: FORBIDDEN }, `POST ${path}: the standard forbidden body`);
  return r.body;
}

/* ───────────────────────────── fixture ───────────────────────────── */

const RUN = Date.now().toString(36);
const NAME_PREFIX = 'P28HD '; // every asset / employee / department this suite creates
const ROOM_PREFIX = 'P28HD-'; // every room it creates
const ACCOUNT_PREFIX = 'p28hd-'; // every account identifier it creates
const TAG = `${NAME_PREFIX}${RUN}`;

let seq = 0;
const imei = () => `35${String(Date.now()).slice(-9)}${String(seq++).padStart(4, '0')}`; // 15 digits, unique per call
const uuid = () => randomUUID();

const fx = { phones: null, laptops: null, tr1: null, callCenterDept: null, assetCodes: [], assignmentCodes: [] };
let forbiddenBody = null; // the first refusal, kept for the DoD log line

/** Delete everything this suite owns (also re-runnable after a crashed run). */
async function cleanup() {
  const assets = await prisma.asset.findMany({ where: { name: { startsWith: NAME_PREFIX } }, select: { id: true } });
  const assetIds = assets.map((a) => a.id);
  const rows = assetIds.length
    ? await prisma.assignment.findMany({
        where: { OR: [{ assetId: { in: assetIds } }, { items: { some: { assetId: { in: assetIds } } } }] },
        select: { id: true },
      })
    : [];
  if (rows.length) {
    const ids = rows.map((r) => r.id);
    await prisma.account.updateMany({ where: { currentAssignmentId: { in: ids } }, data: { currentAssignmentId: null } });
    await prisma.assignmentTimelineEntry.deleteMany({ where: { assignmentId: { in: ids } } }); // RESTRICT
    await prisma.returnRecord.deleteMany({ where: { assignmentId: { in: ids } } });
    await prisma.assignment.deleteMany({ where: { id: { in: ids } } }); // items + phone details cascade
  }
  if (assetIds.length) await prisma.asset.deleteMany({ where: { id: { in: assetIds } } });
  await prisma.account.deleteMany({ where: { identifier: { startsWith: ACCOUNT_PREFIX } } });
  await prisma.employee.deleteMany({ where: { fullName: { startsWith: NAME_PREFIX } } });
  await prisma.room.deleteMany({ where: { code: { startsWith: ROOM_PREFIX } } });
  await prisma.departmentTeam.deleteMany({ where: { name: { startsWith: NAME_PREFIX } } });
}

before(async () => {
  // The seed passwords come from SEED_* env vars, which this suite does not know: set known ones on this scratch DB
  // (argon2id, the same parameters the seed uses).
  const hash = (p) => argon2.hash(p, { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 });
  for (const username of Object.keys(PW)) {
    await prisma.user.update({ where: { username }, data: { passwordHash: await hash(PW[username]) } });
  }
  await cleanup();

  const helpdesk = await prisma.user.findUnique({ where: { username: 'helpdesk' } });
  assert.ok(helpdesk, 'the seed has the helpdesk user (prisma/seed.js)');
  assert.equal(helpdesk.role, 'IT_HELPDESK');

  fx.phones = await prisma.assetCategory.findFirst({ where: { name: 'Phones' } });
  fx.laptops = await prisma.assetCategory.findFirst({ where: { name: 'Laptops' } });
  fx.tr1 = await prisma.room.findUnique({ where: { code: 'TR1' } });
  fx.callCenterDept = await prisma.departmentTeam.findFirst({ where: { name: 'Call Center' } });
  for (const [label, row] of Object.entries({ phones: fx.phones, laptops: fx.laptops, tr1: fx.tr1, callCenterDept: fx.callCenterDept })) {
    assert.ok(row, `the seed is loaded (${label})`);
  }
  assert.notEqual(fx.tr1.teamType, 'HOSPITAL', 'TR1 is the seeded call-center room; the hospital room is created below');

  await as('helpdesk');
  await as('admin');
  await as('manager');
});

after(async () => {
  await cleanup();
  await prisma.$disconnect();
  console.log(`\n[paste for the card] first 403 body: ${JSON.stringify(forbiddenBody)}`);
});

/* ───────────────────────────── 1. the role itself ───────────────────────────── */

test('the helpdesk user is IT_HELPDESK with the unrestricted (roomId null, scope null) shape', async () => {
  const hd = await as('helpdesk');

  const me = await hd.req('GET', '/auth/me');
  assert.equal(me.status, 200, JSON.stringify(me.body));
  assert.equal(me.body.user.role, 'IT_HELPDESK');
  assert.equal(me.body.user.roomId, null, 'no room: the desk works across the whole clinic');
  assert.equal(me.body.scope.allRooms, true, 'the session reports every room reachable');
  assert.equal(me.body.scope.roomId, null);

  // Same shape as ADMIN / MANAGER, NOT the TEAM_LEADER (OWN_ROOM) shape.
  const row = await prisma.user.findUnique({ where: { username: 'helpdesk' }, select: { role: true, roomId: true, scope: true } });
  assert.deepEqual(row, { role: 'IT_HELPDESK', roomId: null, scope: null });
});

/* ───────────────────────────── 2. people & places: create / edit / delete ───────────────────────────── */

let hospitalRoom = null;

test('a room can be created (a HOSPITAL room), edited and deleted', async () => {
  const hd = await as('helpdesk');

  const created = await hd.req('POST', '/rooms', { body: { code: `${ROOM_PREFIX}${RUN}-H`, teamType: 'HOSPITAL' } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.data.teamType, 'HOSPITAL', 'the desk may create a hospital room, not only call-center ones');
  hospitalRoom = created.body.data.id;

  // Edit: a rename plus a team-type change, both accepted and stored.
  const edited = await hd.req('PATCH', `/rooms/${hospitalRoom}`, { body: { code: `${ROOM_PREFIX}${RUN}-H2` } });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  assert.equal(edited.body.data.code, `${ROOM_PREFIX}${RUN}-H2`);

  // Delete a disposable one (the room above is kept for the asset test).
  const extra = await hd.req('POST', '/rooms', { body: { code: `${ROOM_PREFIX}${RUN}-DEL`, teamType: 'CALLCENTER' } });
  assert.equal(extra.status, 201, JSON.stringify(extra.body));
  const deleted = await hd.req('DELETE', `/rooms/${extra.body.data.id}`);
  assert.equal(deleted.status, 204, JSON.stringify(deleted.body));
});

test('a department can be created, edited and deleted', async () => {
  const hd = await as('helpdesk');

  const created = await hd.req('POST', '/departments', { body: { name: `${TAG} Dept`, type: 'HOSPITAL' } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = created.body.data.id;

  const edited = await hd.req('PATCH', `/departments/${id}`, { body: { name: `${TAG} Dept renamed`, sortOrder: 5 } });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  assert.equal(edited.body.data.name, `${TAG} Dept renamed`);
  assert.equal(edited.body.data.sortOrder, 5);

  const deleted = await hd.req('DELETE', `/departments/${id}`);
  assert.equal(deleted.status, 204, JSON.stringify(deleted.body));
});

test('an employee can be created, edited and deleted', async () => {
  const hd = await as('helpdesk');

  const created = await hd.req('POST', '/employees', {
    body: { fullName: `${TAG} Temp Person`, departmentTeamId: fx.callCenterDept.id, roomId: fx.tr1.id },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = created.body.data.id;

  const edited = await hd.req('PATCH', `/employees/${id}`, { body: { fullName: `${TAG} Temp Person 2`, phoneContact: '0555 000 00 00' } });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  assert.equal(edited.body.data.fullName, `${TAG} Temp Person 2`);
  assert.equal(edited.body.data.phoneContact, '0555 000 00 00');

  const deleted = await hd.req('DELETE', `/employees/${id}`);
  assert.equal(deleted.status, 204, JSON.stringify(deleted.body));
});

/* ───────────────────────────── 3. assets: both sides of the clinic ───────────────────────────── */

test('an asset can be created in a hospital room and in a call-center room, edited and archived', async () => {
  const hd = await as('helpdesk');

  const hospitalAsset = await hd.req('POST', '/assets', {
    body: { categoryId: fx.phones.id, name: `${TAG} hospital phone`, roomId: hospitalRoom, phone: { imei: imei() } },
  });
  assert.equal(hospitalAsset.status, 201, JSON.stringify(hospitalAsset.body));
  assert.match(hospitalAsset.body.data.code, /^PHN-\d{6}$/, 'the asset got its own code from the category prefix');
  assert.equal(hospitalAsset.body.data.roomId, hospitalRoom);
  fx.assetCodes.push(hospitalAsset.body.data.code);

  const callCenterAsset = await hd.req('POST', '/assets', {
    body: { categoryId: fx.phones.id, name: `${TAG} call-center phone`, roomId: fx.tr1.id, phone: { imei: imei() } },
  });
  assert.equal(callCenterAsset.status, 201, JSON.stringify(callCenterAsset.body));
  assert.equal(callCenterAsset.body.data.roomId, fx.tr1.id, 'the desk may put an asset in a call-center room');
  fx.assetCodes.push(callCenterAsset.body.data.code);

  const edited = await hd.req('PATCH', `/assets/${hospitalAsset.body.data.id}`, { body: { notes: 'edited by the IT help desk', condition: 'FAIR' } });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  assert.equal(edited.body.data.notes, 'edited by the IT help desk');
  assert.equal(edited.body.data.condition, 'FAIR');

  const archived = await hd.req('DELETE', `/assets/${callCenterAsset.body.data.id}`);
  assert.equal(archived.status, 200, JSON.stringify(archived.body));
  assert.equal(archived.body.data.archived, true);
  assert.equal(archived.body.data.status, 'DISPOSED');
});

/* ───────────────────────────── 4. assignments: generic + phone + draft→active + return ───────────────────────────── */

test('a generic assignment, a phone handover and a DRAFT→ACTIVE handover can be created, and one returned', async () => {
  const hd = await as('helpdesk');

  // The employee who holds the handovers — the desk creates them too (data entry, not settings).
  const employee = await hd.req('POST', '/employees', {
    body: { fullName: `${TAG} Holder`, departmentTeamId: fx.callCenterDept.id },
  });
  assert.equal(employee.status, 201, JSON.stringify(employee.body));
  const employeeId = employee.body.data.id;

  // A generic (non-phone) handover.
  const laptop = await hd.req('POST', '/assets', { body: { categoryId: fx.laptops.id, name: `${TAG} laptop` } });
  assert.equal(laptop.status, 201, JSON.stringify(laptop.body));
  fx.assetCodes.push(laptop.body.data.code);
  const generic = await hd.req('POST', '/assignments/generic', {
    body: { type: 'LAPTOP', employeeId, assetId: laptop.body.data.id },
  });
  assert.equal(generic.status, 201, JSON.stringify(generic.body));
  assert.equal(generic.body.data.status, 'ACTIVE');
  assert.match(generic.body.data.assignmentCode, /^A-\d{6}$/);

  // A phone handover (the wizard's POST /assignments/phone).
  const phone = await hd.req('POST', '/assets', {
    body: { categoryId: fx.phones.id, name: `${TAG} handover phone`, phone: { imei: imei() } },
  });
  assert.equal(phone.status, 201, JSON.stringify(phone.body));
  fx.assetCodes.push(phone.body.data.code);
  const handover = await hd.req('POST', '/assignments/phone', { body: { employeeId, phoneAssetId: phone.body.data.id } });
  assert.equal(handover.status, 201, JSON.stringify(handover.body));
  assert.equal(handover.body.data.status, 'ACTIVE');
  assert.equal(handover.body.data.type, 'PHONE');

  // A DRAFT, then activated (the "create/edit drafts, activate" half of the card).
  const laptop2 = await hd.req('POST', '/assets', { body: { categoryId: fx.laptops.id, name: `${TAG} laptop draft` } });
  assert.equal(laptop2.status, 201, JSON.stringify(laptop2.body));
  fx.assetCodes.push(laptop2.body.data.code);
  const draft = await hd.req('POST', '/assignments', { body: { type: 'LAPTOP', employeeId, assetId: laptop2.body.data.id } });
  assert.equal(draft.status, 201, JSON.stringify(draft.body));
  assert.equal(draft.body.data.status, 'DRAFT');
  const activated = await hd.req('POST', `/assignments/${draft.body.data.id}/activate`);
  assert.equal(activated.status, 200, JSON.stringify(activated.body));
  assert.equal(activated.body.data.status, 'ACTIVE');

  // Return one (the generic one).
  const returned = await hd.req('POST', `/assignments/${generic.body.data.id}/return`, { body: {} });
  assert.equal(returned.status, 200, JSON.stringify(returned.body));
  assert.equal(returned.body.data.status, 'RETURNED');
  assert.equal(returned.body.data.assignmentCode, generic.body.data.assignmentCode);

  fx.assignmentCodes.push(generic.body.data.assignmentCode, handover.body.data.assignmentCode, draft.body.data.assignmentCode);
  console.log(
    `\n[paste for the card] created asset codes: ${fx.assetCodes.join(', ')}` +
      `\n[paste for the card] created assignment codes: ${fx.assignmentCodes.join(', ')} (returned: ${returned.body.data.assignmentCode})`,
  );
});

/* ───────────────────────────── 5. accounts: create, read masked ───────────────────────────── */

test('an account can be created, and the list he reads masks every password', async () => {
  const hd = await as('helpdesk');

  const identifier = `${ACCOUNT_PREFIX}${RUN}-mail@clinic.local`;
  const created = await hd.req('POST', '/accounts', {
    body: { kind: 'GMAIL', identifier, email: identifier, password: 'P28HD-Pass-1!', subcategory: `${TAG} mailbox` },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.data.password, MASK, 'the answer already masks the password');
  assert.equal(created.body.data.hasPassword, true);

  const list = await hd.req('GET', `/accounts?q=${encodeURIComponent(RUN)}`);
  assert.equal(list.status, 200, JSON.stringify(list.body));
  assert.ok(list.body.data.length >= 1, JSON.stringify(list.body));

  for (const row of list.body.data) {
    assert.equal(row.password, MASK, `row ${row.identifier}: the password is the mask`);
    assert.equal(typeof row.hasPassword, 'boolean', `row ${row.identifier}: hasPassword is stated`);
    assert.ok(!('passwordEnc' in row), `row ${row.identifier}: the encrypted blob never leaves the server`);
  }
  assert.ok(!JSON.stringify(list.body).includes('P28HD-Pass-1!'), 'the plaintext password is not in the payload');

  // …and still no reveal: the decrypt endpoint behind the UI's "reveal" eye is ADMIN only.
  const refused = await expect403(hd, 'GET', `/accounts/${created.body.data.id}/decrypt`);
  forbiddenBody = forbiddenBody ?? refused;
  const adminReveal = await (await as('admin')).req('GET', `/accounts/${created.body.data.id}/decrypt`);
  assert.equal(adminReveal.status, 200, JSON.stringify(adminReveal.body));
  assert.equal(adminReveal.body.data.password, 'P28HD-Pass-1!', 'ADMIN still reveals it: the endpoint itself works');
});

/* ───────────────────────────── 6. negative: no settings, no reports, no passwords ───────────────────────────── */

test('the help desk cannot create, edit or delete categories — nor design custom columns', async () => {
  const hd = await as('helpdesk');
  const phones = fx.phones;

  forbiddenBody = forbiddenBody ?? (await expect403(hd, 'POST', '/asset-categories', { name: `${TAG} Category`, codePrefix: 'P28' }));
  await expect403(hd, 'PATCH', `/asset-categories/${phones.id}`, { name: `${TAG} Renamed` });
  await expect403(hd, 'DELETE', `/asset-categories/${phones.id}`);
  // The custom-column designer lives on the same hidden Settings page — same answer.
  await expect403(hd, 'POST', `/asset-categories/${phones.id}/fields`, { key: 'probe', label: 'Probe' });
  await expect403(hd, 'PATCH', `/asset-categories/fields/${uuid()}`, { label: 'Probe' });
  await expect403(hd, 'DELETE', `/asset-categories/fields/${uuid()}`);

  // Reading the list stays open: the asset form needs it.
  const list = await hd.req('GET', '/asset-categories');
  assert.equal(list.status, 200, JSON.stringify(list.body));
  assert.ok(list.body.data.length >= 1);
});

test('the help desk sees no reports and cannot export them', async () => {
  const hd = await as('helpdesk');
  await expect403(hd, 'GET', '/reports/who-has-what');
  await expect403(hd, 'GET', '/reports/who-has-what/export');
});

test('the help desk cannot list or create users, nor read the audit trail', async () => {
  const hd = await as('helpdesk');
  await expect403(hd, 'GET', '/users');
  await expect403(hd, 'POST', '/users', {
    username: `p28hd-${RUN}`,
    password: 'Some-Pass-123',
    fullName: `${TAG} Sock Puppet`,
    role: 'ADMIN',
  });
  await expect403(hd, 'GET', '/audit-logs');
});

test('the help desk cannot export/restore a backup, import Excel, import a proposal or purge', async () => {
  const hd = await as('helpdesk');

  await expect403(hd, 'POST', '/backup/export', { passphrase: 'a-long-passphrase', includePhotos: false, includePasswords: false });
  await expect403(hd, 'POST', '/backup/preview', { passphrase: 'a-long-passphrase' });
  await expect403(hd, 'POST', '/backup/apply', { passphrase: 'a-long-passphrase' });

  await expect403(hd, 'GET', '/import/template?type=assets');
  await expect403Upload(hd, '/import/preview', { type: 'assets' });
  await expect403Upload(hd, '/assignments/import/preview', {});

  await expect403(hd, 'POST', '/admin/purge/preview', { entity: 'assets', filter: {} });
  await expect403(hd, 'POST', '/admin/purge/apply', { entity: 'assets', filter: {} });
});

test('a MANAGER still cannot write assets or categories (no permission leaked to other roles)', async () => {
  const manager = await as('manager');
  await expect403(manager, 'POST', '/assets', { categoryId: fx.laptops.id, name: `${TAG} manager asset` });
  await expect403(manager, 'POST', '/asset-categories', { name: `${TAG} manager category` });
  // …while the role it always had (read + export) is untouched.
  const read = await manager.req('GET', '/assets?q=P28HD');
  assert.equal(read.status, 200, JSON.stringify(read.body));
});
