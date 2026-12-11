'use strict';
/**
 * Phase 16 — card BE-16A (docs/PHASE_16_CLEANUP.md §1 assignment filters + §2 bulk return).
 *
 * Talks to a RUNNING server over HTTP only (BASE_URL) and builds its own rows through the API, so the file can be
 * run twice. Point it at your own server + scratch database, never at the dev server behind :4000 or handovers_dev:
 *
 *   createdb p16_bulk
 *   DATABASE_URL='postgresql://postgres@localhost:5432/p16_bulk?schema=public' npx prisma migrate deploy && npm run seed
 *   DATABASE_URL='…same…' LOGIN_RATE_LIMIT=1000 PORT=3129 node src/server.js &
 *   DATABASE_URL='…same…' BASE_URL=http://localhost:3129 node --test tests/phase16.bulkreturn.test.js
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const BASE = process.env.BASE_URL || '';
if (!BASE) throw new Error('phase16.bulkreturn.test.js needs BASE_URL (your own server, e.g. http://localhost:3129)');
if (new URL(BASE).port === '4000') throw new Error('refusing to run against :4000 (the shared dev server) — start your own server on another port');

const DB_URL = process.env.DATABASE_URL || '';
if (!DB_URL) throw new Error('phase16.bulkreturn.test.js needs DATABASE_URL (your own scratch database)');
if (/handovers_dev/.test(DB_URL)) throw new Error('refusing to touch handovers_dev — use a scratch database');

const prisma = require('../src/db');

/* ───────────────────────────── tiny API client (same shape as phase15.bulk.test.js) ───────────────────────────── */

const PW = { admin: 'Admin#12345', manager: 'Manager#12345', 'tl.tr1': 'Leader#12345', 'mr.mahmoud': 'Mahmoud#12345' };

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
    return { status: res.status, body: json, headers: res.headers };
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

/* ───────────────────────────── fixtures ───────────────────────────── */

const PREFIX = 'P16 Bulk'; // every asset this suite creates starts with this
const ACCOUNT_IDENTIFIER = 'p16.bulk.return@clinic.bitrix24.com'; // the Bitrix account this suite creates

const fx = {}; // fixture ids + codes
const mkAsg = {}; // fixture creations, by key

async function createAsset(c, categoryId, name, extra = {}) {
  const r = await c.req('POST', '/assets', { body: { categoryId, name: `${PREFIX} ${name}`, ...extra } });
  assert.equal(r.status, 201, `create asset ${name}: ${JSON.stringify(r.body)}`);
  return r.body.data;
}

async function assignGeneric(c, { employeeId, assetId, accessoryAssetIds, workIdentityId }) {
  const r = await c.req('POST', '/assignments/generic', {
    body: { type: 'GENERAL', employeeId, assetId, ...(accessoryAssetIds ? { accessoryAssetIds } : {}), ...(workIdentityId ? { workIdentityId } : {}) },
  });
  assert.equal(r.status, 201, `create assignment: ${JSON.stringify(r.body)}`);
  return r.body.data;
}

/** Create one ACTIVE assignment with a fresh PRIMARY asset (and return the asset ids too). */
async function makeGeneric(key, { name, employeeId, category = 'Laptops', accessoryAssetIds, workIdentityId }) {
  const admin = await as('admin');
  const asset = await createAsset(admin, fx.categories[category], `${name} primary`);
  const accessories = accessoryAssetIds ?? [];
  const assignment = await assignGeneric(admin, { employeeId, assetId: asset.id, accessoryAssetIds: accessories.length ? accessories : undefined, workIdentityId });
  fx.assignments[key] = assignment;
  fx.assetsByAssignment[key] = [asset.id, ...accessories];
  return assignment;
}

