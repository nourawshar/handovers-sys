'use strict';
/**
 * Phase 17 — card BE-17B (docs/PHASE_17_SAFETY.md §2 — employee bulk status + bulk delete).
 *
 * Talks to a RUNNING server over HTTP only (BASE_URL) and builds its own rows through the API, so the file can be
 * run twice. Point it at your own server + scratch database, never at the dev server behind :4000 or handovers_dev:
 *
 *   createdb p17_emp
 *   DATABASE_URL='postgresql://postgres@localhost:5432/p17_emp?schema=public' npx prisma migrate deploy && npm run seed
 *   DATABASE_URL='…same…' NODE_ENV=test PORT=3137 node src/server.js &
 *   DATABASE_URL='…same…' BASE_URL=http://localhost:3137 node --test tests/phase17.employees.test.js
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const BASE = process.env.BASE_URL || '';
if (!BASE) throw new Error('phase17.employees.test.js needs BASE_URL (your own server, e.g. http://localhost:3137)');
if (new URL(BASE).port === '4000') throw new Error('refusing to run against :4000 (the shared dev server) — start your own server on another port');

const DB_URL = process.env.DATABASE_URL || '';
if (!DB_URL) throw new Error('phase17.employees.test.js needs DATABASE_URL (your own scratch database)');
if (/handovers_dev/.test(DB_URL)) throw new Error('refusing to touch handovers_dev — use a scratch database');

const prisma = require('../src/db');

/* ───────────────────────────── tiny API client (same shape as phase16.bulkreturn.test.js) ───────────────────────────── */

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

const PREFIX = 'P17 Bulk'; // every employee and asset this suite creates starts with this
const RUN = crypto.randomBytes(3).toString('hex'); // keeps names unique across re-runs even after a crashed cleanup

const fx = { created: [] }; // every employee/asset id this run created (belt and braces next to the PREFIX sweep)

/** Create an employee through the API (ADMIN) in the seeded Banko department; returns the created row. */
async function createEmployee(c, label) {
  const fullName = `${PREFIX} ${label} ${RUN}`;
  const r = await c.req('POST', '/employees', { body: { fullName, departmentTeamId: fx.departmentTeamId } });
  assert.equal(r.status, 201, `create employee ${fullName}: ${JSON.stringify(r.body)}`);
  fx.created.push(r.body.data.id);
  return r.body.data;
}

/** Create one PRIMARY asset and hand it to `employeeId` (an ACTIVE GENERAL assignment). */
async function assignAssetTo(c, employeeId, label) {
  const assetRes = await c.req('POST', '/assets', { body: { categoryId: fx.categoryId, name: `${PREFIX} asset ${label} ${RUN}` } });
  assert.equal(assetRes.status, 201, `create asset ${label}: ${JSON.stringify(assetRes.body)}`);
  const asset = assetRes.body.data;
  fx.created.push(asset.id);

  const asg = await c.req('POST', '/assignments/generic', { body: { type: 'GENERAL', employeeId, assetId: asset.id } });
  assert.equal(asg.status, 201, `assign asset ${label}: ${JSON.stringify(asg.body)}`);
  return { asset, assignment: asg.body.data };
}

const BULK_ACTIONS = ['employee.bulkStatus', 'employee.bulkStatus.summary', 'employee.bulkDelete', 'employee.bulkDelete.summary'];

/** Remove every row this suite owns — re-runnable after a crashed run (assignments before employees, RESTRICT FKs). */
async function cleanup() {
  const emps = await prisma.employee.findMany({ where: { fullName: { startsWith: PREFIX } }, select: { id: true } });
  const empIds = emps.map((e) => e.id);

  const asgs = await prisma.assignment.findMany({
    where: { OR: [{ employeeId: { in: empIds } }, { asset: { name: { startsWith: PREFIX } } }] },
    select: { id: true },
  });
  const asgIds = asgs.map((a) => a.id);
  if (asgIds.length) {
    await prisma.account.updateMany({ where: { currentAssignmentId: { in: asgIds } }, data: { currentAssignmentId: null } });
    await prisma.assignmentTimelineEntry.deleteMany({ where: { assignmentId: { in: asgIds } } }); // RESTRICT
    await prisma.returnRecord.deleteMany({ where: { assignmentId: { in: asgIds } } });
    await prisma.photo.deleteMany({ where: { assignmentId: { in: asgIds } } });
    await prisma.assignmentItem.deleteMany({ where: { assignmentId: { in: asgIds } } }); // RESTRICT on assetId
    await prisma.phoneAssignmentDetail.deleteMany({ where: { assignmentId: { in: asgIds } } });
    await prisma.assignment.deleteMany({ where: { id: { in: asgIds } } });
  }

  const assets = await prisma.asset.findMany({ where: { name: { startsWith: PREFIX } }, select: { id: true } });
  const assetIds = assets.map((a) => a.id);
  if (assetIds.length) {
    await prisma.assignmentItem.deleteMany({ where: { assetId: { in: assetIds } } }); // RESTRICT
    await prisma.assignmentTimelineEntry.deleteMany({ where: { assetId: { in: assetIds } } });
    await prisma.photo.deleteMany({ where: { assetId: { in: assetIds } } });
    await prisma.phoneDetail.deleteMany({ where: { assetId: { in: assetIds } } });
    await prisma.account.updateMany({ where: { assetId: { in: assetIds } }, data: { assetId: null } });
    await prisma.asset.deleteMany({ where: { id: { in: assetIds } } });
  }

  await prisma.employee.deleteMany({ where: { id: { in: empIds } } });
  await prisma.auditLog.deleteMany({ where: { action: { in: BULK_ACTIONS } } });
}

