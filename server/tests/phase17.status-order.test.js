'use strict';
/**
 * Phase 17 — card BE-17C: return first, then Left (a follow-up card to BE-17B, per the owner).
 *
 * An employee must not become LEFT while they still hold an ACTIVE handover. Both write paths enforce it:
 *   - POST /employees/bulk/status { status: 'LEFT' }: the holder is a `skipped` row, reason
 *     "still holds active handovers — return them first";
 *   - PATCH /employees/:id { status: 'LEFT' }: 409 CONFLICT, key `employeeHasActiveHandovers`, details.assignmentCodes.
 * Everything else stays as it was: ACTIVE/ON_LEAVE are unrestricted, an already-LEFT employee is `unchanged`, a
 * normal PATCH still goes through, and DELETE keeps its own refusals.
 *
 * Talks to a RUNNING server over HTTP only (BASE_URL) and uses Prisma directly (DATABASE_URL) to prove that the
 * status change leaves the handover rows alone. Both must point at the same throw-away, freshly seeded database —
 * never at the dev server behind :4000 or handovers_dev:
 *
 *   createdb p17_order
 *   DATABASE_URL='postgresql://postgres@localhost:5432/p17_order?schema=public' npx prisma migrate deploy && npm run seed
 *   DATABASE_URL='…same…' NODE_ENV=test PORT=3197 LOGIN_RATE_LIMIT=1000 node src/server.js &
 *   DATABASE_URL='…same…' BASE_URL=http://localhost:3197 node --test tests/phase17.status-order.test.js
 *
 * Fixtures are created through the API and removed in the final hook (assignments before employees, RESTRICT FKs),
 * so the file can be run twice against the same scratch database.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const BASE = process.env.BASE_URL || '';
if (!BASE) throw new Error('phase17.status-order.test.js needs BASE_URL (your own server, e.g. http://localhost:3197)');
if (new URL(BASE).port === '4000') throw new Error('refusing to run against :4000 (the shared dev server) — start your own server on another port');

const DB_URL = process.env.DATABASE_URL || '';
if (!DB_URL) throw new Error('phase17.status-order.test.js needs DATABASE_URL (your own scratch database)');
if (/handovers_dev/.test(DB_URL)) throw new Error('refusing to touch handovers_dev — use a scratch database');

const prisma = require('../src/db');

/* ───────────────────────────── tiny API client (same shape as phase17.employees.test.js) ───────────────────────────── */

const PW = { admin: 'Admin#12345' };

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

const PREFIX = 'P17 Order'; // every employee and asset this suite creates starts with this
const RUN = crypto.randomBytes(3).toString('hex'); // keeps names unique across re-runs even after a crashed cleanup

/** The exact sentences the two routes answer with — pinned here, not read back from the server. */
const HOLDER_REASON = 'still holds active handovers — return them first';
const REFUSAL_MESSAGE = 'Return their handovers before marking them as left';
const REFUSAL_KEY = 'employeeHasActiveHandovers';

const fx = { createdEmployees: [], createdAssets: [] };

/** Create an employee through the API (ADMIN) in the seeded Banko department; returns the created row. */
async function createEmployee(c, label) {
  const fullName = `${PREFIX} ${label} ${RUN}`;
  const r = await c.req('POST', '/employees', { body: { fullName, departmentTeamId: fx.departmentTeamId } });
  assert.equal(r.status, 201, `create employee ${fullName}: ${JSON.stringify(r.body)}`);
  fx.createdEmployees.push(r.body.data.id);
  return r.body.data;
}

/** Create one GENERAL asset and hand it to `employeeId` (an ACTIVE assignment). */
async function assignAssetTo(c, employeeId, label) {
  const assetRes = await c.req('POST', '/assets', { body: { categoryId: fx.categoryId, name: `${PREFIX} asset ${label} ${RUN}` } });
  assert.equal(assetRes.status, 201, `create asset ${label}: ${JSON.stringify(assetRes.body)}`);
  const asset = assetRes.body.data;
  fx.createdAssets.push(asset.id);

  const asg = await c.req('POST', '/assignments/generic', { body: { type: 'GENERAL', employeeId, assetId: asset.id } });
  assert.equal(asg.status, 201, `assign asset ${label}: ${JSON.stringify(asg.body)}`);
  return { asset, assignment: asg.body.data };
}

