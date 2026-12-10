'use strict';
/**
 * Phase 15 — card BE-A (docs/PHASE_15_OPERATIONS.md §2 bulk edit + §3 safe purge).
 *
 * Talks to a RUNNING server over HTTP only (BASE_URL) and builds its own rows through Prisma, so the file can be
 * run twice. Point it at your own server + scratch database, never at the dev server behind :4000 or handovers_dev:
 *
 *   createdb p15_bulk
 *   DATABASE_URL='postgresql://postgres@localhost:5432/p15_bulk?schema=public' npx prisma migrate deploy && npm run seed
 *   DATABASE_URL='…same…' LOGIN_RATE_LIMIT=1000 PORT=3119 node src/server.js &
 *   DATABASE_URL='…same…' BASE_URL=http://localhost:3119 node --test tests/phase15.bulk.test.js
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const BASE = process.env.BASE_URL || '';
if (!BASE) throw new Error('phase15.bulk.test.js needs BASE_URL (your own server, e.g. http://localhost:3119)');
if (new URL(BASE).port === '4000') throw new Error('refusing to run against :4000 (the shared dev server) — start your own server on another port');

const DB_URL = process.env.DATABASE_URL || '';
if (!DB_URL) throw new Error('phase15.bulk.test.js needs DATABASE_URL (your own scratch database)');
if (/handovers_dev/.test(DB_URL)) throw new Error('refusing to purge rows on handovers_dev — use a scratch database');

const prisma = require('../src/db');

/* ───────────────────────────── tiny API client ───────────────────────────── */

const PW = { admin: 'Admin#12345', manager: 'Manager#12345', 'tl.tr1': 'Leader#12345' };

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

const PREFIX = 'P15 Bulk'; // every asset this suite creates starts with this
const ASSIGNMENT_PREFIX = 'P15-';
const DAY_MS = 24 * 3600 * 1000;
const daysAgo = (n) => new Date(Date.now() - n * DAY_MS);

const CUTOFF = daysAgo(3); // the purge filter's olderThan: older than three days
const OLD = daysAgo(40);
const NEW = daysAgo(1);

let adminUser;
let employee;
let roomTr1;
let roomTr2;
let phonesCat;
let laptopsCat;
const fx = {}; // fixture asset + assignment ids

async function createAsset(name, extra = {}) {
  const a = await as('admin');
  const r = await a.req('POST', '/assets', { body: { categoryId: phonesCat.id, name: `${PREFIX} ${name}`, ...extra } });
  assert.equal(r.status, 201, `create asset ${name}: ${JSON.stringify(r.body)}`);
  return r.body.data;
}

/** An assignment row with exact timestamps (the API's handover flow cannot be back-dated). */
function makeAssignment({ code, status, createdAt, assignedAt, returnedAt, assetId, itemActive = false, withReturnRecord = false, withTimeline = false }) {
  return prisma.assignment.create({
    data: {
      assignmentCode: code,
      type: 'GENERAL',
      employeeId: employee.id,
      assetId,
      status,
      assignedAt,
      returnedAt: returnedAt ?? null,
      createdAt,
      createdById: adminUser.id,
      items: {
        create: [{ assetId, role: 'PRIMARY', conditionAtHandover: 'GOOD', isActive: itemActive, returnCondition: returnedAt ? 'GOOD' : null }],
      },
      ...(withReturnRecord
        ? { returnRecords: { create: [{ returnedAt, returnedById: adminUser.id, returnCondition: 'GOOD', returnNotes: 'P15 fixture' }] } }
        : {}),
      ...(withTimeline
        ? {
            timelineEntries: {
              create: [{ assetId, employeeId: employee.id, eventType: 'ASSIGNED', snapshot: { assignmentCode: code }, createdById: adminUser.id }],
            },
          }
        : {}),
    },
  });
}

