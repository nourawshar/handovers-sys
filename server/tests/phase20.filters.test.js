'use strict';
/**
 * Phase 20 — card BE-20B (docs/PHASE_20_DASHBOARD.md §2): the list filters the dashboard's "see all" links land on.
 *
 *   GET /assignments   overdue=1 · waBackupStale=1 · unreturned=1
 *   GET /assets        conditionIn=POOR,DAMAGED · missingPhoto=1
 *
 * Every filter must narrow the list itself (and meta.total with it), compose with the existing filters, the room
 * scope, sort and pagination — the response shape does not change.
 *
 * Talks to a RUNNING server over HTTP only (BASE_URL) on a throw-away, freshly seeded database — never the shared dev
 * server behind :4000 (refused). DATABASE_URL must name the SAME scratch database the server runs on: it seeds the
 * fixture through the API, reads a few rows back (the backup dates the boundary is about) and cleans up after itself.
 *
 *   createdb p20b
 *   DATABASE_URL='postgresql://postgres@localhost:5432/p20b?schema=public' npx prisma migrate deploy && npm run seed
 *   DATABASE_URL='…same…' LOGIN_RATE_LIMIT=1000 PORT=3138 node src/server.js &
 *   DATABASE_URL='…same…' BASE_URL=http://localhost:3138 node --test tests/phase20.filters.test.js
 *
 * Isolation: every asset this suite creates is named `P20B <RUN> …`, and every list below is read through `q` with
 * that tag, so the totals are the fixture's own and another suite on the same server cannot disturb them. Needs the
 * standard seed (logins admin / tl.tr1 / tl.tr2 / mr.mahmoud, the employees Sofia Petrova (TR1), Elif Demir (TR2) and
 * Ayse Celik (Banko, no room), and the Laptops / Phones / SIM Cards / Charger Adapters categories).
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const BASE = process.env.BASE_URL || '';
if (!BASE) throw new Error('phase20.filters.test.js needs BASE_URL (your own server, e.g. http://localhost:3138)');
if (new URL(BASE).port === '4000') throw new Error('refusing to run against :4000 (the shared dev server) — start your own server on another port');

const DB_URL = process.env.DATABASE_URL || '';
if (!DB_URL) throw new Error('phase20.filters.test.js needs DATABASE_URL (your own scratch database)');
if (/handovers_dev/.test(DB_URL)) throw new Error('refusing to touch handovers_dev — use a scratch database');

const prisma = require('../src/db');

/* ───────────────────────────── tiny API client (same shape as phase16.bulkreturn.test.js) ───────────────────────────── */