/** Delete the fixture rows this suite owns (re-runnable after a crashed run): assignments first, then their assets. */
async function cleanup() {
  const assets = await prisma.asset.findMany({ where: { name: { startsWith: PREFIX } }, select: { id: true } });
  const assetIds = assets.map((a) => a.id);
  if (assetIds.length) {
    const rows = await prisma.assignment.findMany({ where: { assetId: { in: assetIds } }, select: { id: true } });
    const ids = rows.map((r) => r.id);
    if (ids.length) {
      await prisma.account.updateMany({ where: { currentAssignmentId: { in: ids } }, data: { currentAssignmentId: null } });
      await prisma.assignmentTimelineEntry.deleteMany({ where: { assignmentId: { in: ids } } }); // RESTRICT, no cascade
      await prisma.returnRecord.deleteMany({ where: { assignmentId: { in: ids } } }); // its comparison fields cascade
      await prisma.assignment.deleteMany({ where: { id: { in: ids } } });
    }
    await prisma.asset.deleteMany({ where: { id: { in: assetIds } } });
  }
  await prisma.account.deleteMany({ where: { identifier: ACCOUNT_IDENTIFIER } });
  await prisma.auditLog.deleteMany({ where: { action: { startsWith: 'assignment.bulkReturn' } } });
}

before(async () => {
  await cleanup();

  const admin = await as('admin');
  const [sofia, elif, ayse] = await Promise.all([
    prisma.employee.findFirst({ where: { fullName: 'Sofia Petrova' } }), // Call Center, room TR1
    prisma.employee.findFirst({ where: { fullName: 'Elif Demir' } }), // Call Center, room TR2
    prisma.employee.findFirst({ where: { fullName: 'Ayse Celik' } }), // Banko, no room
  ]);
  const [callCenter, banko] = await Promise.all([
    prisma.departmentTeam.findUnique({ where: { name: 'Call Center' } }),
    prisma.departmentTeam.findUnique({ where: { name: 'Banko' } }),
  ]);
  const [tr1, tr2] = await Promise.all([prisma.room.findUnique({ where: { code: 'TR1' } }), prisma.room.findUnique({ where: { code: 'TR2' } })]);
  const seatTr1 = await prisma.workIdentity.findFirst({ where: { name: 'sofia', roomId: tr1?.id } });
  const categories = Object.fromEntries(
    (await prisma.assetCategory.findMany({ where: { name: { in: ['Laptops', 'Printers', 'Phones', 'SIM Cards', 'Charger Cables', 'Charger Adapters'] } } })).map((c) => [c.name, c.id]),
  );
  assert.ok(sofia && elif && ayse, 'the seed is loaded (Sofia / Elif / Ayse)');
  assert.ok(callCenter && banko, 'the seed has the Call Center and Banko departments');
  assert.ok(tr1 && tr2 && seatTr1, 'the seed has rooms TR1/TR2 and the "sofia" TR1 seat');
  assert.ok(categories.Laptops && categories.Printers && categories.Phones && categories['SIM Cards'] && categories['Charger Cables'] && categories['Charger Adapters'], 'the seed has the categories');

  // A Bitrix account only this suite uses, so "accounts unbound" is observable and no other suite is disturbed.
  const acc = await admin.req('POST', '/accounts', { body: { kind: 'BITRIX', identifier: ACCOUNT_IDENTIFIER, email: ACCOUNT_IDENTIFIER, password: 'P16-Bulk-Pass!' } });
  assert.equal(acc.status, 201, `create the fixture Bitrix account: ${JSON.stringify(acc.body)}`);

  fx.dept = { callCenter: callCenter.id, banko: banko.id };
  fx.room = { tr1: tr1.id, tr2: tr2.id };
  fx.categories = categories;
  fx.employees = { sofia: sofia.id, elif: elif.id, ayse: ayse.id };
  fx.seatTr1 = seatTr1.id;
  fx.account = acc.body.data.id;
  fx.assignments = {};
  fx.assetsByAssignment = {};

  /* §1 fixtures — one Call Center/TR1 employee with no seat, one Banko employee with no room, one Call Center
     employee at a TR1 seat and one with no seat in TR2 (the seat-else-employee room rule, both directions). */
  await makeGeneric('aTr1', { name: 'list tr1', employeeId: fx.employees.sofia });
  await makeGeneric('aBanko', { name: 'list banko', employeeId: fx.employees.ayse });
  await makeGeneric('aSeatTr1', { name: 'seat tr1', employeeId: fx.employees.elif, workIdentityId: fx.seatTr1 });
  await makeGeneric('aTr2', { name: 'tr2 no seat', employeeId: fx.employees.elif });

  /* §2 fixtures — the three ACTIVE assignments the bulk return hands back together. The third one is a full phone
     handover (phone + SIM + cable + adapter + a bound Bitrix account) so "accounts unbound" is a real check. */
  await makeGeneric('trio1', { name: 'trio 1', employeeId: fx.employees.sofia, accessoryAssetIds: [(await createAsset(admin, categories.Printers, 'trio 1 accessory')).id] });
  await makeGeneric('trio2', { name: 'trio 2', employeeId: fx.employees.sofia });
  const phoneAsset = await createAsset(admin, categories.Phones, `${PREFIX} trio 3 phone`);
  const sim = await createAsset(admin, categories['SIM Cards'], `${PREFIX} trio 3 sim`, { customFields: { phone_number: `9053${String(Date.now()).slice(-7)}` } });
  const cable = await createAsset(admin, categories['Charger Cables'], `${PREFIX} trio 3 cable`);
  const adapter = await createAsset(admin, categories['Charger Adapters'], `${PREFIX} trio 3 adapter`);
  const phone = await admin.req('POST', '/assignments/phone', {
    body: {
      employeeId: fx.employees.sofia,
      phoneAssetId: phoneAsset.id,
      sim1AssetId: sim.id,
      chargerCableAssetId: cable.id,
      chargerAdapterAssetId: adapter.id,
      bitrixAccountId: fx.account,
    },
  });
  assert.equal(phone.status, 201, `create the phone assignment: ${JSON.stringify(phone.body)}`);
  fx.assignments.trio3 = phone.body.data;
  fx.assetsByAssignment.trio3 = [phoneAsset.id, sim.id, cable.id, adapter.id];

  // Every fixture asset comes back in a condition; the bulk return must leave them exactly as they are.
  fx.conditionsBefore = Object.fromEntries(
    (await prisma.asset.findMany({ where: { id: { in: Object.values(fx.assetsByAssignment).flat() } }, select: { id: true, condition: true } })).map((a) => [a.id, a.condition]),
  );
});