/** Delete the fixture assignments first (their RESTRICT history rows included), then the fixture assets. */
async function cleanup() {
  const rows = await prisma.assignment.findMany({ where: { assignmentCode: { startsWith: ASSIGNMENT_PREFIX } }, select: { id: true } });
  const ids = rows.map((r) => r.id);
  if (ids.length) {
    await prisma.assignmentTimelineEntry.deleteMany({ where: { assignmentId: { in: ids } } });
    await prisma.returnRecord.deleteMany({ where: { assignmentId: { in: ids } } });
    await prisma.assignment.deleteMany({ where: { id: { in: ids } } });
  }
  await prisma.asset.deleteMany({ where: { name: { startsWith: PREFIX } } });
  await prisma.auditLog.deleteMany({ where: { action: { in: ['asset.bulk_update', 'asset.condition.update', 'admin.purge'] } } });
}

before(async () => {
  await cleanup();
  adminUser = await prisma.user.findUnique({ where: { username: 'admin' } });
  employee = await prisma.employee.findFirst({ where: { fullName: 'Sofia Petrova' } });
  roomTr1 = await prisma.room.findUnique({ where: { code: 'TR1' } });
  roomTr2 = await prisma.room.findUnique({ where: { code: 'TR2' } });
  phonesCat = await prisma.assetCategory.findFirst({ where: { name: 'Phones', parentId: null } });
  laptopsCat = await prisma.assetCategory.findFirst({ where: { name: 'Laptops', parentId: null } });
  assert.ok(adminUser && employee && roomTr1 && roomTr2 && phonesCat && laptopsCat, 'the seed is loaded (admin, Sofia Petrova, TR1/TR2, Phones/Laptops)');

  // The purge fixture: a returned assignment OLDER than the cutoff (deletable), a returned one NEWER (kept by the
  // date filter), and an ACTIVE one older than the cutoff (must be blocked, never deleted).
  fx.oldReturned = await createAsset('fixture old returned');
  fx.newReturned = await createAsset('fixture new returned');
  fx.held = await createAsset('fixture held');
  fx.free = await createAsset('fixture never assigned');

  fx.aOld = await makeAssignment({
    code: 'P15-RET-OLD',
    status: 'RETURNED',
    createdAt: OLD,
    assignedAt: daysAgo(50),
    returnedAt: OLD,
    assetId: fx.oldReturned.id,
    withReturnRecord: true,
    withTimeline: true,
  });
  fx.aNew = await makeAssignment({
    code: 'P15-RET-NEW',
    status: 'RETURNED',
    createdAt: NEW,
    assignedAt: daysAgo(2),
    returnedAt: NEW,
    assetId: fx.newReturned.id,
    withReturnRecord: true,
  });
  fx.aActive = await makeAssignment({
    code: 'P15-ACTIVE',
    status: 'ACTIVE',
    createdAt: OLD,
    assignedAt: daysAgo(45),
    assetId: fx.held.id,
    itemActive: true,
    withTimeline: true,
  });

  // Make the three date-dependent fixture assets look old, and the held one look like an assignment holds it.
  await prisma.asset.updateMany({ where: { id: { in: [fx.oldReturned.id, fx.held.id, fx.free.id] } }, data: { createdAt: OLD } });
  await prisma.asset.update({
    where: { id: fx.held.id },
    data: { status: 'ASSIGNED', currentHolderEmployeeId: employee.id, roomId: roomTr1.id },
  });
});

after(async () => {
  await cleanup();
  await prisma.$disconnect();
});

/* ───────────────────────────── 1. bulk edit ───────────────────────────── */

