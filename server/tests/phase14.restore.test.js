'use strict';
/**
 * Phase 14 — card BE-B2 (docs/PHASE_14_BACKUP_IMPORT.md §B): POST /backup/preview + POST /backup/apply.
 *
 * Talks to a RUNNING server over HTTP (BASE_URL) whose database the test also reads through Prisma (DATABASE_URL) —
 * both must be a throw-away, freshly seeded scratch database, never the shared dev DB behind :4000 / handovers_dev:
 *
 *   node /path/to/mkdb.js p14_restore          # or `createdb p14_restore`
 *   DATABASE_URL='postgresql://postgres@localhost:5432/p14_restore?schema=public' npx prisma migrate deploy && npm run seed
 *   DATABASE_URL='…same…' UPLOAD_DIR=/tmp/p14_uploads PORT=3115 node src/server.js
 *   DATABASE_URL='…same…' UPLOAD_DIR=/tmp/p14_uploads BASE_URL=http://localhost:3115 node --test tests/phase14.restore.test.js
 *
 * The runner must share the server's UPLOAD_DIR: the test deletes a photo file (and its row) and asserts the restore
 * writes the bytes back.
 *
 * One test creates a database of its own next to it (needs CREATEDB), migrates it, adds a single ADMIN user and starts
 * a second server on BASE_URL's port + 1 with an empty UPLOAD_DIR — the "restore into an empty database" round trip.
 *
 * What is covered:
 *   - a rich fixture (2 rooms + 3 spare rooms, 3 employees, a phone + charger + Bitrix account, an ACTIVE assignment,
 *     a returned assignment with return record + comparison fields, 2 photos) exported with BE-B1;
 *   - preview: update (same id), conflict (natural key owned by another id), create (row deleted since the export);
 *   - apply with skip / update / new decisions: counts, asset codes, assignment codes, items, byte-identical photos;
 *   - a second apply of the same file with all-skip changes nothing;
 *   - restore into an EMPTY database reproduces the export's table-by-table counts, codes and photo bytes;
 *   - wrong passphrase → 400 (no stack trace), a non-admin → 403, garbage upload → 400, an account with an
 *     undecryptable password restores with an empty one and a warning.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const { PrismaClient } = require('@prisma/client');
const argon2 = require('argon2');

const BASE = process.env.BASE_URL || '';
if (!BASE) throw new Error('phase14.restore.test.js needs BASE_URL (your own server, e.g. http://localhost:3115)');
if (new URL(BASE).port === '4000') throw new Error('refusing to run against :4000 (the shared dev server) — start your own server on another port');

const DB_URL = process.env.DATABASE_URL || '';
if (!DB_URL) throw new Error('phase14.restore.test.js needs DATABASE_URL (your own scratch database)');
if (/handovers_dev/.test(DB_URL)) throw new Error('refusing to run against handovers_dev — use a scratch database');

const prisma = require('../src/db');
const backup = require('../src/services/backup.service');
const { encrypt, decrypt } = require('../src/utils/crypto');

const SERVER_DIR = path.join(__dirname, '..');
const UPLOAD_ROOT = path.resolve(process.env.UPLOAD_DIR || path.join(SERVER_DIR, 'uploads'));
const EMPTY_PORT = Number(process.env.EMPTY_PORT || Number(new URL(BASE).port) + 1);

/* ───────────────────────── tiny API client ───────────────────────── */

const PW = { admin: 'Admin#12345', 'tl.tr1': 'Leader#12345' };

class Client {
  constructor(base = BASE) {
    this.base = base;
    this.cookies = {};
  }
  cookieHeader() {
    return Object.entries(this.cookies).map(([k, v]) => `${k}=${v}`).join('; ');
  }
  absorb(res) {
    for (const sc of res.headers.getSetCookie()) {
      const [pair] = sc.split(';');
      const i = pair.indexOf('=');
      const v = pair.slice(i + 1);
      if (v) this.cookies[pair.slice(0, i)] = v;
      else delete this.cookies[pair.slice(0, i)];
    }
  }
  async req(method, url, { body } = {}) {
    const headers = { Cookie: this.cookieHeader() };
    if (body) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${this.base}/api/v1${url}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
    this.absorb(res);
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: res.status, body: json, headers: res.headers };
  }
  async binary(method, url, body) {
    const res = await fetch(`${this.base}/api/v1${url}`, {
      method,
      headers: { Cookie: this.cookieHeader(), 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    this.absorb(res);
    return { status: res.status, headers: res.headers, buffer: Buffer.from(await res.arrayBuffer()) };
  }
  /** multipart upload of a backup file + its text fields (passphrase, decisions). */
  async backupRequest(url, bytes, fields = {}) {
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) if (v !== undefined) form.append(k, typeof v === 'string' ? v : JSON.stringify(v));
    form.append('file', new Blob([bytes], { type: 'application/octet-stream' }), 'handovers.hvsbackup');
    const res = await fetch(`${this.base}/api/v1${url}`, { method: 'POST', headers: { Cookie: this.cookieHeader() }, body: form });
    this.absorb(res);
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: res.status, body: json, headers: res.headers };
  }
  async uploadPhotos(url, bytes, type) {
    const form = new FormData();
    form.append('type', type);
    form.append('photos', new Blob([bytes], { type: 'image/png' }), 'p14.png');
    const res = await fetch(`${this.base}/api/v1${url}`, { method: 'POST', headers: { Cookie: this.cookieHeader() }, body: form });
    this.absorb(res);
    return { status: res.status, body: await res.json() };
  }
}