after(async () => {
  await cleanup();
  await prisma.$disconnect();
});

/* ───────────────────────────── §1 list filters ───────────────────────────── */

test('GET /assignments — departmentTeamId filters on the employee\'s own department; every row carries employee.department', async () => {
  const admin = await as('admin');

  const banko = await admin.req('GET', `/assignments?departmentTeamId=${fx.dept.banko}&pageSize=100`);
  assert.equal(banko.status, 200, JSON.stringify(banko.body));
  const bankoIds = banko.body.data.map((r) => r.id);
  assert.ok(bankoIds.includes(fx.assignments.aBanko.id), 'the Banko assignment is listed');
  assert.ok(!bankoIds.includes(fx.assignments.aTr1.id), 'a Call Center assignment is not');
  assert.ok(banko.body.data.every((r) => r.employee.department?.name === 'Banko'), 'every row belongs to the filter department');
  assert.ok(banko.body.data.every((r) => r.employee.department?.id === fx.dept.banko), 'with the department id');
  assert.ok(banko.body.data.every((r) => !('departmentTeam' in r.employee)), 'the raw relation name is not leaked — the row says department');

  // Department + room compose, and the room filter keeps the seat-else-employee rule: the TR1 seat wins over the
  // employee's own TR2 room, so Elif's seat assignment is found under TR1 and her no-seat one is not.
  const atSeat = await admin.req('GET', `/assignments?departmentTeamId=${fx.dept.callCenter}&roomId=${fx.room.tr1}&q=${fx.assignments.aSeatTr1.assignmentCode}&pageSize=100`);
  assert.equal(atSeat.status, 200, JSON.stringify(atSeat.body));
  assert.deepEqual(atSeat.body.data.map((r) => r.id), [fx.assignments.aSeatTr1.id], 'seat room TR1 + Call Center department');
  const noSeat = await admin.req('GET', `/assignments?departmentTeamId=${fx.dept.callCenter}&roomId=${fx.room.tr1}&q=${fx.assignments.aTr2.assignmentCode}&pageSize=100`);
  assert.equal(noSeat.status, 200, JSON.stringify(noSeat.body));
  assert.deepEqual(noSeat.body.data, [], 'employee room TR2 is not in TR1');

  // The new filter does not disturb the filters that were there: employeeId still narrows, status still filters.
  const byEmployee = await admin.req('GET', `/assignments?departmentTeamId=${fx.dept.callCenter}&employeeId=${fx.employees.elif}&pageSize=100`);
  assert.ok(byEmployee.body.data.length >= 2, 'Elif\'s two Call Center assignments');
  assert.ok(byEmployee.body.data.every((r) => r.employeeId === fx.employees.elif));
  const returned = await admin.req('GET', `/assignments?departmentTeamId=${fx.dept.callCenter}&status=RETURNED&pageSize=100`);
  assert.equal(returned.status, 200);
  assert.ok(returned.body.data.every((r) => r.status === 'RETURNED'));
});