before(async () => {
  await cleanup();

  const [banko] = await Promise.all([prisma.departmentTeam.findUnique({ where: { name: 'Banko' } })]);
  const category = await prisma.assetCategory.findFirst({ where: { name: 'Laptops', parentId: null } });
  assert.ok(banko, 'the seed has the Banko department');
  assert.ok(category, 'the seed has the Laptops category');

  fx.departmentTeamId = banko.id;
  fx.categoryId = category.id;

  await as('admin'); // fail fast if the seed users are not there
});

after(async () => {
  await cleanup();
  await prisma.$disconnect();
});

/* ───────────────────────────── §2 bulk status ───────────────────────────── */

test('POST /employees/bulk/status — three employees to LEFT in one call, the already-Left one is skipped as unchanged', async () => {
  const admin = await as('admin');
  const a = await createEmployee(admin, 'status a');
  const b = await createEmployee(admin, 'status b');
  const c = await createEmployee(admin, 'status c');
  assert.equal(a.status, 'ACTIVE');

  // c is already Left before the call.
  const pre = await admin.req('PATCH', `/employees/${c.id}`, { body: { status: 'LEFT' } });
  assert.equal(pre.status, 200, JSON.stringify(pre.body));

  const r = await admin.req('POST', '/employees/bulk/status', { body: { ids: [a.id, b.id, c.id], status: 'LEFT' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.data, {
    updated: [a.fullName, b.fullName],
    skipped: [{ id: c.id, fullName: c.fullName, reason: 'unchanged' }],
  });

  // The database agrees, and nothing else changed.
  const rows = await prisma.employee.findMany({ where: { id: { in: [a.id, b.id, c.id] } }, select: { id: true, status: true } });
  assert.ok(rows.every((row) => row.status === 'LEFT'), 'all three are LEFT');

  // One audit row per employee whose status changed, plus the summary row.
  const perEmployee = await prisma.auditLog.findMany({ where: { action: 'employee.bulkStatus', targetId: { in: [a.id, b.id] } } });
  assert.equal(perEmployee.length, 2, 'one audit row per changed employee');
  const summary = await prisma.auditLog.findFirst({ where: { action: 'employee.bulkStatus.summary' }, orderBy: { createdAt: 'desc' } });
  assert.ok(summary, 'the summary audit row exists');
  assert.deepEqual([...summary.meta.ids].sort(), [a.id, b.id, c.id].sort());
  assert.equal(summary.meta.requested, 3);
  assert.equal(summary.meta.status, 'LEFT');
  assert.equal(summary.meta.updated, 2);
  assert.deepEqual(summary.meta.skipped, [{ id: c.id, reason: 'unchanged' }]);
});

test('POST /employees/bulk/status — a status change touches nothing else: the ACTIVE handover stays ACTIVE and the asset stays with them', async () => {
  const admin = await as('admin');
  const holder = await createEmployee(admin, 'status holder');
  const { asset, assignment } = await assignAssetTo(admin, holder.id, 'status holder');

  const r = await admin.req('POST', '/employees/bulk/status', { body: { ids: [holder.id], status: 'ON_LEAVE' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.data, { updated: [holder.fullName], skipped: [] });
  assert.equal((await prisma.employee.findUnique({ where: { id: holder.id } })).status, 'ON_LEAVE');

  assert.equal((await prisma.assignment.findUnique({ where: { id: assignment.id } })).status, 'ACTIVE', 'the handover was not closed');
  const row = await prisma.asset.findUnique({ where: { id: asset.id } });
  assert.equal(row.status, 'ASSIGNED', 'the asset was not freed');
  assert.equal(row.currentHolderEmployeeId, holder.id, 'the asset still names the holder');

  // ON_LEAVE -> ACTIVE is allowed too (the UI offers all three).
  const back = await admin.req('POST', '/employees/bulk/status', { body: { ids: [holder.id], status: 'ACTIVE' } });
  assert.equal(back.status, 200, JSON.stringify(back.body));
  assert.deepEqual(back.body.data.updated, [holder.fullName]);
});

test('POST /employees/bulk/status — an unknown id mid-batch is a skipped row, never an abort', async () => {
  const admin = await as('admin');
  const a = await createEmployee(admin, 'status mid a');
  const missing = crypto.randomUUID();

  const r = await admin.req('POST', '/employees/bulk/status', { body: { ids: [a.id, missing], status: 'LEFT' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.data.updated, [a.fullName]);
  assert.deepEqual(r.body.data.skipped, [{ id: missing, fullName: null, reason: 'not found' }]);
  assert.equal((await prisma.employee.findUnique({ where: { id: a.id } })).status, 'LEFT');
});

/* ───────────────────────────── §2 bulk delete ───────────────────────────── */

test('POST /employees/bulk/delete — refuses the active holder and the history row, deletes the clean one', async () => {
  const admin = await as('admin');

  // holder — an ACTIVE assignment right now
  const holder = await createEmployee(admin, 'delete holder');
  const { assignment } = await assignAssetTo(admin, holder.id, 'delete holder');

  // history — the handover was returned, so only history rows remain
  const history = await createEmployee(admin, 'delete history');
  const returned = await assignAssetTo(admin, history.id, 'delete history');
  const back = await admin.req('POST', `/assignments/${returned.assignment.id}/return`, { body: {} });
  assert.equal(back.status, 200, JSON.stringify(back.body));

  // clean — nothing references them
  const clean = await createEmployee(admin, 'delete clean');
  const missing = crypto.randomUUID();

  const r = await admin.req('POST', '/employees/bulk/delete', { body: { ids: [holder.id, history.id, clean.id, missing] } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.data, {
    deleted: [clean.fullName],
    skipped: [
      { id: holder.id, fullName: holder.fullName, reason: 'holds active handovers — return them first' },
      { id: history.id, fullName: history.fullName, reason: 'has handover history — set them to Left instead' },
      { id: missing, fullName: null, reason: 'not found' },
    ],
  });

  // Never a cascade: the clean row is gone, the other two are untouched, and their handovers/history are intact.
  assert.equal(await prisma.employee.findUnique({ where: { id: clean.id } }), null, 'the clean employee row is deleted');
  assert.ok(await prisma.employee.findUnique({ where: { id: holder.id } }), 'the holder still exists');
  assert.ok(await prisma.employee.findUnique({ where: { id: history.id } }), 'the history employee still exists');
  assert.equal((await prisma.assignment.findUnique({ where: { id: assignment.id } })).status, 'ACTIVE');
  assert.equal((await prisma.assignment.findUnique({ where: { id: returned.assignment.id } })).status, 'RETURNED');
  assert.ok((await prisma.assignmentTimelineEntry.count({ where: { employeeId: history.id } })) > 0, 'the timeline rows stayed');

  // One audit row per deleted employee, plus the summary row.
  const perEmployee = await prisma.auditLog.findMany({ where: { action: 'employee.bulkDelete', targetId: clean.id } });
  assert.equal(perEmployee.length, 1, 'one audit row for the deleted employee');
  assert.equal(perEmployee[0].meta.fullName, clean.fullName);
  const summary = await prisma.auditLog.findFirst({ where: { action: 'employee.bulkDelete.summary' }, orderBy: { createdAt: 'desc' } });
  assert.ok(summary, 'the summary audit row exists');
  assert.deepEqual([...summary.meta.ids].sort(), [holder.id, history.id, clean.id, missing].sort());
  assert.equal(summary.meta.requested, 4);
  assert.equal(summary.meta.deleted, 1);
  assert.equal(summary.meta.skipped.length, 3);
});

test('POST /employees/bulk/delete — the same id twice: the first deletes, the second is reported, nothing throws', async () => {
  const admin = await as('admin');
  const clean = await createEmployee(admin, 'delete twice');

  const r = await admin.req('POST', '/employees/bulk/delete', { body: { ids: [clean.id, clean.id] } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.data.deleted, [clean.fullName]);
  assert.deepEqual(r.body.data.skipped, [{ id: clean.id, fullName: null, reason: 'not found' }]);
  assert.equal(await prisma.employee.findUnique({ where: { id: clean.id } }), null);
});

/* ───────────────────────────── validation ───────────────────────────── */

test('POST /employees/bulk/* — empty ids, 101 ids, a missing body, a bad uuid and a bad status are 400s', async () => {
  const admin = await as('admin');

  const empty = await admin.req('POST', '/employees/bulk/status', { body: { ids: [], status: 'LEFT' } });
  assert.equal(empty.status, 400, JSON.stringify(empty.body));
  assert.equal(empty.body.error.code, 'VALIDATION_ERROR');

  const tooMany = await admin.req('POST', '/employees/bulk/status', { body: { ids: Array.from({ length: 101 }, () => crypto.randomUUID()), status: 'LEFT' } });
  assert.equal(tooMany.status, 400, JSON.stringify(tooMany.body));
  assert.equal(tooMany.body.error.code, 'VALIDATION_ERROR');

  const hundred = await admin.req('POST', '/employees/bulk/status', { body: { ids: Array.from({ length: 100 }, () => crypto.randomUUID()), status: 'LEFT' } });
  assert.equal(hundred.status, 200, `100 ids is the cap and is accepted: ${JSON.stringify(hundred.body)}`);
  assert.equal(hundred.body.data.skipped.length, 100, 'a hundred unknown ids are a hundred skipped rows');

  const noIds = await admin.req('POST', '/employees/bulk/status', { body: { status: 'LEFT' } });
  assert.equal(noIds.status, 400, JSON.stringify(noIds.body));

  const notUuid = await admin.req('POST', '/employees/bulk/status', { body: { ids: ['not-a-uuid'], status: 'LEFT' } });
  assert.equal(notUuid.status, 400, JSON.stringify(notUuid.body));

  const badStatus = await admin.req('POST', '/employees/bulk/status', { body: { ids: [crypto.randomUUID()], status: 'FIRED' } });
  assert.equal(badStatus.status, 400, JSON.stringify(badStatus.body));

  const extraKey = await admin.req('POST', '/employees/bulk/delete', { body: { ids: [crypto.randomUUID()], force: true } });
  assert.equal(extraKey.status, 400, JSON.stringify(extraKey.body));

  const delEmpty = await admin.req('POST', '/employees/bulk/delete', { body: { ids: [] } });
  assert.equal(delEmpty.status, 400, JSON.stringify(delEmpty.body));

  const delTooMany = await admin.req('POST', '/employees/bulk/delete', { body: { ids: Array.from({ length: 101 }, () => crypto.randomUUID()) } });
  assert.equal(delTooMany.status, 400, JSON.stringify(delTooMany.body));

  const delNoBody = await admin.req('POST', '/employees/bulk/delete');
  assert.equal(delNoBody.status, 400, JSON.stringify(delNoBody.body));
});

/* ───────────────────────────── roles ───────────────────────────── */

test('POST /employees/bulk/* — a MANAGER may call both; a TEAM_LEADER and a CALL_CENTER_MANAGER are refused (403)', async () => {
  const admin = await as('admin');
  const manager = await as('manager');
  const tl = await as('tl.tr1');
  const ccm = await as('mr.mahmoud');

  // MANAGER: status on one, delete on another (both succeed where an ADMIN would).
  const mgrStatus = await createEmployee(admin, 'role mgr status');
  const mgrDelete = await createEmployee(admin, 'role mgr delete');

  const s = await manager.req('POST', '/employees/bulk/status', { body: { ids: [mgrStatus.id], status: 'LEFT' } });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  assert.deepEqual(s.body.data.updated, [mgrStatus.fullName]);

  const d = await manager.req('POST', '/employees/bulk/delete', { body: { ids: [mgrDelete.id] } });
  assert.equal(d.status, 200, JSON.stringify(d.body));
  assert.deepEqual(d.body.data.deleted, [mgrDelete.fullName]);

  // TEAM_LEADER / CALL_CENTER_MANAGER: 403 on both endpoints, and the targeted row is untouched.
  const target = await createEmployee(admin, 'role target');
  for (const client of [tl, ccm]) {
    const refusedStatus = await client.req('POST', '/employees/bulk/status', { body: { ids: [target.id], status: 'LEFT' } });
    assert.equal(refusedStatus.status, 403, JSON.stringify(refusedStatus.body));
    assert.equal(refusedStatus.body.error.code, 'FORBIDDEN');
    const refusedDelete = await client.req('POST', '/employees/bulk/delete', { body: { ids: [target.id] } });
    assert.equal(refusedDelete.status, 403, JSON.stringify(refusedDelete.body));
    assert.equal(refusedDelete.body.error.code, 'FORBIDDEN');
  }
  assert.equal((await prisma.employee.findUnique({ where: { id: target.id } })).status, 'ACTIVE', 'the refused rows were not touched');

  // Anonymous: 401 on both.
  const anon = new Client();
  assert.equal((await anon.req('POST', '/employees/bulk/status', { body: { ids: [crypto.randomUUID()], status: 'LEFT' } })).status, 401);
  assert.equal((await anon.req('POST', '/employees/bulk/delete', { body: { ids: [crypto.randomUUID()] } })).status, 401);
});