const sessions = new Map();
function as(username, base = BASE) {
  const key = `${base}|${username}`;
  if (!sessions.has(key)) {
    sessions.set(
      key,
      (async () => {
        const c = new Client(base);
        const r = await c.req('POST', '/auth/login', { body: { username, password: PW[username] } });
        assert.equal(r.status, 200, `login ${username}: ${JSON.stringify(r.body)}`);
        return c;
      })(),
    );
  }
  return sessions.get(key);
}

/* ───────────────────────── fixtures ───────────────────────── */

const RUN = Date.now().toString(36);
const PASSPHRASE = `P14 restore ${RUN}!`;
const IMEI = `3539${String(Date.now()).slice(-10)}`;
const made = { rooms: [], employees: [], assets: [], accounts: [], assignments: [] };
const f = {}; // fixture ids
let exported = null; // { buffer, manifest, data }
const photoBytes = {}; // photo id → the bytes that were uploaded
let emptyDb = null; // { name, url, dir, child, client, prisma }

/** A file that starts like a PNG (the upload service sniffs magic bytes) but carries our run tag. */
const pngBytes = (label) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(`P14 restore ${RUN} ${label}`, 'utf8')]);

async function post(url, body, bucket) {
  const a = await as('admin');
  const r = await a.req('POST', url, { body });
  assert.equal(r.status, 201, `POST ${url} → ${r.status} ${JSON.stringify(r.body)}`);
  if (bucket) bucket.push(r.body.data.id);
  return r.body.data;
}

const countRows = async (db = prisma) => ({
  departments: await db.departmentTeam.count(),
  rooms: await db.room.count(),
  categories: await db.assetCategory.count(),
  categoryFields: await db.assetCategoryField.count(),
  employees: await db.employee.count(),
  accounts: await db.account.count(),
  workIdentities: await db.workIdentity.count(),
  assets: await db.asset.count(),
  customValues: await db.assetCustomFieldValue.count(),
  phoneDetails: await db.phoneDetail.count(),
  phoneAssignmentDetails: await db.phoneAssignmentDetail.count(),
  assignments: await db.assignment.count(),
  assignmentItems: await db.assignmentItem.count(),
  returnRecords: await db.returnRecord.count(),
  comparisonFields: await db.returnComparisonField.count(),
  timelineEntries: await db.assignmentTimelineEntry.count(),
  photos: await db.photo.count(),
});

/** Everything a no-op restore must leave exactly as it is. */
async function snapshot(db = prisma) {
  const by = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  return {
    counts: await countRows(db),
    assetCodes: (await db.asset.findMany({ select: { code: true }, orderBy: { code: 'asc' } })).map((r) => r.code),
    assignmentCodes: (await db.assignment.findMany({ select: { assignmentCode: true }, orderBy: { assignmentCode: 'asc' } })).map((r) => r.assignmentCode),
    roomCodes: (await db.room.findMany({ select: { code: true }, orderBy: { code: 'asc' } })).map((r) => r.code).sort(by),
    employeeNames: (await db.employee.findMany({ select: { fullName: true }, orderBy: { fullName: 'asc' } })).map((r) => r.fullName),
  };
}