/* ───────────────────────────── §2 bulk return ───────────────────────────── */

test('POST /assignments/bulk/return — three ACTIVE assignments: assets AVAILABLE, items returned, accounts unbound, records exist', async () => {
  const admin = await as('admin');
  const keys = ['trio1', 'trio2', 'trio3'];
  const trio = keys.map((k) => fx.assignments[k]);
  const expectedAssetIds = keys.flatMap((k) => fx.assetsByAssignment[k]);

  const r = await admin.req('POST', '/assignments/bulk/return', { body: { ids: trio.map((a) => a.id) } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.data.skipped, [], 'nothing skipped');
  assert.deepEqual([...r.body.data.returned].sort(), trio.map((a) => a.assignmentCode).sort(), 'the three codes came back');

  // The records stay (never deleted), the assignments are RETURNED.
  for (const a of trio) {
    const row = await prisma.assignment.findUnique({ where: { id: a.id }, include: { items: true, returnRecords: true } });
    assert.equal(row.status, 'RETURNED', `${a.assignmentCode} is RETURNED`);
    assert.ok(row.returnedAt, `${a.assignmentCode} carries returnedAt`);
    assert.ok(row.items.length > 0 && row.items.every((i) => i.isActive === false), `${a.assignmentCode}: every item is inactive`);
    assert.equal(row.returnRecords.length, 1, `${a.assignmentCode} has exactly one return record`);
    const record = await prisma.returnRecord.findUnique({ where: { id: row.returnRecords[0].id }, include: { comparisonFields: true } });
    assert.ok(record.comparisonFields.length > 0, `${a.assignmentCode}: the comparison fields were recorded`);
  }

  // Assets go back to inventory, unheld, with their condition untouched (no returnCondition was given).
  const assets = await prisma.asset.findMany({ where: { id: { in: expectedAssetIds } } });
  assert.equal(assets.length, expectedAssetIds.length);
  for (const asset of assets) {
    assert.equal(asset.status, 'AVAILABLE', `${asset.code} is AVAILABLE`);
    assert.equal(asset.currentHolderEmployeeId, null, `${asset.code} has no holder`);
    assert.equal(asset.condition, fx.conditionsBefore[asset.id], `${asset.code}: the condition stayed ${asset.condition}`);
  }

  // The bound Bitrix account was unbound.
  assert.equal((await prisma.account.findUnique({ where: { id: fx.account } })).currentAssignmentId, null, 'the Bitrix account is free again');

  // The return ran the existing flow: RETURNED timeline entries, and the detail endpoint agrees.
  const timeline = await prisma.assignmentTimelineEntry.count({ where: { assignmentId: { in: trio.map((a) => a.id) }, eventType: 'RETURNED' } });
  assert.ok(timeline >= trio.length, 'one RETURNED timeline entry per assignment at least');
  const detail = await admin.req('GET', `/assignments/${trio[0].id}`);
  assert.equal(detail.status, 200, JSON.stringify(detail.body));
  assert.equal(detail.body.data.status, 'RETURNED');
  assert.equal(detail.body.data.returnRecords.length, 1);

  // Auditing: one row per assignment (targetId = the assignment) and one summary row with the ids and the counts.
  const perAssignment = await prisma.auditLog.findMany({ where: { action: 'assignment.bulkReturn', targetId: { in: trio.map((a) => a.id) } } });
  assert.equal(perAssignment.length, 3, 'one audit row per assignment');
  const summary = await prisma.auditLog.findFirst({ where: { action: 'assignment.bulkReturn.summary' }, orderBy: { createdAt: 'desc' } });
  assert.ok(summary, 'the summary audit row exists');
  assert.deepEqual([...summary.meta.ids].sort(), trio.map((a) => a.id).sort());
  assert.equal(summary.meta.requested, 3);
  assert.equal(summary.meta.returned, 3);
  assert.deepEqual(summary.meta.skipped, []);
});

test('POST /assignments/bulk/return — a 3-id call with one already-returned id: the RETURNED one is skipped, both ACTIVE ones return', async () => {
  const admin = await as('admin');
  const already = fx.assignments.trio1; // returned by the test above
  const active = [fx.assignments.aSeatTr1, fx.assignments.aTr2];

  const r = await admin.req('POST', '/assignments/bulk/return', { body: { ids: [already.id, ...active.map((a) => a.id)] } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.data, { returned: active.map((a) => a.assignmentCode), skipped: [{ id: already.id, code: already.assignmentCode, reason: 'not active' }] });
  assert.equal((await prisma.assignment.findUnique({ where: { id: active[0].id } })).status, 'RETURNED', 'the TR1-seat assignment returned');
  assert.equal((await prisma.assignment.findUnique({ where: { id: active[1].id } })).status, 'RETURNED', 'the TR2 assignment returned');
});

test('POST /assignments/bulk/return — a broken id in the middle never aborts the rest (and returnCondition is applied)', async () => {
  const admin = await as('admin');
  const missing = crypto.randomUUID();
  const live = [fx.assignments.aTr1, fx.assignments.aBanko];

  const r = await admin.req('POST', '/assignments/bulk/return', { body: { ids: [missing, ...live.map((a) => a.id)], returnCondition: 'FAIR' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.data.returned, live.map((a) => a.assignmentCode), 'the two ACTIVE ids still returned');
  assert.deepEqual(r.body.data.skipped, [{ id: missing, code: null, reason: 'not found' }]);

  // returnCondition is the condition the PRIMARY asset comes back in — the rest of the assets are untouched.
  for (const a of live) {
    assert.equal((await prisma.assignment.findUnique({ where: { id: a.id } })).status, 'RETURNED');
    const primary = await prisma.asset.findUnique({ where: { id: a.assetId } });
    assert.equal(primary.condition, 'FAIR', `${primary.code} came back FAIR`);
    assert.equal(primary.status, 'AVAILABLE');
  }

  // A repeated id exercises the per-id catch path: the second copy is already RETURNED by the first, so its return
  // throws inside the loop — it comes back as a skipped row and nothing else is affected.
  const dup = await makeGeneric('dup', { name: 'duplicate id', employeeId: fx.employees.sofia });
  const twice = await admin.req('POST', '/assignments/bulk/return', { body: { ids: [dup.id, dup.id] } });
  assert.equal(twice.status, 200, JSON.stringify(twice.body));
  assert.deepEqual(twice.body.data.returned, [dup.assignmentCode], 'the first copy returned');
  assert.equal(twice.body.data.skipped.length, 1, 'the second copy is a per-id failure, not an abort');
  assert.equal(twice.body.data.skipped[0].id, dup.id);
  assert.match(twice.body.data.skipped[0].reason, /not ACTIVE/i);
});

test('POST /assignments/bulk/return — a team leader returns own-room ids and another room is skipped with `forbidden`', async () => {
  const admin = await as('admin');
  const own = await makeGeneric('tlOwn', { name: 'tl own', employeeId: fx.employees.sofia }); // Sofia: room TR1
  const other = await makeGeneric('tlOther', { name: 'tl other', employeeId: fx.employees.elif }); // Elif: no seat, room TR2

  const tl = await as('tl.tr1');
  const r = await tl.req('POST', '/assignments/bulk/return', { body: { ids: [other.id, own.id] } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.data.returned, [own.assignmentCode], 'the TR1 assignment returned');
  assert.deepEqual(r.body.data.skipped, [{ id: other.id, code: other.assignmentCode, reason: 'forbidden' }]);
  assert.equal((await prisma.assignment.findUnique({ where: { id: own.id } })).status, 'RETURNED');
  assert.equal((await prisma.assignment.findUnique({ where: { id: other.id } })).status, 'ACTIVE', 'the TR2 assignment is untouched');

  // ...the shape of the doc: a single return still works, so the fixture is not left ACTIVE.
  const single = await admin.req('POST', `/assignments/${other.id}/return`, { body: {} });
  assert.equal(single.status, 200, JSON.stringify(single.body));
});

test('POST /assignments/bulk/return — ADMIN / MANAGER / TEAM_LEADER only; a call-center manager is refused', async () => {
  const admin = await as('admin');
  const mine = await makeGeneric('mgrOwn', { name: 'manager owned', employeeId: fx.employees.sofia });

  const manager = await as('manager');
  const ok = await manager.req('POST', '/assignments/bulk/return', { body: { ids: [mine.id] } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual(ok.body.data.returned, [mine.assignmentCode], 'a MANAGER may hand back');

  const ccm = await as('mr.mahmoud');
  const refused = await ccm.req('POST', '/assignments/bulk/return', { body: { ids: [crypto.randomUUID()] } });
  assert.equal(refused.status, 403, JSON.stringify(refused.body));
  assert.equal(refused.body.error.code, 'FORBIDDEN');

  const anonymous = new Client();
  assert.equal((await anonymous.req('POST', '/assignments/bulk/return', { body: { ids: [crypto.randomUUID()] } })).status, 401);
});

test('POST /assignments/bulk/return — 0 ids and 101 ids are 400s, an empty body too, and nothing is returned', async () => {
  const admin = await as('admin');
  const before = await prisma.assignment.count({ where: { status: 'ACTIVE' } });

  const empty = await admin.req('POST', '/assignments/bulk/return', { body: { ids: [] } });
  assert.equal(empty.status, 400, JSON.stringify(empty.body));
  assert.equal(empty.body.error.code, 'VALIDATION_ERROR');

  const tooMany = await admin.req('POST', '/assignments/bulk/return', { body: { ids: Array.from({ length: 101 }, () => crypto.randomUUID()) } });
  assert.equal(tooMany.status, 400, JSON.stringify(tooMany.body));
  assert.equal(tooMany.body.error.code, 'VALIDATION_ERROR');

  const noIds = await admin.req('POST', '/assignments/bulk/return', { body: {} });
  assert.equal(noIds.status, 400, JSON.stringify(noIds.body));

  const notUuid = await admin.req('POST', '/assignments/bulk/return', { body: { ids: ['not-a-uuid'] } });
  assert.equal(notUuid.status, 400, JSON.stringify(notUuid.body));

  assert.equal(await prisma.assignment.count({ where: { status: 'ACTIVE' } }), before, 'no assignment changed status');
});