/** Return an ACTIVE assignment through the normal return flow. */
async function returnAssignment(c, assignmentId) {
  const back = await c.req('POST', `/assignments/${assignmentId}/return`, { body: {} });
  assert.equal(back.status, 200, `return ${assignmentId}: ${JSON.stringify(back.body)}`);
  return back;
}

const AUDIT_ACTIONS = ['employee.bulkStatus', 'employee.bulkStatus.summary', 'assignment.create', 'assignment.return'];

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

  if (empIds.length) await prisma.auditLog.deleteMany({ where: { targetId: { in: empIds } } });
  await prisma.employee.deleteMany({ where: { id: { in: empIds } } });
  await prisma.auditLog.deleteMany({ where: { action: { in: AUDIT_ACTIONS } } });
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

/* ───────────────────────────── bulk: LEFT skips the holder ───────────────────────────── */

test('POST /employees/bulk/status — a mixed batch to LEFT updates the free employees, skips the holder and the already-Left one', async () => {
  const admin = await as('admin');
  const free = await createEmployee(admin, 'mixed free');
  const holder = await createEmployee(admin, 'mixed holder');
  const { assignment, asset } = await assignAssetTo(admin, holder.id, 'mixed holder');
  const alreadyLeft = await createEmployee(admin, 'mixed already left');
  const missing = crypto.randomUUID();

  const pre = await admin.req('PATCH', `/employees/${alreadyLeft.id}`, { body: { status: 'LEFT' } });
  assert.equal(pre.status, 200, JSON.stringify(pre.body));

  const r = await admin.req('POST', '/employees/bulk/status', { body: { ids: [free.id, holder.id, alreadyLeft.id, missing], status: 'LEFT' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));

  // Per-id rows, in the order the ids were sent: updated free employee, then the three skip reasons.
  assert.deepEqual(r.body.data, {
    updated: [free.fullName],
    skipped: [
      { id: holder.id, fullName: holder.fullName, reason: HOLDER_REASON },
      { id: alreadyLeft.id, fullName: alreadyLeft.fullName, reason: 'unchanged' },
      { id: missing, fullName: null, reason: 'not found' },
    ],
  });
  console.log('[evidence] mixed-batch body:', JSON.stringify(r.body));

  // The database agrees — and the holder's handover was not closed or freed by the attempt.
  const rows = await prisma.employee.findMany({ where: { id: { in: [free.id, holder.id, alreadyLeft.id] } }, select: { id: true, status: true } });
  const statusOf = new Map(rows.map((row) => [row.id, row.status]));
  assert.equal(statusOf.get(free.id), 'LEFT');
  assert.equal(statusOf.get(holder.id), 'ACTIVE', 'the holder stays ACTIVE — return first');
  assert.equal(statusOf.get(alreadyLeft.id), 'LEFT');
  assert.equal((await prisma.assignment.findUnique({ where: { id: assignment.id } })).status, 'ACTIVE', 'the handover is still ACTIVE');
  const assetRow = await prisma.asset.findUnique({ where: { id: asset.id } });
  assert.equal(assetRow.status, 'ASSIGNED');
  assert.equal(assetRow.currentHolderEmployeeId, holder.id);

  // The summary audit row reports the same decision.
  const summary = await prisma.auditLog.findFirst({ where: { action: 'employee.bulkStatus.summary' }, orderBy: { createdAt: 'desc' } });
  assert.deepEqual([...summary.meta.ids].sort(), [free.id, holder.id, alreadyLeft.id, missing].sort());
  assert.equal(summary.meta.status, 'LEFT');
  assert.equal(summary.meta.updated, 1);
  assert.deepEqual(summary.meta.skipped, [
    { id: holder.id, reason: HOLDER_REASON },
    { id: alreadyLeft.id, reason: 'unchanged' },
    { id: missing, reason: 'not found' },
  ]);
});

/* ───────────────────────────── PATCH: LEFT is a 409 that names the codes ───────────────────────────── */

test('PATCH /employees/:id — LEFT is refused with the assignment codes while a handover is ACTIVE, and allowed once it is returned', async () => {
  const admin = await as('admin');
  const holder = await createEmployee(admin, 'patch holder');
  const one = await assignAssetTo(admin, holder.id, 'patch holder 1');
  const two = await assignAssetTo(admin, holder.id, 'patch holder 2');
  const codes = [one.assignment.assignmentCode, two.assignment.assignmentCode].sort();

  // Unrelated PATCHes are untouched by the rule: an existing caller editing a phone number still succeeds.
  const phone = await admin.req('PATCH', `/employees/${holder.id}`, { body: { phoneContact: '+90 555 000 00 00' } });
  assert.equal(phone.status, 200, JSON.stringify(phone.body));
  assert.equal(phone.body.data.phoneContact, '+90 555 000 00 00');
  assert.equal(phone.body.data.status, 'ACTIVE');

  const refused = await admin.req('PATCH', `/employees/${holder.id}`, { body: { status: 'LEFT' } });
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.deepEqual(refused.body.error, {
    code: 'CONFLICT',
    message: REFUSAL_MESSAGE,
    key: REFUSAL_KEY,
    params: {},
    details: { assignmentCodes: codes },
  });
  console.log('[evidence] PATCH 409 body:', JSON.stringify(refused.body));

  // Nothing was written: the employee is still ACTIVE and both handovers are still ACTIVE.
  assert.equal((await prisma.employee.findUnique({ where: { id: holder.id } })).status, 'ACTIVE');
  assert.equal(await prisma.assignment.count({ where: { employeeId: holder.id, status: 'ACTIVE' } }), 2);

  // Return both — then the same PATCH goes through and the row becomes LEFT.
  await returnAssignment(admin, one.assignment.id);
  await returnAssignment(admin, two.assignment.id);

  const ok = await admin.req('PATCH', `/employees/${holder.id}`, { body: { status: 'LEFT' } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.data.status, 'LEFT');
  assert.equal((await prisma.employee.findUnique({ where: { id: holder.id } })).status, 'LEFT');
});

/* ───────────────────────────── ACTIVE / ON_LEAVE stay unrestricted ───────────────────────────── */

test('PATCH / POST bulk/status — ON_LEAVE and ACTIVE are allowed while holding; LEFT is still refused by both routes', async () => {
  const admin = await as('admin');
  const holder = await createEmployee(admin, 'leave holder');
  const { assignment } = await assignAssetTo(admin, holder.id, 'leave holder');

  // ON_LEAVE while holding: allowed, and the handover is untouched.
  const leave = await admin.req('PATCH', `/employees/${holder.id}`, { body: { status: 'ON_LEAVE' } });
  assert.equal(leave.status, 200, JSON.stringify(leave.body));
  assert.equal(leave.body.data.status, 'ON_LEAVE');
  assert.equal((await prisma.assignment.findUnique({ where: { id: assignment.id } })).status, 'ACTIVE');

  // Back to ACTIVE through the bulk route while holding: allowed too.
  const back = await admin.req('POST', '/employees/bulk/status', { body: { ids: [holder.id], status: 'ACTIVE' } });
  assert.equal(back.status, 200, JSON.stringify(back.body));
  assert.deepEqual(back.body.data, { updated: [holder.fullName], skipped: [] });

  // LEFT from either route is still refused while the handover is ACTIVE.
  const patchLeft = await admin.req('PATCH', `/employees/${holder.id}`, { body: { status: 'LEFT' } });
  assert.equal(patchLeft.status, 409, JSON.stringify(patchLeft.body));
  assert.deepEqual(patchLeft.body.error.details, { assignmentCodes: [assignment.assignmentCode] });

  const bulkLeft = await admin.req('POST', '/employees/bulk/status', { body: { ids: [holder.id], status: 'LEFT' } });
  assert.equal(bulkLeft.status, 200, JSON.stringify(bulkLeft.body));
  assert.deepEqual(bulkLeft.body.data, {
    updated: [],
    skipped: [{ id: holder.id, fullName: holder.fullName, reason: HOLDER_REASON }],
  });
  assert.equal((await prisma.employee.findUnique({ where: { id: holder.id } })).status, 'ACTIVE');

  // Once returned, the bulk route updates them.
  await returnAssignment(admin, assignment.id);
  const afterReturn = await admin.req('POST', '/employees/bulk/status', { body: { ids: [holder.id], status: 'LEFT' } });
  assert.equal(afterReturn.status, 200, JSON.stringify(afterReturn.body));
  assert.deepEqual(afterReturn.body.data, { updated: [holder.fullName], skipped: [] });
});

/* ───────────────────────────── a status change touches nothing else ───────────────────────────── */

test('a status change leaves the assignment row, its timeline and the asset exactly as they were', async () => {
  const admin = await as('admin');
  const emp = await createEmployee(admin, 'untouched');
  const { assignment, asset } = await assignAssetTo(admin, emp.id, 'untouched');
  await returnAssignment(admin, assignment.id); // handover history: a RETURNED assignment + timeline rows

  const asgSelect = { status: true, returnedAt: true, assignedAt: true, employeeId: true, assetId: true, workIdentityId: true };
  const beforeAsg = await prisma.assignment.findUnique({ where: { id: assignment.id }, select: asgSelect });
  const beforeTimeline = await prisma.assignmentTimelineEntry.findMany({
    where: { assignmentId: assignment.id },
    select: { id: true, eventType: true },
    orderBy: { createdAt: 'asc' },
  });
  const beforeAsset = await prisma.asset.findUnique({ where: { id: asset.id }, select: { status: true, currentHolderEmployeeId: true, condition: true } });
  assert.ok(beforeTimeline.length > 0, 'the return wrote timeline rows');
  assert.equal(beforeAsg.status, 'RETURNED');

  // Nothing is ACTIVE any more, so LEFT is allowed.
  const r = await admin.req('PATCH', `/employees/${emp.id}`, { body: { status: 'LEFT' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));

  const afterAsg = await prisma.assignment.findUnique({ where: { id: assignment.id }, select: asgSelect });
  const afterTimeline = await prisma.assignmentTimelineEntry.findMany({
    where: { assignmentId: assignment.id },
    select: { id: true, eventType: true },
    orderBy: { createdAt: 'asc' },
  });
  const afterAsset = await prisma.asset.findUnique({ where: { id: asset.id }, select: { status: true, currentHolderEmployeeId: true, condition: true } });

  assert.deepEqual(afterAsg, beforeAsg, 'the assignment row is untouched');
  assert.deepEqual(afterTimeline, beforeTimeline, 'the timeline is untouched');
  assert.deepEqual(afterAsset, beforeAsset, 'the asset is untouched');
});

/* ───────────────────────────── delete keeps its own rules ───────────────────────────── */

test('DELETE /employees/:id — unchanged: a holder is still refused, a history-only employee is still soft-deleted', async () => {
  const admin = await as('admin');

  const holder = await createEmployee(admin, 'delete holder');
  await assignAssetTo(admin, holder.id, 'delete holder');
  const refused = await admin.req('DELETE', `/employees/${holder.id}`);
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.error.code, 'CONFLICT');
  // Same sentence the route sent before this card: the asset guard is checked before the assignment guard.
  assert.equal(refused.body.error.message, 'Employee currently holds active assets');
  assert.ok(await prisma.employee.findUnique({ where: { id: holder.id } }), 'the holder still exists');

  const history = await createEmployee(admin, 'delete history');
  const { assignment } = await assignAssetTo(admin, history.id, 'delete history');
  await returnAssignment(admin, assignment.id);
  const soft = await admin.req('DELETE', `/employees/${history.id}`);
  assert.equal(soft.status, 200, JSON.stringify(soft.body));
  assert.deepEqual(soft.body.data, { id: history.id, softDeleted: true });
  assert.equal((await prisma.employee.findUnique({ where: { id: history.id } })).status, 'LEFT');
});