before(async () => {
  const a = await as('admin');
  const depts = (await a.req('GET', '/departments')).body.data;
  const cats = (await a.req('GET', '/asset-categories?includeInactive=true')).body.flat;
  const dept = depts.find((d) => d.name === 'Banko') ?? depts[0];
  const laptops = cats.find((c) => c.name === 'Laptops');
  const chargers = cats.find((c) => c.name === 'Charger Cables') ?? laptops;
  const phones = cats.find((c) => c.name === 'Phones') ?? laptops;
  assert.ok(laptops, 'seed category Laptops');

  // 2 rooms with people + 3 spare rooms that only exist to carry the conflict cases.
  const roomA = await post('/rooms', { code: `P14R-A-${RUN}` }, made.rooms);
  const roomB = await post('/rooms', { code: `P14R-B-${RUN}` }, made.rooms);
  const spare = [];
  for (const letter of ['C', 'D', 'E']) spare.push(await post('/rooms', { code: `P14R-${letter}-${RUN}`, teamType: 'CALLCENTER' }, made.rooms));

  const empA1 = await post('/employees', { fullName: `P14R ${RUN} Employee One`, departmentTeamId: dept.id, roomId: roomA.id }, made.employees);
  const empA2 = await post('/employees', { fullName: `P14R ${RUN} Employee Two`, departmentTeamId: dept.id, roomId: roomA.id }, made.employees);
  const empB1 = await post('/employees', { fullName: `P14R ${RUN} Employee Three`, departmentTeamId: dept.id, roomId: roomB.id }, made.employees);

  // The phone (IMEI travels as a phoneDetail), its charger, and the Bitrix account the handover binds.
  const phone = await post('/assets', {
    categoryId: phones.id,
    name: `P14R ${RUN} phone`,
    roomId: roomA.id,
    serialNumber: `SN-PHONE-${RUN}`,
    phone: { imei: IMEI, make: 'Samsung', model: 'Galaxy A12', storage: '64 GB' },
  }, made.assets);
  const cable = await post('/assets', { categoryId: chargers.id, name: `P14R ${RUN} charger cable`, roomId: roomA.id }, made.assets);
  const laptop = await post('/assets', { categoryId: laptops.id, name: `P14R ${RUN} returned laptop`, roomId: roomA.id, serialNumber: `SN-LAP-${RUN}` }, made.assets);
  const bitrix = await post('/accounts', {
    kind: 'BITRIX',
    identifier: `bitrix-${RUN}@example.com`,
    email: `bitrix-${RUN}@example.com`,
    password: 'Bitrix#12345',
    notes: 'p14 restore fixture',
  }, made.accounts);

  // An ACTIVE phone handover (employee + phone + cable + Bitrix + WhatsApp backup slot).
  const active = await post('/assignments/phone', {
    employeeId: empA1.id,
    phoneAssetId: phone.id,
    chargerCableAssetId: cable.id,
    bitrixAccountId: bitrix.id,
    sim1Number: '905321112233',
    wa1PhoneNumber: '905321112233',
    wa1BackupEmail: `wa-${RUN}@example.com`,
    wa1BackupUsedGB: 3.5,
    wa1BackupTotalGB: 15,
    wa1ChatNormalCount: 4500,
    wa1ChatArchivedCount: 120,
    wa1AppVariant: 'BUSINESS',
  }, made.assignments);

  // A second (generic) handover that is returned immediately → ReturnRecord + comparison fields.
  const draft = await post('/assignments/generic', { type: 'LAPTOP', employeeId: empA2.id, assetId: laptop.id, notes: `P14R ${RUN} returned` }, made.assignments);
  const returned = await (await as('admin')).req('POST', `/assignments/${draft.id}/return`, {
    body: { returnCondition: 'FAIR', returnNotes: 'came back scratched', return: { condition: 'POOR' } },
  });
  assert.equal(returned.status, 200, `return: ${JSON.stringify(returned.body)}`);
  assert.ok(returned.body.data.comparison.length > 0, 'the return wrote comparison fields');

  // 2 photos: the phone's gallery + the ACTIVE assignment.
  const photoAsset = (await a.uploadPhotos(`/assets/${phone.id}/photos`, pngBytes('asset photo'), 'FRONT')).body.data[0];
  const photoAssignment = (await a.uploadPhotos(`/assignments/${active.id}/photos`, pngBytes('assignment photo'), 'CONDITION')).body.data[0];
  assert.ok(photoAsset?.id && photoAssignment?.id, 'photo rows');

  Object.assign(f, {
    dept, laptops, roomA, roomB, spare, empA1, empA2, empB1, phone, cable, laptop, bitrix,
    active, returned: draft, photoAsset, photoAssignment,
  });

  // Keep the uploaded bytes: the restore has to bring them back byte for byte.
  for (const id of [photoAsset.id, photoAssignment.id]) {
    const row = await prisma.photo.findUnique({ where: { id } });
    photoBytes[id] = await fs.promises.readFile(path.resolve(UPLOAD_ROOT, row.path));
  }

  /* ── export with BE-B1 (the file every restore test below uses) ── */
  // Room scope = the fixture's five rooms and everything they reference: a deterministic file even when other
  // scratch suites share this database (their rows are in other rooms and stay out of the file).
  const r = await a.binary('POST', '/backup/export', {
    passphrase: PASSPHRASE,
    includePhotos: true,
    includePasswords: true,
    scope: { roomIds: [roomA.id, roomB.id, ...spare.map((room) => room.id)] },
  });
  assert.equal(r.status, 200, `export: ${r.buffer.slice(0, 300).toString('utf8')}`);
  const zip = backup.decryptBackup(r.buffer, PASSPHRASE);
  const entries = backup.readZip(zip);
  const manifest = JSON.parse(entries.find((e) => e.name === 'manifest.json').data.toString('utf8'));
  const data = JSON.parse(entries.find((e) => e.name === 'data.json').data.toString('utf8'));
  exported = { buffer: r.buffer, manifest, data };

  /* ── mutate the database after the export: the three conflict shapes + a deleted photo ── */
  // Spare rooms C/D/E: the exported id is gone, the code now belongs to a row with ANOTHER id.
  f.conflictIds = {};
  for (const [i, room] of spare.entries()) {
    const replacement = crypto.randomUUID();
    await prisma.room.delete({ where: { id: room.id } });
    await prisma.room.create({ data: { id: replacement, code: room.code, teamType: 'HOSPITAL' } });
    f.conflictIds[room.id] = replacement;
  }
  // A skipped record must keep the database's value: rename the charger cable here, the file still has the old name.
  await prisma.asset.update({ where: { id: cable.id }, data: { name: `P14R ${RUN} RENAMED IN DB` } });
  // An updated record must take the file's value back: rename the phone here.
  await prisma.asset.update({ where: { id: phone.id }, data: { name: `P14R ${RUN} TEMP MUTATION` } });
  // Delete the assignment photo row + its file: the preview must call it `create`, the apply must restore both.
  const photoRow = await prisma.photo.findUnique({ where: { id: photoAssignment.id } });
  await prisma.photo.delete({ where: { id: photoAssignment.id } });
  await fs.promises.unlink(path.resolve(UPLOAD_ROOT, photoRow.path));
  assert.equal(fs.existsSync(path.resolve(UPLOAD_ROOT, photoRow.path)), false, 'photo file deleted before the restore');
});