test('PATCH /assets/bulk — room + condition on 3 assets: all three change, one audit row carries the ids', async () => {
  const a = await as('admin');
  const made = [];
  for (const i of [1, 2, 3]) made.push(await createAsset(`bulk room ${i}`));
  const ids = made.map((x) => x.id);

  const r = await a.req('PATCH', '/assets/bulk', { body: { ids, patch: { roomId: roomTr2.id, condition: 'POOR' } } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.data.updated, 3, JSON.stringify(r.body.data));
  assert.deepEqual(r.body.data.skipped, []);
  assert.equal(r.body.data.unchanged, 0);

  const rows = await prisma.asset.findMany({ where: { id: { in: ids } } });
  assert.equal(rows.length, 3);
  for (const row of rows) {
    assert.equal(row.roomId, roomTr2.id, `room of ${row.code}`);
    assert.equal(row.condition, 'POOR', `condition of ${row.code}`);
  }

  // One audit row for the batch, carrying exactly the ids that changed.
  const log = await prisma.auditLog.findFirst({ where: { action: 'asset.bulk_update' }, orderBy: { createdAt: 'desc' } });
  assert.ok(log, 'the batch audit row exists');
  assert.equal(log.meta.count, 3);
  assert.deepEqual([...log.meta.ids].sort(), [...ids].sort());
  assert.deepEqual([...log.meta.fields].sort(), ['condition', 'roomId']);

  // Every condition change keeps the "usual" per-asset record, so the detail page reports source 'manual'.
  const condEdits = await prisma.auditLog.count({ where: { action: 'asset.condition.update', targetId: { in: ids } } });
  assert.equal(condEdits, 3);
  const detail = await a.req('GET', `/assets/${ids[0]}`);
  assert.equal(detail.status, 200, JSON.stringify(detail.body));
  assert.equal(detail.body.data.lastConditionCheck.condition, 'POOR');
  assert.equal(detail.body.data.lastConditionCheck.source, 'manual');
});

test('PATCH /assets/bulk — roomId:null clears the room, and the change is a UPDATED timeline entry on the asset', async () => {
  const a = await as('admin');
  const before = await prisma.asset.findUnique({ where: { id: fx.held.id } });
  assert.equal(before.roomId, roomTr1.id, 'the fixture holds a room');

  const r = await a.req('PATCH', '/assets/bulk', { body: { ids: [fx.held.id], patch: { roomId: null } } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.data.updated, 1, JSON.stringify(r.body.data));
  assert.equal((await prisma.asset.findUnique({ where: { id: fx.held.id } })).roomId, null, 'the room was cleared');

  const entry = await prisma.assignmentTimelineEntry.findFirst({
    where: { assetId: fx.held.id, eventType: 'UPDATED' },
    orderBy: { createdAt: 'desc' },
  });
  assert.ok(entry, 'an UPDATED timeline entry exists for the changed asset');
  assert.equal(entry.snapshot.reason, 'bulk-edit');
  assert.deepEqual(entry.snapshot.changes.roomId, { from: roomTr1.id, to: null });

  // Saving the same patch again changes nothing: unchanged, no second entry.
  const again = await a.req('PATCH', '/assets/bulk', { body: { ids: [fx.held.id], patch: { roomId: null } } });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(again.body.data.updated, 0);
  assert.equal(again.body.data.unchanged, 1);
  assert.equal(again.body.data.skipped.length, 0);
});

test('PATCH /assets/bulk — status ASSIGNED is refused with a sentence and nothing is written', async () => {
  const a = await as('admin');
  const made = await createAsset('bulk assign refused');
  const r = await a.req('PATCH', '/assets/bulk', { body: { ids: [made.id], patch: { status: 'ASSIGNED' } } });
  assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.equal(r.body.error.code, 'BAD_REQUEST');
  assert.match(r.body.error.message, /ASSIGNED/);
  assert.equal((await prisma.asset.findUnique({ where: { id: made.id } })).status, 'AVAILABLE', 'the status did not change');

  // An active asset keeps the PATCH /:id guardrail: it is reported in skipped, the rest of the batch still runs.
  const plain = await createAsset('bulk with active sibling');
  const r2 = await a.req('PATCH', '/assets/bulk', { body: { ids: [fx.held.id, plain.id], patch: { status: 'IN_REPAIR' } } });
  assert.equal(r2.status, 200, JSON.stringify(r2.body));
  assert.equal(r2.body.data.updated, 1, JSON.stringify(r2.body.data));
  assert.equal((await prisma.asset.findUnique({ where: { id: plain.id } })).status, 'IN_REPAIR');
  assert.equal(r2.body.data.skipped.length, 1);
  assert.equal(r2.body.data.skipped[0].id, fx.held.id);
  assert.match(r2.body.data.skipped[0].reason, /active assignment P15-ACTIVE/);
});

test('PATCH /assets/bulk — a category change skips the asset whose custom value the new category does not define', async () => {
  const a = await as('admin');
  const plain1 = await createAsset('bulk category 1');
  const plain2 = await createAsset('bulk category 2');
  const withCustom = await createAsset('bulk category custom', { customFields: { warranty: '1 year' } });

  const r = await a.req('PATCH', '/assets/bulk', {
    body: { ids: [plain1.id, plain2.id, withCustom.id], patch: { categoryId: laptopsCat.id } },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.data.updated, 2, JSON.stringify(r.body.data));
  assert.equal(r.body.data.skipped.length, 1);
  assert.equal(r.body.data.skipped[0].id, withCustom.id);
  assert.equal(r.body.data.skipped[0].code, withCustom.code, 'the skipped asset is named by its code');
  assert.match(r.body.data.skipped[0].reason, /does not define custom field\(s\): warranty/);

  assert.equal((await prisma.asset.findUnique({ where: { id: plain1.id } })).categoryId, laptopsCat.id);
  assert.equal((await prisma.asset.findUnique({ where: { id: plain2.id } })).categoryId, laptopsCat.id);
  assert.equal((await prisma.asset.findUnique({ where: { id: withCustom.id } })).categoryId, phonesCat.id, 'the refused asset did not move');
});

test('PATCH /assets/bulk — an unknown id is skipped, an empty patch is a 400', async () => {
  const a = await as('admin');
  const missing = crypto.randomUUID();
  const r = await a.req('PATCH', '/assets/bulk', { body: { ids: [missing], patch: { notes: 'orphan' } } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.data.updated, 0);
  assert.deepEqual(r.body.data.skipped.map((s) => [s.id, s.reason]), [[missing, 'Asset not found']]);

  const empty = await a.req('PATCH', '/assets/bulk', { body: { ids: [missing], patch: {} } });
  assert.equal(empty.status, 400, JSON.stringify(empty.body));
  assert.equal(empty.body.error.code, 'BAD_REQUEST');
});

/* ───────────────────────────── 2. purge — assets ───────────────────────────── */

test('POST /admin/purge/preview (assets) — one deletable asset, the held and the returned ones blocked with reasons', async () => {
  const a = await as('admin');
  const r = await a.req('POST', '/admin/purge/preview', {
    body: { entity: 'assets', filter: { olderThan: CUTOFF.toISOString() } },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const { data } = r.body;
  assert.equal(data.entity, 'assets');
  assert.equal(data.willDelete, 1, JSON.stringify(data));
  assert.equal(data.blockedTotal, 2, JSON.stringify(data.blocked));
  assert.deepEqual(data.sample, [`${fx.free.code} — ${fx.free.name}`]);

  const byId = new Map(data.blocked.map((b) => [b.id, b]));
  assert.match(byId.get(fx.held.id).reason, /active assignment P15-ACTIVE/);
  assert.match(byId.get(fx.oldReturned.id).reason, /return record of kept assignment P15-RET-OLD/);
});

test('POST /admin/purge/apply (assets) — deletes exactly the previewed count, keeps the blocked rows, audits the filter', async () => {
  const a = await as('admin');
  const filter = { olderThan: CUTOFF.toISOString() };
  const preview = await a.req('POST', '/admin/purge/preview', { body: { entity: 'assets', filter } });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));

  const r = await a.req('POST', '/admin/purge/apply', { body: { entity: 'assets', filter, confirm: 'DELETE' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.data.deleted, preview.body.data.willDelete, 'apply deleted exactly what the preview counted');
  assert.equal(r.body.data.blocked, preview.body.data.blockedTotal);

  assert.equal(await prisma.asset.findUnique({ where: { id: fx.free.id } }), null, 'the never-assigned asset is gone');
  assert.ok(await prisma.asset.findUnique({ where: { id: fx.held.id } }), 'the held asset stayed');
  assert.ok(await prisma.asset.findUnique({ where: { id: fx.oldReturned.id } }), 'the asset of a kept return record stayed');

  const log = await prisma.auditLog.findFirst({ where: { action: 'admin.purge', targetType: 'Asset' }, orderBy: { createdAt: 'desc' } });
  assert.ok(log, 'the purge audit row exists');
  assert.equal(log.meta.entity, 'assets');
  assert.equal(log.meta.deleted, 1);
  assert.deepEqual(log.meta.filter, filter);
});

/* ───────────────────────────── 3. purge — assignments ───────────────────────────── */

test('POST /admin/purge/preview (assignments) — the old returned one is deletable, the ACTIVE one is blocked', async () => {
  const a = await as('admin');
  const r = await a.req('POST', '/admin/purge/preview', {
    body: { entity: 'assignments', filter: { olderThan: CUTOFF.toISOString() } },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const { data } = r.body;
  assert.equal(data.willDelete, 1, JSON.stringify(data));
  assert.equal(data.blockedTotal, 1, JSON.stringify(data.blocked));
  assert.deepEqual(data.sample, ['P15-RET-OLD'], 'the newer returned assignment is outside the date filter');
  assert.equal(data.blocked[0].id, fx.aActive.id);
  assert.equal(data.blocked[0].label, 'P15-ACTIVE');
  assert.match(data.blocked[0].reason, /ACTIVE/);
});

test('POST /admin/purge/apply (assignments) — deletes the returned one with its history, blocks the ACTIVE one', async () => {
  const a = await as('admin');
  const filter = { olderThan: CUTOFF.toISOString() };
  const preview = await a.req('POST', '/admin/purge/preview', { body: { entity: 'assignments', filter } });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));

  const r = await a.req('POST', '/admin/purge/apply', { body: { entity: 'assignments', filter, confirm: 'DELETE' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.data.deleted, preview.body.data.willDelete);
  assert.equal(r.body.data.blocked, preview.body.data.blockedTotal);

  assert.equal(await prisma.assignment.findUnique({ where: { id: fx.aOld.id } }), null, 'the old returned assignment is gone');
  assert.ok(await prisma.assignment.findUnique({ where: { id: fx.aNew.id } }), 'the newer returned assignment stayed (date filter)');
  assert.ok(await prisma.assignment.findUnique({ where: { id: fx.aActive.id } }), 'the ACTIVE assignment stayed');
  assert.equal((await prisma.assignment.findUnique({ where: { id: fx.aActive.id } })).status, 'ACTIVE');

  // The RESTRICT history rows went with it.
  assert.equal(await prisma.assignmentTimelineEntry.count({ where: { assignmentId: fx.aOld.id } }), 0);
  assert.equal(await prisma.returnRecord.count({ where: { assignmentId: fx.aOld.id } }), 0);
  assert.equal(await prisma.assignmentItem.count({ where: { assignmentId: fx.aOld.id } }), 0);

  const log = await prisma.auditLog.findFirst({ where: { action: 'admin.purge', targetType: 'Assignment' }, orderBy: { createdAt: 'desc' } });
  assert.ok(log, 'the purge audit row exists');
  assert.equal(log.meta.entity, 'assignments');
  assert.equal(log.meta.deleted, 1);
  assert.equal(log.meta.blocked, 1);
  assert.deepEqual(log.meta.filter, filter);
});

/* ───────────────────────────── 4. guardrails ───────────────────────────── */

test('POST /admin/purge/apply — a confirm other than DELETE is a 400 and deletes nothing', async () => {
  const a = await as('admin');
  const assignmentsBefore = await prisma.assignment.count();
  const assetsBefore = await prisma.asset.count();
  for (const confirm of ['delete', 'Delete', 'DELETE ', '', 'DELETE!']) {
    const r = await a.req('POST', '/admin/purge/apply', { body: { entity: 'assignments', filter: {}, confirm } });
    assert.equal(r.status, 400, `confirm=${JSON.stringify(confirm)}: ${JSON.stringify(r.body)}`);
    assert.equal(r.body.error.code, 'VALIDATION_ERROR');
  }
  // No confirm at all is refused the same way.
  const missing = await a.req('POST', '/admin/purge/apply', { body: { entity: 'assets', filter: {} } });
  assert.equal(missing.status, 400, JSON.stringify(missing.body));

  assert.equal(await prisma.assignment.count(), assignmentsBefore, 'no assignment was deleted');
  assert.equal(await prisma.asset.count(), assetsBefore, 'no asset was deleted');
});

test('POST /admin/purge/apply — a filter with no matches deletes nothing (and still answers 0)', async () => {
  const a = await as('admin');
  const filter = { olderThan: '2000-01-01T00:00:00.000Z' };
  const preview = await a.req('POST', '/admin/purge/preview', { body: { entity: 'assignments', filter } });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal(preview.body.data.willDelete, 0);
  assert.equal(preview.body.data.blockedTotal, 0);
  assert.deepEqual(preview.body.data.sample, []);

  const assignmentsBefore = await prisma.assignment.count();
  const assetsBefore = await prisma.asset.count();
  const r = await a.req('POST', '/admin/purge/apply', { body: { entity: 'assignments', filter, confirm: 'DELETE' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.data.deleted, 0);
  assert.equal(await prisma.assignment.count(), assignmentsBefore);

  const r2 = await a.req('POST', '/admin/purge/apply', { body: { entity: 'assets', filter, confirm: 'DELETE' } });
  assert.equal(r2.status, 200, JSON.stringify(r2.body));
  assert.equal(r2.body.data.deleted, 0);
  assert.equal(await prisma.asset.count(), assetsBefore);
});

test('purge status filters — ACTIVE is refused for assignments, ASSIGNED for assets (400, never a silent no-op)', async () => {
  const a = await as('admin');
  const activeAssignments = await a.req('POST', '/admin/purge/preview', {
    body: { entity: 'assignments', filter: { status: ['ACTIVE'] } },
  });
  assert.equal(activeAssignments.status, 400, JSON.stringify(activeAssignments.body));
  assert.match(JSON.stringify(activeAssignments.body), /RETURNED, CLOSED/);

  const activeAssets = await a.req('POST', '/admin/purge/preview', {
    body: { entity: 'assets', filter: { status: ['ASSIGNED'] } },
  });
  assert.equal(activeAssets.status, 400, JSON.stringify(activeAssets.body));
  assert.match(JSON.stringify(activeAssets.body), /AVAILABLE and DISPOSED/);

  // An unknown entity and a filter key the entity does not have are 400s too.
  assert.equal((await a.req('POST', '/admin/purge/preview', { body: { entity: 'employees' } })).status, 400);
  const wrongFilter = await a.req('POST', '/admin/purge/preview', { body: { entity: 'assignments', filter: { categoryId: crypto.randomUUID() } } });
  assert.equal(wrongFilter.status, 400, JSON.stringify(wrongFilter.body));
});

test('bulk edit and purge are ADMIN only — a team leader and a manager are refused', async () => {
  const tl = await as('tl.tr1');
  const mgr = await as('manager');

  const bulk = await tl.req('PATCH', '/assets/bulk', { body: { ids: [fx.held.id], patch: { notes: 'nope' } } });
  assert.equal(bulk.status, 403, JSON.stringify(bulk.body));
  assert.equal(bulk.body.error.code, 'FORBIDDEN');

  const tlPreview = await tl.req('POST', '/admin/purge/preview', { body: { entity: 'assets', filter: {} } });
  assert.equal(tlPreview.status, 403, JSON.stringify(tlPreview.body));
  const tlApply = await tl.req('POST', '/admin/purge/apply', { body: { entity: 'assets', filter: {}, confirm: 'DELETE' } });
  assert.equal(tlApply.status, 403, JSON.stringify(tlApply.body));

  // MANAGER reads inventory but must not purge it.
  const mgrPreview = await mgr.req('POST', '/admin/purge/preview', { body: { entity: 'assignments', filter: {} } });
  assert.equal(mgrPreview.status, 403, JSON.stringify(mgrPreview.body));
  assert.equal(mgrPreview.body.error.code, 'FORBIDDEN');
});