const PW = { admin: 'Admin#12345', 'tl.tr1': 'Leader#12345', 'tl.tr2': 'Leader#12345', 'mr.mahmoud': 'Mahmoud#12345' };
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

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
  async req(method, path, { body, form } = {}) {
    const headers = { Cookie: this.cookieHeader() };
    if (body) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${BASE}/api/v1${path}`, { method, headers, body: form ?? (body ? JSON.stringify(body) : undefined) });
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
    sessions.set(
      username,
      (async () => {
        const c = new Client();
        const r = await c.req('POST', '/auth/login', { body: { username, password: PW[username] } });
        assert.equal(r.status, 200, `login ${username}: ${JSON.stringify(r.body)}`);
        return c;
      })(),
    );
  }
  return sessions.get(username);
}

/** GET a list, assert 200, hand back the whole body (data + meta). */
async function list(client, path) {
  const r = await client.req('GET', path);
  assert.equal(r.status, 200, `${path}: ${JSON.stringify(r.body)}`);
  return r.body;
}

const ids = (rows) => rows.map((r) => r.id);
const sorted = (values) => [...values].sort();

/* ───────────────────────────── fixture ───────────────────────────── */

const RUN = Date.now().toString(36);
const TAG = `P20B ${RUN}`; // every asset this suite creates carries it: `q=TAG` isolates the fixture
const NAME_PREFIX = 'P20B ';
const DAY = 24 * 3600 * 1000;
const enc = encodeURIComponent;

/** Today at 00:00 in the server's timezone — the boundary `overdue` is defined against (the /attention rule). */
function startOfToday() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
}
const daysAgo = (n) => new Date(Date.now() - n * DAY);

let seq = 0;
const imei = () => `35${String(Date.now()).slice(-9)}${String(seq++).padStart(4, '0')}`; // 15 digits, unique per fixture
const phoneNumber = () => `9053${String(Date.now()).slice(-6)}${String(seq++).padStart(3, '0')}`; // unique per fixture

const fx = { categories: {}, employees: {}, asg: {}, asset: {} };
const madePhotos = [];

async function createAsset(admin, category, label, extra = {}) {
  const r = await admin.req('POST', '/assets', {
    body: { categoryId: fx.categories[category], name: `${TAG} ${label}`, condition: 'GOOD', ...extra },
  });
  assert.equal(r.status, 201, `create the "${label}" asset: ${JSON.stringify(r.body)}`);
  fx.asset[label] = r.body.data.id;
  return r.body.data;
}

/** A generic (non-phone) assignment, created ACTIVE by the API. */
async function assignGeneric(admin, label, { employeeId, assetId, expectedReturnAt }) {
  const r = await admin.req('POST', '/assignments/generic', {
    body: { type: 'LAPTOP', employeeId, assetId, ...(expectedReturnAt && { expectedReturnAt: expectedReturnAt.toISOString() }) },
  });
  assert.equal(r.status, 201, `assign "${label}": ${JSON.stringify(r.body)}`);
  fx.asg[label] = r.body.data.id;
  return r.body.data;
}

/** One photo in the asset's own gallery (the only thing `missingPhoto` looks at). */
async function addGalleryPhoto(admin, assetId, label) {
  const fd = new FormData();
  fd.append('type', 'GENERAL');
  fd.append('photos', new Blob([PNG], { type: 'image/png' }), 'p20b.png');
  const r = await admin.req('POST', `/assets/${assetId}/photos`, { form: fd });
  assert.equal(r.status, 201, `upload the "${label}" photo: ${JSON.stringify(r.body)}`);
  madePhotos.push(r.body.data[0].id);
}

/** A phone handover (ACTIVE), carrying whatever WhatsApp facts the case needs. */
async function assignPhone(admin, label, { employeeId, wa1PhoneNumber, wa1BackupDate, sim1 }) {
  const phone = await createAsset(admin, 'Phones', `${label} phone`, { phone: { imei: imei() } });
  const body = { employeeId, phoneAssetId: phone.id };
  if (wa1PhoneNumber) body.wa1PhoneNumber = wa1PhoneNumber;
  if (wa1BackupDate) body.wa1BackupDate = wa1BackupDate.toISOString();
  if (sim1) {
    const number = phoneNumber();
    const sim = await createAsset(admin, 'SIM Cards', `${label} sim`, { customFields: { phone_number: number } });
    Object.assign(body, { sim1AssetId: sim.id, sim1Number: number });
  }
  const r = await admin.req('POST', '/assignments/phone', { body });
  assert.equal(r.status, 201, `assign the "${label}" phone: ${JSON.stringify(r.body)}`);
  fx.asg[label] = r.body.data.id;
}

/** A phone + charger adapter, handed over and then returned; `missingAdapter` leaves the adapter owed (OPEN). */
async function phoneKitReturned(admin, label, { employeeId, missingAdapter }) {
  const phone = await createAsset(admin, 'Phones', `${label} phone`, { phone: { imei: imei() } });
  const adapter = await createAsset(admin, 'Charger Adapters', `${label} adapter`);
  const created = await admin.req('POST', '/assignments/phone', { body: { employeeId, phoneAssetId: phone.id, chargerAdapterAssetId: adapter.id } });
  assert.equal(created.status, 201, `assign the "${label}" kit: ${JSON.stringify(created.body)}`);
  fx.asg[label] = created.body.data.id;
  const ret = await admin.req('POST', `/assignments/${created.body.data.id}/return`, {
    body: { returnCondition: 'GOOD', ...(missingAdapter ? { return: { chargerAdapterAssetId: null } } : {}) },
  });
  assert.equal(ret.status, 200, `return the "${label}" kit: ${JSON.stringify(ret.body)}`);
}

/** Delete everything this suite owns (also re-runnable after a crashed run). */
async function cleanup() {
  const assets = await prisma.asset.findMany({ where: { name: { startsWith: NAME_PREFIX } }, select: { id: true } });
  const assetIds = assets.map((a) => a.id);
  if (!assetIds.length) return;
  const rows = await prisma.assignment.findMany({
    where: { OR: [{ assetId: { in: assetIds } }, { items: { some: { assetId: { in: assetIds } } } }] },
    select: { id: true },
  });
  const assignmentIds = rows.map((r) => r.id);
  if (assignmentIds.length) {
    await prisma.account.updateMany({ where: { currentAssignmentId: { in: assignmentIds } }, data: { currentAssignmentId: null } });
    // RESTRICT on the timeline entry's asset / assignment: empty the history before the rows it belongs to.
    await prisma.assignmentTimelineEntry.deleteMany({ where: { OR: [{ assignmentId: { in: assignmentIds } }, { assetId: { in: assetIds } }] } });
    await prisma.returnRecord.deleteMany({ where: { assignmentId: { in: assignmentIds } } }); // comparison fields cascade
    await prisma.assignment.deleteMany({ where: { id: { in: assignmentIds } } }); // items + phone details cascade
  }
  await prisma.asset.deleteMany({ where: { id: { in: assetIds } } }); // photos cascade
}

before(async () => {
  await cleanup();

  const [sofia, elif, ayse] = await Promise.all([
    prisma.employee.findFirst({ where: { fullName: 'Sofia Petrova' } }), // Call Center, room TR1
    prisma.employee.findFirst({ where: { fullName: 'Elif Demir' } }), // Call Center, room TR2
    prisma.employee.findFirst({ where: { fullName: 'Ayse Celik' } }), // Banko, no room
  ]);
  assert.ok(sofia && elif && ayse, 'the seed is loaded (Sofia / Elif / Ayse)');
  const categories = await prisma.assetCategory.findMany({ where: { name: { in: ['Laptops', 'Phones', 'SIM Cards', 'Charger Adapters'] } } });
  for (const name of ['Laptops', 'Phones', 'SIM Cards', 'Charger Adapters']) {
    const found = categories.find((c) => c.name === name);
    assert.ok(found, `the seed has the ${name} category`);
    fx.categories[name] = found.id;
  }
  fx.employees = { sofia: sofia.id, elif: elif.id, ayse: ayse.id };
  const admin = await as('admin');

  /* ── overdue: the boundary is the start of today ── */
  const overdueLaptop = await createAsset(admin, 'Laptops', 'overdue-yesterday laptop', { condition: 'POOR' });
  await assignGeneric(admin, 'overdue-yesterday', { employeeId: fx.employees.sofia, assetId: overdueLaptop.id, expectedReturnAt: daysAgo(1) });
  const dueTodayLaptop = await createAsset(admin, 'Laptops', 'due-today laptop'); // GOOD, and it has a photo
  await assignGeneric(admin, 'due-today', { employeeId: fx.employees.sofia, assetId: dueTodayLaptop.id, expectedReturnAt: startOfToday() });
  await addGalleryPhoto(admin, dueTodayLaptop.id, 'due-today');
  const overdueBankoLaptop = await createAsset(admin, 'Laptops', 'overdue-banko laptop', { condition: 'DAMAGED' }); // and it has a photo
  await assignGeneric(admin, 'overdue-banko', { employeeId: fx.employees.ayse, assetId: overdueBankoLaptop.id, expectedReturnAt: daysAgo(1) });
  await addGalleryPhoto(admin, overdueBankoLaptop.id, 'overdue-banko');
  // A DRAFT whose expected day has passed: not ACTIVE, so not overdue.
  const draftLaptop = await createAsset(admin, 'Laptops', 'draft-past-due laptop');
  const draft = await admin.req('POST', '/assignments', {
    body: { type: 'LAPTOP', employeeId: fx.employees.sofia, assetId: draftLaptop.id, expectedReturnAt: daysAgo(1).toISOString() },
  });
  assert.equal(draft.status, 201, `create the DRAFT: ${JSON.stringify(draft.body)}`);
  assert.equal(draft.body.data.status, 'DRAFT');
  fx.asg['draft-past-due'] = draft.body.data.id;

  /* ── waBackupStale: null is stale, 7 whole days is not, 8 is ── */
  await assignPhone(admin, 'backup-null', { employeeId: fx.employees.sofia, wa1PhoneNumber: phoneNumber() });
  await assignPhone(admin, 'backup-seven', { employeeId: fx.employees.sofia, wa1PhoneNumber: phoneNumber(), wa1BackupDate: daysAgo(7) });
  await assignPhone(admin, 'backup-eight', { employeeId: fx.employees.sofia, wa1PhoneNumber: phoneNumber(), wa1BackupDate: daysAgo(8) });
  await assignPhone(admin, 'backup-old-tr2', { employeeId: fx.employees.elif, wa1PhoneNumber: phoneNumber(), wa1BackupDate: daysAgo(8) });
  await assignPhone(admin, 'backup-absent', { employeeId: fx.employees.sofia }); // a phone with no WhatsApp number at all
  await assignPhone(admin, 'sim-only', { employeeId: fx.employees.sofia, sim1: true }); // the SIM number is the WhatsApp number

  /* ── unreturned: RETURNED and still owing an OPEN item ── */
  await phoneKitReturned(admin, 'owed-tr1', { employeeId: fx.employees.sofia, missingAdapter: true });
  await phoneKitReturned(admin, 'owed-tr2', { employeeId: fx.employees.elif, missingAdapter: true });
  await phoneKitReturned(admin, 'clean-tr1', { employeeId: fx.employees.sofia, missingAdapter: false });
  await phoneKitReturned(admin, 'settled-tr1', { employeeId: fx.employees.sofia, missingAdapter: true });
  // … and settle its owed adapter right away: a RESOLVED item is not owed any more.
  const settle = await admin.req('POST', `/assignments/${fx.asg['settled-tr1']}/unreturned/resolve`, {
    body: { assetId: fx.asset['settled-tr1 adapter'], resolution: 'RETURNED' },
  });
  assert.equal(settle.status, 200, `settle the "settled-tr1" adapter: ${JSON.stringify(settle.body)}`);
  assert.deepEqual(settle.body.data.unreturned.map((e) => e.status), ['RESOLVED']);

  /* ── conditionIn / missingPhoto: a few plain assets ── */
  await createAsset(admin, 'Laptops', 'poor-free laptop', { condition: 'POOR' });
  await createAsset(admin, 'Laptops', 'damaged-free laptop', { condition: 'DAMAGED' });
  await createAsset(admin, 'Laptops', 'good-free laptop', { condition: 'GOOD' });
});

after(async () => {
  const admin = await as('admin');
  for (const id of madePhotos) await admin.req('DELETE', `/photos/${id}`); // row + file on disk
  await cleanup();
  await prisma.$disconnect();
});

/* ───────────────────────────── GET /assignments — overdue=1 ───────────────────────────── */

test('GET /assignments?overdue=1 — ACTIVE with expectedReturnAt before today: yesterday in, today out, a DRAFT never', async () => {
  const admin = await as('admin');

  const overdue = await list(admin, `/assignments?q=${enc(TAG)}&overdue=1&pageSize=100`);
  assert.equal(overdue.meta.total, 2, 'the two past-due ACTIVE assignments of the fixture (Sofia TR1, Ayse Banko)');
  assert.deepEqual(sorted(ids(overdue.data)), sorted([fx.asg['overdue-yesterday'], fx.asg['overdue-banko']]));
  assert.ok(overdue.data.every((r) => r.status === 'ACTIVE' && Date.parse(r.expectedReturnAt) < startOfToday().getTime()), 'every row is ACTIVE and past its day');

  // The boundary: 24 h ago (= yesterday) is in, the start of today is out.
  assert.equal((await list(admin, `/assignments?q=${enc(`${TAG} overdue-yesterday`)}&overdue=1`)).meta.total, 1, 'yesterday in');
  assert.equal((await list(admin, `/assignments?q=${enc(`${TAG} due-today`)}&overdue=1`)).meta.total, 0, 'today out');

  // Status is part of the rule, not of the caller: a DRAFT with a past due date and a RETURNED one are not overdue.
  assert.equal((await list(admin, `/assignments?q=${enc(`${TAG} draft-past-due`)}&overdue=1`)).meta.total, 0, 'a DRAFT is not ACTIVE');
  assert.equal((await list(admin, `/assignments?q=${enc(TAG)}&overdue=1&status=RETURNED`)).meta.total, 0, 'contradicting status leaves nothing, no error');

  // The flag is opt-in and composes with status: 0 / absent change nothing.
  assert.equal((await list(admin, `/assignments?q=${enc(`${TAG} overdue-yesterday`)}&overdue=0`)).meta.total, 1, 'overdue=0 is a no-op');
  const active = await list(admin, `/assignments?q=${enc(TAG)}&overdue=1&status=ACTIVE`);
  assert.equal(active.meta.total, 2, 'status=ACTIVE&overdue=1 is the dashboard link and keeps both rows');

  // … and with sort + pagination: meta.total stays the whole number while the page walks it.
  const first = await list(admin, `/assignments?q=${enc(TAG)}&overdue=1&sort=assignmentCode&order=asc&pageSize=1`);
  const second = await list(admin, `/assignments?q=${enc(TAG)}&overdue=1&sort=assignmentCode&order=asc&pageSize=1&page=2`);
  assert.equal(first.meta.total, 2);
  assert.equal(first.meta.totalPages, 2);
  assert.equal(first.data.length, 1);
  assert.equal(second.data.length, 1);
  assert.deepEqual(sorted([first.data[0].id, second.data[0].id]), sorted([fx.asg['overdue-yesterday'], fx.asg['overdue-banko']]), 'the two pages are the two rows');
  assert.ok(first.data[0].assignmentCode < second.data[0].assignmentCode, 'sorted by assignmentCode ascending');
});

/* ───────────────────────────── GET /assignments — waBackupStale=1 ───────────────────────────── */

test('GET /assignments?waBackupStale=1 — a WhatsApp number with no backup (stale) or one 8 days old (stale); 7 days is fresh', async () => {
  const admin = await as('admin');

  const stale = await list(admin, `/assignments?q=${enc(TAG)}&waBackupStale=1&pageSize=100`);
  assert.equal(stale.meta.total, 4, 'never backed up (x2), 8 days old, and the SIM-only one with no backup date');
  assert.deepEqual(
    sorted(ids(stale.data)),
    sorted([fx.asg['backup-null'], fx.asg['backup-eight'], fx.asg['backup-old-tr2'], fx.asg['sim-only']]),
  );
  assert.ok(stale.data.every((r) => r.status === 'ACTIVE' && r.type === 'PHONE'), 'every row is an ACTIVE phone handover');

  // The boundary is whole days: 7 days ago is still inside the window, 8 days ago is not, null is always stale.
  const cutoff = new Date(startOfToday().getTime() - 7 * DAY);
  const details = await prisma.phoneAssignmentDetail.findMany({
    where: { assignmentId: { in: [fx.asg['backup-seven'], fx.asg['backup-eight']] } },
    select: { assignmentId: true, wa1BackupDate: true },
  });
  const byAssignment = new Map(details.map((d) => [d.assignmentId, d.wa1BackupDate]));
  assert.ok(byAssignment.get(fx.asg['backup-seven']) >= cutoff, 'the "7 days ago" fixture sits on or after the cutoff');
  assert.ok(byAssignment.get(fx.asg['backup-eight']) < cutoff, 'the "8 days ago" fixture sits before it');
  assert.equal((await list(admin, `/assignments?q=${enc(`${TAG} backup-seven`)}&waBackupStale=1`)).meta.total, 0, '7 days old = not stale');
  assert.equal((await list(admin, `/assignments?q=${enc(`${TAG} backup-eight`)}&waBackupStale=1`)).meta.total, 1, '8 days old = stale');
  assert.equal((await list(admin, `/assignments?q=${enc(`${TAG} backup-null`)}&waBackupStale=1`)).meta.total, 1, 'null = stale');
  assert.equal((await list(admin, `/assignments?q=${enc(`${TAG} backup-absent`)}&waBackupStale=1`)).meta.total, 0, 'a phone with no WhatsApp number is never stale');
  assert.equal((await list(admin, `/assignments?q=${enc(`${TAG} sim-only`)}&waBackupStale=1`)).meta.total, 1, 'the SIM 1 number is the WhatsApp number');

  // Composes with the existing filters, and leaves the response shape alone.
  assert.equal((await list(admin, `/assignments?q=${enc(TAG)}&waBackupStale=1&type=PHONE&status=ACTIVE`)).meta.total, 4);
  assert.equal((await list(admin, `/assignments?q=${enc(TAG)}&waBackupStale=1&status=DRAFT`)).meta.total, 0, 'contradicting status leaves nothing');
  const rows = await list(admin, `/assignments?q=${enc(TAG)}&waBackupStale=1&sort=assignmentCode&order=desc&pageSize=2`);
  assert.equal(rows.meta.total, 4);
  assert.equal(rows.data.length, 2);
  assert.ok(rows.data[0].assignmentCode > rows.data[1].assignmentCode, 'sort still applies to the filtered list');
});

/* ───────────────────────────── GET /assignments — unreturned=1 ───────────────────────────── */

test('GET /assignments?unreturned=1 — RETURNED assignments that owe an OPEN item, and only those', async () => {
  const admin = await as('admin');

  const owed = await list(admin, `/assignments?q=${enc(TAG)}&unreturned=1&pageSize=100`);
  assert.deepEqual(sorted(ids(owed.data)), sorted([fx.asg['owed-tr1'], fx.asg['owed-tr2']]), 'the two returned kits with an adapter still owed');
  assert.equal(owed.meta.total, 2);
  assert.ok(owed.data.every((r) => r.status === 'RETURNED'), 'only RETURNED assignments are listed');
  assert.ok(owed.data.every((r) => r.returnRecord?.unreturnedOpen > 0), 'the list row already reports the owed count');

  // A return with everything back owes nothing; one whose item was settled owes nothing any more (RESOLVED ≠ OPEN).
  assert.equal((await list(admin, `/assignments?q=${enc(`${TAG} clean-tr1`)}&unreturned=1`)).meta.total, 0, 'a complete return owes nothing');
  assert.equal((await list(admin, `/assignments?q=${enc(`${TAG} settled-tr1`)}&unreturned=1`)).meta.total, 0, 'a settled item is not owed');
  assert.equal((await list(admin, `/assignments?q=${enc(TAG)}&unreturned=1&status=ACTIVE`)).meta.total, 0, 'contradicting status leaves nothing');

  // What the filter says, the derivation says: the assignment's own unreturned list has an OPEN asset entry.
  const entries = await list(admin, `/assignments/${fx.asg['owed-tr1']}/unreturned`);
  assert.ok(
    entries.data.some((e) => e.status === 'OPEN' && e.assetId === fx.asset['owed-tr1 adapter']),
    'the owed adapter is OPEN in getUnreturned()',
  );

  // Sort + pagination keep working on the filtered set.
  const page = await list(admin, `/assignments?q=${enc(TAG)}&unreturned=1&sort=assignedAt&order=desc&pageSize=1`);
  assert.equal(page.meta.total, 2);
  assert.equal(page.data.length, 1);
});

/* ───────────────────────────── the room scope ───────────────────────────── */

test('the three assignment filters keep the room scope: tl.tr1 sees TR1 only, tl.tr2 the mirror, the CEO every CALLCENTER room', async () => {
  const admin = await as('admin');
  const tl1 = await as('tl.tr1');
  const tl2 = await as('tl.tr2');
  const ceo = await as('mr.mahmoud');

  // The scope itself, before any filter: none of the TR2 / Banko fixtures is visible to tl.tr1.
  const visible = await list(tl1, `/assignments?q=${enc(TAG)}&pageSize=100`);
  const visibleIds = ids(visible.data);
  for (const out of ['backup-old-tr2', 'owed-tr2', 'overdue-banko']) {
    assert.ok(!visibleIds.includes(fx.asg[out]), `tl.tr1 does not see the "${out}" assignment`);
  }
  assert.ok(visibleIds.includes(fx.asg['overdue-yesterday']), 'tl.tr1 does see the TR1 one');

  // Each filter, under the scope.
  const overdue1 = await list(tl1, `/assignments?q=${enc(TAG)}&overdue=1&pageSize=100`);
  assert.deepEqual(ids(overdue1.data), [fx.asg['overdue-yesterday']], 'tl.tr1: the TR1 overdue assignment only');
  assert.equal(overdue1.meta.total, 1, 'meta.total follows the scope');

  const stale1 = await list(tl1, `/assignments?q=${enc(TAG)}&waBackupStale=1&pageSize=100`);
  assert.deepEqual(sorted(ids(stale1.data)), sorted([fx.asg['backup-null'], fx.asg['backup-eight'], fx.asg['sim-only']]), 'tl.tr1: Sofia\'s stale phones only');
  assert.equal(stale1.meta.total, 3);

  const owed1 = await list(tl1, `/assignments?q=${enc(TAG)}&unreturned=1&pageSize=100`);
  assert.deepEqual(ids(owed1.data), [fx.asg['owed-tr1']], 'tl.tr1: the TR1 kit still owing an adapter');
  assert.equal(owed1.meta.total, 1);

  // The other room sees the mirror, so this is the scope at work and not a global narrowing.
  const stale2 = await list(tl2, `/assignments?q=${enc(TAG)}&waBackupStale=1&pageSize=100`);
  assert.deepEqual(ids(stale2.data), [fx.asg['backup-old-tr2']], 'tl.tr2: Elif\'s stale phone');
  assert.equal(stale2.meta.total, 1);
  const owed2 = await list(tl2, `/assignments?q=${enc(TAG)}&unreturned=1&pageSize=100`);
  assert.deepEqual(ids(owed2.data), [fx.asg['owed-tr2']], 'tl.tr2: the TR2 kit still owing an adapter');
  assert.equal((await list(tl2, `/assignments?q=${enc(TAG)}&overdue=1`)).meta.total, 0, 'tl.tr2: no overdue assignment in TR2');

  // The CEO covers every CALLCENTER room, so the Banko (no room) row stays out of reach.
  const overdueCeo = await list(ceo, `/assignments?q=${enc(TAG)}&overdue=1&pageSize=100`);
  assert.deepEqual(ids(overdueCeo.data), [fx.asg['overdue-yesterday']], 'mr.mahmoud: the call-center overdue row, not the Banko one');
  assert.equal((await list(admin, `/assignments?q=${enc(TAG)}&overdue=1`)).meta.total, 2, 'admin: both');
});

/* ───────────────────────────── GET /assets — conditionIn ───────────────────────────── */

test('GET /assets?conditionIn= — one condition, two conditions, and an unknown one is a 400 that lists the allowed values', async () => {
  const admin = await as('admin');

  const all = await list(admin, `/assets?q=${enc(TAG)}&pageSize=100`);
  assert.equal(all.meta.total, Object.keys(fx.asset).length, 'every fixture asset is listed');

  const poor = await list(admin, `/assets?q=${enc(TAG)}&conditionIn=POOR&pageSize=100`);
  assert.deepEqual(sorted(ids(poor.data)), sorted([fx.asset['overdue-yesterday laptop'], fx.asset['poor-free laptop']]), 'one value');
  assert.ok(poor.data.every((a) => a.condition === 'POOR'));
  assert.equal(poor.meta.total, 2);

  const damaged = await list(admin, `/assets?q=${enc(TAG)}&conditionIn=DAMAGED&pageSize=100`);
  assert.deepEqual(sorted(ids(damaged.data)), sorted([fx.asset['overdue-banko laptop'], fx.asset['damaged-free laptop']]));

  const both = await list(admin, `/assets?q=${enc(TAG)}&conditionIn=POOR,DAMAGED&pageSize=100`);
  assert.deepEqual(
    sorted(ids(both.data)),
    sorted([fx.asset['overdue-yesterday laptop'], fx.asset['overdue-banko laptop'], fx.asset['poor-free laptop'], fx.asset['damaged-free laptop']]),
    'two values = the union of the two conditions',
  );
  assert.equal(both.meta.total, 4);
  assert.ok(both.data.every((a) => ['POOR', 'DAMAGED'].includes(a.condition)));

  // Spaces around the comma are tolerated, and the order does not matter.
  const spaced = await list(admin, `/assets?q=${enc(TAG)}&conditionIn=${enc(' DAMAGED , POOR ')}&pageSize=100`);
  assert.deepEqual(sorted(ids(spaced.data)), sorted(ids(both.data)));

  // Composes with the existing filters: condition (intersection), status, hideDisposed, sort + pagination.
  assert.equal((await list(admin, `/assets?q=${enc(TAG)}&conditionIn=POOR,DAMAGED&condition=POOR`)).meta.total, 2, 'condition ∩ conditionIn');
  const available = await list(admin, `/assets?q=${enc(TAG)}&conditionIn=POOR,DAMAGED&status=AVAILABLE&pageSize=100`);
  assert.deepEqual(sorted(ids(available.data)), sorted([fx.asset['poor-free laptop'], fx.asset['damaged-free laptop']]), 'status=AVAILABLE narrows further');
  assert.equal((await list(admin, `/assets?q=${enc(TAG)}&conditionIn=POOR,DAMAGED&hideDisposed=1`)).meta.total, 4, 'hideDisposed composes');
  const paged = await list(admin, `/assets?q=${enc(TAG)}&conditionIn=POOR,DAMAGED&sort=condition&order=asc&pageSize=1`);
  assert.equal(paged.meta.total, 4);
  assert.equal(paged.meta.totalPages, 4);
  assert.equal(paged.data.length, 1);

  // An unknown condition is a 400 that names the allowed values (never a silent empty list).
  const allowed = 'Allowed: NEW, GOOD, FAIR, POOR, DAMAGED, DISPOSED';
  for (const bad of ['BROKEN', 'POOR,BROKEN', 'poor', '']) {
    const r = await admin.req('GET', `/assets?conditionIn=${enc(bad)}`);
    assert.equal(r.status, 400, `conditionIn=${JSON.stringify(bad)} must be a 400`);
    assert.equal(r.body.error.code, 'VALIDATION_ERROR');
    assert.equal(r.body.error.details[0].path, 'conditionIn');
    assert.match(r.body.error.details[0].message, new RegExp(allowed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
});

/* ───────────────────────────── GET /assets — missingPhoto ───────────────────────────── */

test('GET /assets?missingPhoto=1 — ASSIGNED with no photo at all (a gallery photo disqualifies the asset)', async () => {
  const admin = await as('admin');

  // Everything ASSIGNED in the fixture, with its gallery count: the filter must return exactly the zero-photo ones.
  const assigned = await list(admin, `/assets?q=${enc(TAG)}&status=ASSIGNED&pageSize=100`);
  const expected = assigned.data.filter((a) => a._count.photos === 0).map((a) => a.id);
  assert.ok(expected.length > 0 && expected.length < assigned.meta.total, 'the fixture has both kinds of ASSIGNED asset');

  const missing = await list(admin, `/assets?q=${enc(TAG)}&missingPhoto=1&pageSize=100`);
  assert.deepEqual(sorted(ids(missing.data)), sorted(expected), 'exactly the ASSIGNED assets with zero photos');
  assert.equal(missing.meta.total, expected.length);
  assert.ok(missing.data.every((a) => a.status === 'ASSIGNED' && a._count.photos === 0));

  // Named cases: the photo-carrying laptops are out, the photo-less ones are in.
  assert.ok(!ids(missing.data).includes(fx.asset['due-today laptop']), 'an ASSIGNED asset with a photo is not missing one');
  assert.ok(!ids(missing.data).includes(fx.asset['overdue-banko laptop']), 'nor this one');
  assert.ok(ids(missing.data).includes(fx.asset['overdue-yesterday laptop']), 'the photo-less assigned laptop is listed');
  assert.ok(ids(missing.data).includes(fx.asset['owed-tr2 adapter']), 'and so is a charger adapter that never came back');
  assert.ok(!ids(missing.data).includes(fx.asset['clean-tr1 phone']), 'a returned phone is not ASSIGNED any more');
  assert.equal((await list(admin, `/assets?q=${enc(`${TAG} due-today`)}&missingPhoto=1`)).meta.total, 0, 'the one-photo laptop is not missing a photo');
  assert.equal((await list(admin, `/assets?q=${enc(TAG)}&missingPhoto=1&status=AVAILABLE`)).meta.total, 0, 'contradicting status leaves nothing');
  assert.equal((await list(admin, `/assets?q=${enc(TAG)}&missingPhoto=0`)).meta.total, Object.keys(fx.asset).length, 'missingPhoto=0 is a no-op');

  // The asset room scope holds too: tl.tr1 sees the assets held by TR1 employees (all of them here) and no other.
  const tl1 = await as('tl.tr1');
  const scoped = await list(tl1, `/assets?q=${enc(TAG)}&missingPhoto=1&pageSize=100`);
  const heldInTr1 = assigned.data.filter((a) => a._count.photos === 0 && a.currentHolder?.id === fx.employees.sofia).map((a) => a.id);
  assert.deepEqual(sorted(ids(scoped.data)), sorted(heldInTr1), 'tl.tr1: the TR1-held assets only');
  assert.ok(!ids(scoped.data).includes(fx.asset['backup-old-tr2 phone']), 'tl.tr1 does not see the TR2 phone');
});

/* ───────────────────────────── the numbers, on one fixture ───────────────────────────── */

test('meta.total per filter on one fixture (the numbers the dashboard cards promise)', async () => {
  const admin = await as('admin');
  const cases = [
    ['GET /assignments?overdue=1', `/assignments?q=${enc(TAG)}&overdue=1&pageSize=100`],
    ['GET /assignments?status=ACTIVE&overdue=1', `/assignments?q=${enc(TAG)}&status=ACTIVE&overdue=1&pageSize=100`],
    ['GET /assignments?waBackupStale=1', `/assignments?q=${enc(TAG)}&waBackupStale=1&pageSize=100`],
    ['GET /assignments?status=ACTIVE&waBackupStale=1', `/assignments?q=${enc(TAG)}&status=ACTIVE&waBackupStale=1&pageSize=100`],
    ['GET /assignments?unreturned=1', `/assignments?q=${enc(TAG)}&unreturned=1&pageSize=100`],
    ['GET /assignments?status=RETURNED&unreturned=1', `/assignments?q=${enc(TAG)}&status=RETURNED&unreturned=1&pageSize=100`],
    ['GET /assets?conditionIn=POOR,DAMAGED', `/assets?q=${enc(TAG)}&conditionIn=POOR,DAMAGED&pageSize=100`],
    ['GET /assets?missingPhoto=1', `/assets?q=${enc(TAG)}&missingPhoto=1&pageSize=100`],
    ['GET /assignments (no filter, the fixture)', `/assignments?q=${enc(TAG)}&pageSize=100`],
    ['GET /assets (no filter, the fixture)', `/assets?q=${enc(TAG)}&pageSize=100`],
  ];
  const table = [];
  for (const [label, path] of cases) {
    const body = await list(admin, path);
    assert.equal(body.data.length, body.meta.total, `${label}: one page holds every fixture row`);
    assert.equal(body.meta.totalPages, 1, `${label}: a single page`);
    table.push([label, body.meta.total]);
  }
  console.log('\n  meta.total per filter, same fixture (q="P20B <RUN>"):');
  for (const [label, total] of table) console.log(`    ${label.padEnd(56)} ${String(total).padStart(3)}`);

  // The fixture is intact here: two returned kits still owe an adapter each.
  assert.equal(table.find(([l]) => l === 'GET /assignments?unreturned=1')[1], 2);
});

/* ───────────────────────────── unreturned=1 follows the derivation (last: it changes the fixture) ───────────────────────────── */

test('unreturned=1 follows getUnreturned(): settling the last OPEN item removes the assignment from the list', async () => {
  const admin = await as('admin');
  const before = await list(admin, `/assignments?q=${enc(TAG)}&unreturned=1&pageSize=100`);
  assert.equal(before.meta.total, 2);

  const settled = await admin.req('POST', `/assignments/${fx.asg['owed-tr1']}/unreturned/resolve`, {
    body: { assetId: fx.asset['owed-tr1 adapter'], resolution: 'RETURNED' },
  });
  assert.equal(settled.status, 200, JSON.stringify(settled.body));
  assert.deepEqual(settled.body.data.unreturned.map((e) => [e.status, e.resolution.kind]), [['RESOLVED', 'RETURNED']]);

  const after = await list(admin, `/assignments?q=${enc(TAG)}&unreturned=1&pageSize=100`);
  assert.deepEqual(ids(after.data), [fx.asg['owed-tr2']], 'the settled assignment is gone, the one still owing stays');
  assert.equal(after.meta.total, 1);
  assert.equal((await list(admin, `/assignments?q=${enc(`${TAG} owed-tr1`)}&unreturned=1`)).meta.total, 0);
});