after(async () => {
  const a = await as('admin');
  for (const id of made.assignments) await a.req('POST', `/assignments/${id}/return`, { body: { returnCondition: 'GOOD' } }); // 409 once returned — fine
  for (const id of made.accounts) await a.req('DELETE', `/accounts/${id}`);
  // Photos: the files AND the rows (an assignment photo is not removed by the asset delete — a leftover row with no
  // file would make the next run's export report it as missing).
  for (const id of [f.photoAsset?.id, f.photoAssignment?.id]) {
    const row = await prisma.photo.findUnique({ where: { id } }).catch(() => null);
    if (!row) continue;
    await fs.promises.unlink(path.resolve(UPLOAD_ROOT, row.path)).catch(() => {});
    await prisma.photo.delete({ where: { id } }).catch(() => {});
  }
  for (const id of made.assets) await a.req('DELETE', `/assets/${id}`);
  for (const id of made.employees) await a.req('DELETE', `/employees/${id}`);
  for (const id of made.rooms) await a.req('DELETE', `/rooms/${id}`); // 409 while something still references the room — fine

  if (emptyDb?.child) emptyDb.child.kill('SIGKILL');
  if (emptyDb) {
    await emptyDb.prisma.$disconnect().catch(() => {});
    await prisma.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${emptyDb.name}" WITH (FORCE)`).catch(() => {});
    await fs.promises.rm(emptyDb.dir, { recursive: true, force: true }).catch(() => {});
  }
  await prisma.$disconnect();
});

/* ───────────────────────── helpers over the restore API ───────────────────────── */

const byId = (rows) => new Map(rows.map((r) => [r.id, r]));

async function preview(buffer, passphrase = PASSPHRASE) {
  const r = await (await as('admin')).backupRequest('/backup/preview', buffer, { passphrase });
  return r;
}

async function apply(buffer, decisions, passphrase = PASSPHRASE) {
  const r = await (await as('admin')).backupRequest('/backup/apply', buffer, {
    passphrase,
    decisions: decisions === undefined ? undefined : JSON.stringify(decisions),
  });
  return r;
}

/** Every decision the preview can offer, as `skip` — the "apply and change nothing" payload. */
function allSkip(previewData) {
  const out = {};
  for (const [entity, rows] of Object.entries(previewData.entities)) {
    if (!rows.length) continue;
    out[entity] = Object.fromEntries(rows.map((row) => [row.id, 'skip']));
  }
  return out;
}

/* ───────────────────────── preview ───────────────────────── */

test('preview lists every file row as create / update / conflict, with a summary per entity type', async () => {
  const r = await preview(exported.buffer);
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 500));
  const body = r.body.data;
  const fileRows = Object.values(exported.data).reduce((n, list) => n + list.length, 0);

  assert.equal(body.manifest.format, 1);
  assert.equal(body.manifest.app, 'handovers-sys');
  assert.deepEqual(body.manifest.scope, exported.manifest.scope);
  assert.deepEqual(body.manifest.scope.roomIds.sort(), f.spare.concat([f.roomA, f.roomB]).map((r) => r.id).sort());

  const rooms = byId(body.entities.rooms);
  assert.equal(body.entities.rooms.length, 5, 'rooms A, B and the three spares are in the file');
  assert.equal(rooms.get(f.roomA.id).action, 'update', 'same id → update (even though nothing changed)');
  assert.match(rooms.get(f.roomA.id).reason, /already exists/i);
  assert.equal(rooms.get(f.roomA.id).naturalKey, f.roomA.code);

  for (const room of f.spare) {
    const row = rooms.get(room.id);
    assert.equal(row.action, 'conflict', `spare room ${room.code} must be a conflict`);
    assert.match(row.reason, /different id/i);
    assert.ok(row.reason.includes(f.conflictIds[room.id]), 'the reason names the record that owns the code');
    assert.equal(row.label, `Room ${room.code}`);
  }

  const employees = byId(body.entities.employees);
  assert.equal(employees.get(f.empA1.id).action, 'update');
  assert.equal(employees.get(f.empA1.id).naturalKey, `P14R ${RUN} Employee One · ${f.roomA.code}`);

  const assets = byId(body.entities.assets);
  assert.equal(assets.get(f.phone.id).action, 'update');
  assert.equal(assets.get(f.phone.id).label, `${f.phone.code} · P14R ${RUN} phone`, 'the label carries code + name');
  assert.equal(assets.get(f.cable.id).action, 'update');

  const photos = byId(body.entities.photos);
  assert.equal(photos.get(f.photoAssignment.id).action, 'create', 'the deleted photo row is gone → create');
  assert.equal(photos.get(f.photoAsset.id).action, 'update');

  // Nothing else is a conflict or a create: the only mutations were the three rooms and the photo.
  for (const [entity, rows] of Object.entries(body.entities)) {
    if (['rooms', 'photos'].includes(entity)) continue;
    for (const row of rows) assert.equal(row.action, 'update', `${entity} ${row.label} should just update`);
  }

  // Summary per entity type: the three conflicts and the one create are exactly the ones planted above.
  assert.deepEqual(body.summary.rooms, { create: 0, update: 2, conflict: 3, total: 5 });
  assert.deepEqual(body.summary.photos, { create: 1, update: 1, conflict: 0, total: 2 });
  assert.deepEqual(body.summary.employees, { create: 0, update: 3, conflict: 0, total: 3 });
  assert.deepEqual(body.summary.assets, { create: 0, update: 3, conflict: 0, total: 3 });
  assert.deepEqual(body.summary.assignments, { create: 0, update: 2, conflict: 0, total: 2 });
  // Two accounts are in scope: the Bitrix login the handover named, and the WHATSAPP account its number created
  // (Phase 27 follow-up — the phone handover of this fixture IS the number's account). Both exist in the database,
  // so both come back as `update`.
  assert.deepEqual(body.summary.accounts, { create: 0, update: 2, conflict: 0, total: 2 });

  assert.deepEqual(body.summary.totals, { create: 1, update: fileRows - 4, conflict: 3, total: fileRows });

  // The whole file is previewed: every list of data.json has a list of rows.
  for (const key of Object.keys(exported.data)) assert.equal(body.entities[key].length, exported.data[key].length, `${key} rows`);

  if (process.env.P14_REPORT === '1') {
    console.log('\n── preview payload, conflict case ──────────────────────────────');
    for (const room of f.spare) console.log(JSON.stringify(rooms.get(room.id), null, 2));
    console.log('summary.rooms =', JSON.stringify(body.summary.rooms));
    console.log('summary.totals =', JSON.stringify(body.summary.totals));
  }
});

/* ───────────────────────── apply: skip / update / new ───────────────────────── */

test('apply honours skip / update / new per record: counts, codes, items and byte-identical photos', async () => {
  const previewBefore = (await preview(exported.buffer)).body.data;
  const before = await snapshot();

  const decisions = {
    rooms: {
      [f.spare[0].id]: 'skip', // C: leave the database's room alone
      [f.spare[1].id]: 'new', // D: keep both — a second room with a fresh code
      [f.spare[2].id]: 'update', // E: write the file's values onto the room that owns the code
    },
    assets: { [f.cable.id]: 'skip' }, // a same-id record we do not want to touch
  };
  const r = await apply(exported.buffer, decisions);
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 800));
  const result = r.body.data;

  assert.deepEqual(result.errors, [], 'no row failed');
  assert.equal(result.created, 2, 'the `new` room copy + the deleted photo row');
  assert.equal(result.updated, previewBefore.summary.totals.total - 4, 'every other row was updated (2 skipped, 2 created)');
  assert.equal(result.skipped, 2);
  assert.deepEqual(result.counts.photos, { created: 1, updated: previewBefore.entities.photos.length - 1, skipped: 0 });
  assert.deepEqual(result.counts.rooms, { created: 1, updated: previewBefore.entities.rooms.length - 2, skipped: 1 });

  const after = await snapshot();
  assert.equal(after.counts.rooms, before.counts.rooms + 1, 'the `new` decision added one room');
  assert.equal(after.counts.photos, before.counts.photos + 1, 'the deleted photo row came back');
  for (const key of Object.keys(before.counts)) {
    if (key === 'rooms' || key === 'photos') continue;
    assert.equal(after.counts[key], before.counts[key], `${key} count unchanged`);
  }

  // skip on a same-id record: the database's value stays.
  const cable = await prisma.asset.findUnique({ where: { id: f.cable.id } });
  assert.equal(cable.name, `P14R ${RUN} RENAMED IN DB`, 'the skipped asset keeps the database value');

  // update on a same-id record: the file's value is back.
  const phone = await prisma.asset.findUnique({ where: { id: f.phone.id } });
  assert.equal(phone.name, `P14R ${RUN} phone`, 'the updated asset took the file value back');
  assert.equal(phone.code, f.phone.code);

  // skip on a conflict: untouched, and the file's id was not created.
  const skippedRoom = await prisma.room.findUnique({ where: { id: f.spare[0].id } });
  assert.equal(skippedRoom, null, 'a skipped conflict creates nothing');
  const stillThere = await prisma.room.findUnique({ where: { id: f.conflictIds[f.spare[0].id] } });
  assert.equal(stillThere.teamType, 'HOSPITAL', 'the pre-existing room was left alone');
  assert.equal(stillThere.code, f.spare[0].code);

  // update on a conflict: the file's values land on the row that owns the natural key, id kept.
  const updatedRoom = await prisma.room.findUnique({ where: { id: f.conflictIds[f.spare[2].id] } });
  assert.ok(updatedRoom, 'the conflicting room keeps its own id');
  assert.equal(updatedRoom.code, f.spare[2].code);
  assert.equal(updatedRoom.teamType, 'CALLCENTER', 'the file value replaced the database value');
  assert.equal(await prisma.room.findUnique({ where: { id: f.spare[2].id } }), null, 'the file id was not created');

  // new on a conflict: a second room exists, with a fresh code and a fresh id.
  const copy = await prisma.room.findUnique({ where: { code: `${f.spare[1].code} (2)` } });
  assert.ok(copy, 'the `new` decision created a copy with a fresh code');
  assert.notEqual(copy.id, f.spare[1].id);
  assert.equal(await prisma.room.findUnique({ where: { id: f.conflictIds[f.spare[1].id] } }).then((x) => x.code), f.spare[1].code);

  // The restored photo: same row, same path, same bytes on disk.
  const photo = await prisma.photo.findUnique({ where: { id: f.photoAssignment.id } });
  assert.ok(photo, 'the deleted photo row is back');
  assert.equal(photo.assignmentId, f.active.id);
  assert.equal(photo.type, 'CONDITION');
  const restoredBytes = await fs.promises.readFile(path.resolve(UPLOAD_ROOT, photo.path));
  assert.ok(restoredBytes.equals(photoBytes[f.photoAssignment.id]), 'the photo file came back byte-identical');

  // The existing photo was rewritten too (update), and is still the same file.
  const kept = await prisma.photo.findUnique({ where: { id: f.photoAsset.id } });
  assert.ok((await fs.promises.readFile(path.resolve(UPLOAD_ROOT, kept.path))).equals(photoBytes[f.photoAsset.id]));

  // Items of the ACTIVE handover: still 2, still pointing at the phone + the skipped cable.
  const items = await prisma.assignmentItem.findMany({ where: { assignmentId: f.active.id }, include: { asset: true } });
  assert.equal(items.length, 2);
  const roles = items.map((i) => i.role).sort();
  assert.deepEqual(roles, ['CHARGER_CABLE', 'PRIMARY']);
  assert.deepEqual(items.map((i) => i.asset.code).sort(), [f.phone.code, f.cable.code].sort());

  // Assignment codes are preserved (never regenerated on update).
  const active = await prisma.assignment.findUnique({ where: { id: f.active.id } });
  assert.equal(active.assignmentCode, f.active.assignmentCode);
  assert.equal(active.status, 'ACTIVE');
  const returnedAssignment = await prisma.assignment.findUnique({ where: { id: f.returned.id } });
  assert.equal(returnedAssignment.assignmentCode, f.returned.assignmentCode);
  assert.equal(returnedAssignment.status, 'RETURNED');
  const record = await prisma.returnRecord.findFirst({ where: { assignmentId: f.returned.id } });
  assert.ok(record, 'the return record survived the restore');
  assert.ok(record.id);

  // The audit row names the restore and its counts.
  const auditRow = await prisma.auditLog.findFirst({ where: { action: 'backup.restore' }, orderBy: { createdAt: 'desc' } });
  assert.ok(auditRow, 'a backup.restore audit row exists');
  assert.equal(auditRow.meta.created, result.created);
  assert.equal(auditRow.meta.updated, result.updated);
  assert.equal(auditRow.meta.skipped, result.skipped);
});

/* ───────────────────────── a second apply with all-skip ───────────────────────── */

test('a second apply of the same file with every record skipped changes nothing', async () => {
  const previewData = (await preview(exported.buffer)).body.data;
  const before = await snapshot();
  const r = await apply(exported.buffer, allSkip(previewData));
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 500));
  assert.equal(r.body.data.created, 0);
  assert.equal(r.body.data.updated, 0);
  assert.equal(r.body.data.skipped, previewData.summary.totals.total);
  assert.deepEqual(await snapshot(), before, 'the database is exactly as it was');
});

/* ───────────────────────── refusals ───────────────────────── */

test('a wrong passphrase is a 400 with a clear message and no stack trace', async () => {
  const wrong = `${PASSPHRASE}x`;
  for (const [url, extra] of [['/backup/preview', {}], ['/backup/apply', { decisions: {} }]]) {
    const r = await (await as('admin')).backupRequest(url, exported.buffer, { passphrase: wrong, ...extra });
    assert.equal(r.status, 400, `${url}: ${JSON.stringify(r.body)}`);
    assert.equal(r.body.error.code, 'WRONG_PASSPHRASE');
    assert.match(r.body.error.message, /passphrase/i);
    assert.ok(!('stack' in r.body.error), 'no stack trace in the error envelope');
  }
});

test('non-admins get 403 and anonymous callers 401', async () => {
  const leader = await as('tl.tr1');
  const forbidden = await leader.backupRequest('/backup/preview', exported.buffer, { passphrase: PASSPHRASE });
  assert.equal(forbidden.status, 403, JSON.stringify(forbidden.body));
  assert.equal(forbidden.body.error.code, 'FORBIDDEN');
  const forbiddenApply = await leader.backupRequest('/backup/apply', exported.buffer, { passphrase: PASSPHRASE });
  assert.equal(forbiddenApply.status, 403);

  const anonymous = new Client();
  assert.equal((await anonymous.backupRequest('/backup/preview', exported.buffer, { passphrase: PASSPHRASE })).status, 401);
});

test('a file that is not a backup is refused, and so is a bad decisions payload', async () => {
  const garbage = Buffer.from('this is not a handovers backup at all', 'utf8');
  const r = await (await as('admin')).backupRequest('/backup/preview', garbage, { passphrase: PASSPHRASE });
  assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.equal(r.body.error.code, 'INVALID_BACKUP');

  const noPassphrase = await (await as('admin')).backupRequest('/backup/preview', exported.buffer, {});
  assert.equal(noPassphrase.status, 400);
  assert.equal(noPassphrase.body.error.code, 'VALIDATION_ERROR');

  const badVerb = await apply(exported.buffer, { assets: { [f.phone.id]: 'destroy' } });
  assert.equal(badVerb.status, 400, JSON.stringify(badVerb.body));
  assert.equal(badVerb.body.error.code, 'VALIDATION_ERROR');
  assert.ok(badVerb.body.error.details.some((d) => d.path === `decisions.assets.${f.phone.id}`), JSON.stringify(badVerb.body));

  const unknownId = await apply(exported.buffer, { assets: { '11111111-1111-4111-8111-111111111111': 'skip' } });
  assert.equal(unknownId.status, 400);
  assert.ok(unknownId.body.error.details.some((d) => d.path.startsWith('decisions.assets.')));

  const unknownEntity = await apply(exported.buffer, { cars: {} });
  assert.equal(unknownEntity.status, 400);
  assert.ok(unknownEntity.body.error.details.some((d) => d.path === 'decisions.cars'));
});

/* ───────────────────────── the empty database round trip ───────────────────────── */

/** Migrate a brand-new database, put ONE admin user in it, and start a server of its own with an empty UPLOAD_DIR. */
async function startEmptyWorld() {
  const name = `p14_restore_empty_${Date.now().toString(36)}_${process.pid}`;
  await prisma.$executeRawUnsafe(`CREATE DATABASE "${name}"`);
  const url = new URL(DB_URL);
  url.pathname = `/${name}`;
  const dbUrl = url.toString();
  execFileSync(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'], {
    cwd: SERVER_DIR,
    env: { ...process.env, DATABASE_URL: dbUrl },
    encoding: 'utf8',
    stdio: 'pipe',
    timeout: 180_000,
  });

  const db = new PrismaClient({ datasources: { db: { url: dbUrl } } });
  const passwordHash = await argon2.hash(PW.admin, { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 });
  await db.user.create({ data: { username: 'admin', fullName: 'Restore Admin', role: 'ADMIN', passwordHash, scope: null } });
  assert.equal(await db.user.count(), 1, 'the empty database holds one user and no business rows');
  for (const [key, value] of Object.entries(await countRows(db))) assert.equal(value, 0, `${key} is empty`);

  const dir = await fs.promises.mkdtemp(path.join(require('node:os').tmpdir(), 'p14-restore-'));
  const child = spawn(process.execPath, ['src/server.js'], {
    cwd: SERVER_DIR,
    env: {
      ...process.env,
      DATABASE_URL: dbUrl,
      UPLOAD_DIR: dir,
      PORT: String(EMPTY_PORT),
      LOGIN_RATE_LIMIT: '1000',
      NODE_ENV: 'test',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  let up = false;
  for (let i = 0; i < 150 && !up; i += 1) {
    try {
      const res = await fetch(`http://localhost:${EMPTY_PORT}/health`);
      up = res.ok;
    } catch {
      /* not yet */
    }
    if (!up) await new Promise((resolve) => setTimeout(resolve, 200));
  }
  if (!up || child.exitCode !== null) {
    child.kill('SIGKILL');
    throw new Error(`the empty-database server on :${EMPTY_PORT} did not start (is another process using that port?):\n${log}`);
  }
  return { name, url: dbUrl, dir, child, client: new Client(`http://localhost:${EMPTY_PORT}`), prisma: db, log: () => log };
}

test('restore into an EMPTY database reproduces the export’s counts, codes, items and photos', async () => {
  emptyDb = await startEmptyWorld();
  const login = await emptyDb.client.req('POST', '/auth/login', { body: { username: 'admin', password: PW.admin } });
  assert.equal(login.status, 200, JSON.stringify(login.body));

  // 1) every row is a create over there.
  const fileRows = Object.values(exported.data).reduce((n, list) => n + list.length, 0);
  const pre = await emptyDb.client.backupRequest('/backup/preview', exported.buffer, { passphrase: PASSPHRASE });
  assert.equal(pre.status, 200, JSON.stringify(pre.body).slice(0, 500));
  assert.equal(pre.body.data.summary.totals.create, pre.body.data.summary.totals.total, 'nothing to conflict with in an empty database');
  assert.equal(pre.body.data.summary.totals.update, 0);
  assert.equal(pre.body.data.summary.totals.conflict, 0);
  assert.equal(pre.body.data.summary.totals.total, fileRows, 'every row of data.json is previewed');

  // 2) apply the same file with no decisions at all.
  const r = await emptyDb.client.backupRequest('/backup/apply', exported.buffer, { passphrase: PASSPHRASE });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 800));
  assert.deepEqual(r.body.data.errors, []);
  assert.deepEqual(r.body.data.warnings, []);
  assert.equal(r.body.data.updated, 0);
  assert.equal(r.body.data.skipped, 0);
  assert.equal(r.body.data.created, pre.body.data.summary.totals.total);

  // 3) the counts side by side: before the export (the manifest) vs after the restore (the database).
  const after = await countRows(emptyDb.prisma);
  if (process.env.P14_REPORT === '1') {
    console.log('\n── counts: before export (manifest of the file) vs after restore (empty database) ──');
    console.log('table'.padEnd(24), 'export'.padStart(7), 'restore'.padStart(7));
    for (const [key, value] of Object.entries(exported.manifest.counts)) {
      if (key === 'photoFiles' || key === 'missingPhotos') continue;
      console.log(String(key).padEnd(24), String(value).padStart(7), String(after[key]).padStart(7));
    }
    console.log(`photo files in the ZIP: ${exported.manifest.counts.photoFiles} (missing at export: ${exported.manifest.counts.missingPhotos})`);
  }
  for (const [key, value] of Object.entries(exported.manifest.counts)) {
    if (key === 'photoFiles' || key === 'missingPhotos') continue;
    assert.equal(after[key], value, `counts.${key}: ${value} before export vs ${after[key]} after restore`);
  }

  // 4) codes, people, items: the same records with the same human keys.
  const assets = await emptyDb.prisma.asset.findMany({ select: { code: true, name: true } });
  assert.deepEqual(
    assets.map((a) => a.code).sort(),
    exported.data.assets.map((a) => a.code).sort(),
    'the asset codes are the exported ones',
  );
  const assignments = await emptyDb.prisma.assignment.findMany({ select: { assignmentCode: true, status: true } });
  assert.deepEqual(assignments.map((a) => a.assignmentCode).sort(), exported.data.assignments.map((a) => a.assignmentCode).sort());
  assert.equal(
    assignments.filter((a) => a.status === 'ACTIVE').length,
    exported.data.assignments.filter((a) => a.status === 'ACTIVE').length,
    'the active handover is still active',
  );

  const items = await emptyDb.prisma.assignmentItem.findMany({ include: { asset: { select: { code: true } } }, orderBy: { role: 'asc' } });
  assert.equal(items.length, exported.manifest.counts.assignmentItems);
  const fileItemCodes = exported.data.assignmentItems.map((i) => exported.data.assets.find((a) => a.id === i.assetId).code).sort();
  assert.deepEqual(items.map((i) => i.asset.code).sort(), fileItemCodes, 'every restored item points at its restored asset');
  assert.equal(items.filter((i) => i.isActive).length, exported.data.assignmentItems.filter((i) => i.isActive).length, 'the active items stay active');

  const phoneDetail = await emptyDb.prisma.phoneDetail.findUnique({ where: { imei: IMEI }, include: { asset: true } });
  assert.equal(phoneDetail.asset.code, f.phone.code, 'the IMEI travels with its phone');

  const phoneHandover = await emptyDb.prisma.phoneAssignmentDetail.findUnique({
    where: { assignmentId: f.active.id },
    include: { bitrixAccount: true, chargerCableAsset: true },
  });
  assert.equal(phoneHandover.bitrixAccount.identifier, f.bitrix.identifier, 'the Bitrix account link survived');
  assert.equal(phoneHandover.chargerCableAsset.code, f.cable.code, 'the charger link survived');
  assert.equal(phoneHandover.wa1BackupEmail, `wa-${RUN}@example.com`);
  assert.equal(Number(phoneHandover.wa1BackupUsedGB), 3.5);

  const returnedRecord = await emptyDb.prisma.returnRecord.findFirst({ where: { assignmentId: f.returned.id }, include: { comparisonFields: true } });
  assert.ok(returnedRecord, 'the return record was restored');
  assert.ok(returnedRecord.comparisonFields.length > 0, 'with its comparison fields');
  assert.equal(returnedRecord.returnedById, (await emptyDb.prisma.user.findFirst()).id, 'an unknown user id falls back to the restoring admin');

  // Account passwords come across as the original ciphertext (same CREDENTIALS_ENC_KEY).
  const bitrix = await emptyDb.prisma.account.findUnique({ where: { id: f.bitrix.id } });
  assert.equal(decrypt(bitrix.passwordEnc), 'Bitrix#12345', 'the account password decrypted to the original plaintext');

  // 5) the photos: rows AND files, byte for byte, in the empty UPLOAD_DIR.
  const photos = await emptyDb.prisma.photo.findMany();
  assert.equal(photos.length, exported.manifest.counts.photos);
  for (const id of [f.photoAsset.id, f.photoAssignment.id]) {
    const row = photos.find((p) => p.id === id);
    assert.ok(row, `photo ${id} in the empty database`);
    const bytes = await fs.promises.readFile(path.resolve(emptyDb.dir, row.path));
    assert.ok(bytes.equals(photoBytes[id]), `photo ${id} is byte-identical`);
  }

  /* ── an account password this deployment cannot decrypt ── */
  // Re-build the same backup with one account's ciphertext replaced by garbage: the restore must not fail.
  const zip = backup.decryptBackup(exported.buffer, PASSPHRASE);
  const entries = backup.readZip(zip);
  const data = JSON.parse(entries.find((e) => e.name === 'data.json').data.toString('utf8'));
  const victim = data.accounts.find((a) => a.id === f.bitrix.id);
  victim.passwordEnc = 'v1:this-is-not-a-valid-ciphertext';
  const manifest = JSON.parse(entries.find((e) => e.name === 'manifest.json').data.toString('utf8'));
  const rebuilt = backup.encryptBackup(
    backup.buildZip([
      { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') },
      { name: 'data.json', data: Buffer.from(JSON.stringify(data, null, 2), 'utf8') },
      ...entries.filter((e) => e.name.startsWith('photos/')),
    ]),
    PASSPHRASE,
  );
  const broken = await emptyDb.client.backupRequest('/backup/apply', rebuilt, { passphrase: PASSPHRASE });
  assert.equal(broken.status, 200, JSON.stringify(broken.body).slice(0, 500));
  assert.equal(broken.body.data.warnings.length, 1, JSON.stringify(broken.body.data.warnings));
  assert.match(broken.body.data.warnings[0], /empty password/i);
  const restored = await emptyDb.prisma.account.findUnique({ where: { id: f.bitrix.id } });
  assert.equal(decrypt(restored.passwordEnc), '', 'the account was restored with an empty password');
});
