'use strict';
/**
 * Phase 16 — card BE-16B (docs/PHASE_16_CLEANUP.md §3 purge keep-list).
 *
 * Talks to a RUNNING server over HTTP only (BASE_URL) and builds its own rows through Prisma, so the file can be
 * run twice. Point it at your own server + scratch database, never at the dev server behind :4000 or
 * handovers_dev:
 *
 *   createdb p16_purge
 *   DATABASE_URL='postgresql://postgres@localhost:5432/p16_purge?schema=public' npx prisma migrate deploy && npm run seed
 *   DATABASE_URL='…same…' LOGIN_RATE_LIMIT=1000 PORT=3015 node src/server.js &
 *   DATABASE_URL='…same…' BASE_URL=http://localhost:3015 node --test tests/phase16.purge.test.js
 *
 * Every test calls reset() first, so the fixtures of one test can never leak into the next: the preview counts are
 * asserted exactly, and a leftover row would make them lie.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const BASE = process.env.BASE_URL || '';
if (!BASE) throw new Error('phase16.purge.test.js needs BASE_URL (your own server, e.g. http://localhost:3015)');
if (new URL(BASE).port === '4000') throw new Error('refusing to run against :4000 (the shared dev server) — start your own server on another port');

const DB_URL = process.env.DATABASE_URL || '';
if (!DB_URL) throw new Error('phase16.purge.test.js needs DATABASE_URL (your own scratch database)');
if (/handovers_dev/.test(DB_URL)) throw new Error('refusing to purge rows on handovers_dev — use a scratch database');

const prisma = require('../src/db');

/* ───────────────────────────── tiny API client (same shape as the other phase tests) ───────────────────────────── */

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

const ASSIGNMENT_PREFIX = 'P16-';
const ASSET_PREFIX = 'P16 ';
const DAY_MS = 24 * 3600 * 1000;
const dayAgo = (n) => new Date(Date.now() - n * DAY_MS);

const CUTOFF = dayAgo(3); // the usual purge filter: older than three days

let adminUser;
const fx = {};

/** Delete every fixture row this suite can have made (and the purge audit rows), so each test starts clean. */
async function reset() {
  const rows = await prisma.assignment.findMany({
    where: { assignmentCode: { startsWith: ASSIGNMENT_PREFIX } },
    select: { id: true },
  });
  const ids = rows.map((r) => r.id);
  if (ids.length) {
    await prisma.assignmentTimelineEntry.deleteMany({ where: { assignmentId: { in: ids } } });
    await prisma.returnRecord.deleteMany({ where: { assignmentId: { in: ids } } });
    await prisma.assignment.deleteMany({ where: { id: { in: ids } } });
  }
  await prisma.asset.deleteMany({ where: { name: { startsWith: ASSET_PREFIX } } });
  await prisma.employee.deleteMany({ where: { fullName: { startsWith: 'P16 ' } } });
  await prisma.auditLog.deleteMany({ where: { action: 'admin.purge' } });
}

/** An employee in a department no other fixture uses, so a department rule can be proven on its own. */
function makeHrEmployee() {
  return prisma.employee.create({ data: { fullName: 'P16 HR Person', departmentTeamId: fx.hrDept.id } });
}

/**
 * A returned/active assignment with exact timestamps (the API's handover flow cannot be back-dated).
 * `age` is the lifecycle date the purge filter reads: returnedAt for a returned row, else assignedAt.
 */
async function makeAssignment({ code, employee, status = 'RETURNED', age = 40, assignedDaysAgo = null, workIdentityId = null, itemActive = false }) {
  const a = await as('admin');
  const created = await a.req('POST', '/assets', { body: { categoryId: fx.phonesCat.id, name: `${ASSET_PREFIX}${code}` } });
  assert.equal(created.status, 201, `create asset for ${code}: ${JSON.stringify(created.body)}`);
  const asset = created.body.data;

  const row = await prisma.assignment.create({
    data: {
      assignmentCode: code,
      type: 'GENERAL',
      employeeId: employee.id,
      workIdentityId,
      assetId: asset.id,
      status,
      assignedAt: dayAgo(assignedDaysAgo ?? age + 10),
      returnedAt: status === 'RETURNED' || status === 'CLOSED' ? dayAgo(age) : null,
      createdAt: dayAgo(age),
      createdById: adminUser.id,
      items: {
        create: [
          {
            assetId: asset.id,
            role: 'PRIMARY',
            conditionAtHandover: 'GOOD',
            isActive: itemActive,
            returnCondition: status === 'ACTIVE' ? null : 'GOOD',
          },
        ],
      },
    },
  });
  if (status === 'ACTIVE') {
    await prisma.asset.update({
      where: { id: asset.id },
      data: { status: 'ASSIGNED', currentHolderEmployeeId: employee.id, roomId: fx.roomTr1.id },
    });
  }
  return row;
}

async function preview(body) {
  const a = await as('admin');
  const r = await a.req('POST', '/admin/purge/preview', { body });
  assert.equal(r.status, 200, `preview ${JSON.stringify(body)}: ${JSON.stringify(r.body)}`);
  return r.body.data;
}

async function applyPurge(body) {
  const a = await as('admin');
  const r = await a.req('POST', '/admin/purge/apply', { body: { ...body, confirm: 'DELETE' } });
  assert.equal(r.status, 200, `apply ${JSON.stringify(body)}: ${JSON.stringify(r.body)}`);
  return r.body.data;
}

const labels = (rows) => rows.map((r) => r.label).sort();
const idSet = (rows) => new Set(rows.map((r) => r.id));

before(async () => {
  await reset();
  adminUser = await prisma.user.findUnique({ where: { username: 'admin' } });
  fx.hrDept = await prisma.departmentTeam.findUnique({ where: { name: 'HR (IK)' } });
  fx.ccDept = await prisma.departmentTeam.findUnique({ where: { name: 'Call Center' } });
  fx.roomTr1 = await prisma.room.findUnique({ where: { code: 'TR1' } });
  fx.roomTr2 = await prisma.room.findUnique({ where: { code: 'TR2' } });
  fx.roomTr3 = await prisma.room.findUnique({ where: { code: 'TR3' } });
  fx.sofia = await prisma.employee.findFirst({ where: { fullName: 'Sofia Petrova' } }); // Call Center / TR1
  fx.elif = await prisma.employee.findFirst({ where: { fullName: 'Elif Demir' } }); // Call Center / TR2
  fx.mehmet = await prisma.employee.findFirst({ where: { fullName: 'Mehmet Kaya' } }); // Call Center / TR3
  fx.seatTr1 = await prisma.workIdentity.findFirst({ where: { name: 'sofia' } }); // a seat in TR1
  fx.phonesCat = await prisma.assetCategory.findFirst({ where: { name: 'Phones', parentId: null } });
  assert.ok(
    adminUser && fx.hrDept && fx.ccDept && fx.roomTr1 && fx.roomTr2 && fx.roomTr3 && fx.sofia && fx.elif && fx.mehmet && fx.seatTr1 && fx.phonesCat,
    'the seed is loaded (admin, HR (IK)/Call Center, TR1–TR3, Sofia/Elif/Mehmet, the "sofia" seat, Phones)',
  );
});

after(async () => {
  await reset();
  await prisma.$disconnect();
});

/* ───────────────────────────── 1. no keep → unchanged ───────────────────────────── */

test('no keep — the preview keeps its old shape and adds kept: [] plus the ACTIVE count', async () => {
  await reset();
  await makeAssignment({ code: 'P16-OLD-RET', employee: fx.sofia, age: 40 });
  const active = await makeAssignment({ code: 'P16-ACTIVE', employee: fx.sofia, status: 'ACTIVE', age: 45, itemActive: true });
  await makeAssignment({ code: 'P16-NEW-RET', employee: fx.mehmet, age: 1 });

  const filter = { olderThan: CUTOFF.toISOString() };
  const data = await preview({ entity: 'assignments', filter });
  assert.equal(data.willDelete, 1, JSON.stringify(data));
  assert.deepEqual(data.sample, ['P16-OLD-RET']);
  assert.equal(data.blockedTotal, 1, JSON.stringify(data.blocked));
  assert.equal(data.blocked[0].id, active.id);
  assert.match(data.blocked[0].reason, /ACTIVE/);
  assert.equal(data.keptTotal, 0, 'nothing was named to keep');
  assert.deepEqual(data.kept, []);
  assert.equal(data.activeCandidates, 1, JSON.stringify(data));
  assert.deepEqual(data.activeHint, { key: 'purge.activeHint', params: { count: 1 } });

  const applied = await applyPurge({ entity: 'assignments', filter });
  assert.equal(applied.deleted, 1, JSON.stringify(applied));
  assert.equal(applied.blocked, 1);
  assert.equal(applied.kept, 0);
  assert.equal(await prisma.assignment.findUnique({ where: { id: active.id } }).then((r) => r.status), 'ACTIVE');
});

/* ───────────────────────────── 2. keep a department ───────────────────────────── */

test('keep a department — its rows are kept with a human reason, never blocked, and survive apply', async () => {
  await reset();
  const hr = await makeHrEmployee();
  await makeAssignment({ code: 'P16-HR-RET', employee: hr, age: 40 });
  await makeAssignment({ code: 'P16-CC-RET', employee: fx.sofia, age: 40 });
  await makeAssignment({ code: 'P16-TR3-RET', employee: fx.mehmet, age: 40 });

  const filter = { olderThan: CUTOFF.toISOString() };
  const keep = { departmentTeamIds: [fx.hrDept.id] };
  const data = await preview({ entity: 'assignments', filter, keep });
  assert.equal(data.willDelete, 2, JSON.stringify(data));
  assert.equal(data.blockedTotal, 0, JSON.stringify(data.blocked));
  assert.equal(data.keptTotal, 1, JSON.stringify(data.kept));
  assert.deepEqual(labels(data.kept), ['P16-HR-RET']);
  assert.equal(data.kept[0].status, 'RETURNED');
  assert.equal(data.kept[0].reason, 'kept by department "HR (IK)"');
  assert.equal(idSet(data.blocked).has(data.kept[0].id), false, 'a kept row is never also blocked');
  assert.deepEqual([...data.sample].sort(), ['P16-CC-RET', 'P16-TR3-RET']);

  const applied = await applyPurge({ entity: 'assignments', filter, keep });
  assert.equal(applied.deleted, 2, JSON.stringify(applied));
  assert.equal(applied.blocked, 0);
  assert.equal(applied.kept, 1);
  assert.ok(await prisma.assignment.findUnique({ where: { id: data.kept[0].id } }), 'the kept row survived apply');
  assert.equal(await prisma.assignment.count({ where: { assignmentCode: { in: ['P16-CC-RET', 'P16-TR3-RET'] } } }), 0, 'the other two were deleted');
});

/* ───────────────────────────── 3. keep a room (seat-else-employee) ───────────────────────────── */

test('keep a room — the seat room wins over the employee room, and apply keeps the protected row', async () => {
  await reset();
  const seat = await makeAssignment({ code: 'P16-SEAT-TR1', employee: fx.elif, workIdentityId: fx.seatTr1.id, age: 40 });
  const employeeRoom = await makeAssignment({ code: 'P16-EMP-TR2', employee: fx.elif, age: 40 });
  await makeAssignment({ code: 'P16-PLAIN-TR3', employee: fx.mehmet, age: 40 });

  const filter = { olderThan: CUTOFF.toISOString() };

  // Elif's own room is TR2, but P16-SEAT-TR1 sits in the TR1 seat: keeping TR2 must NOT protect it.
  const onlyTr2 = await preview({ entity: 'assignments', filter, keep: { roomIds: [fx.roomTr2.id] } });
  assert.equal(onlyTr2.willDelete, 2, JSON.stringify(onlyTr2));
  assert.deepEqual(labels(onlyTr2.kept), ['P16-EMP-TR2']);
  assert.equal(onlyTr2.kept[0].reason, 'kept by room "TR2"');
  assert.equal(idSet(onlyTr2.kept).has(seat.id), false, 'the seat room is TR1, never the employee room');

  const both = await preview({ entity: 'assignments', filter, keep: { roomIds: [fx.roomTr1.id, fx.roomTr2.id] } });
  assert.equal(both.willDelete, 1, JSON.stringify(both));
  assert.equal(both.keptTotal, 2, JSON.stringify(both.kept));
  const reasons = new Map(both.kept.map((k) => [k.label, k.reason]));
  assert.equal(reasons.get('P16-SEAT-TR1'), 'kept by room "TR1"');
  assert.equal(reasons.get('P16-EMP-TR2'), 'kept by room "TR2"');

  const applied = await applyPurge({ entity: 'assignments', filter, keep: { roomIds: [fx.roomTr1.id] } });
  assert.equal(applied.deleted, 2, JSON.stringify(applied));
  assert.equal(applied.kept, 1);
  assert.ok(await prisma.assignment.findUnique({ where: { id: seat.id } }), 'the seat row in the kept room survived');
  assert.equal(await prisma.assignment.findUnique({ where: { id: employeeRoom.id } }), null, 'the employee-room row was deleted');
});

/* ───────────────────────────── 4. keep an employee ───────────────────────────── */

test('keep an employee — their rows are kept and survive apply', async () => {
  await reset();
  const hr = await makeHrEmployee();
  const kept = await makeAssignment({ code: 'P16-EMP-HR', employee: hr, age: 40 });
  await makeAssignment({ code: 'P16-EMP-SOFIA', employee: fx.sofia, age: 40 });
  await makeAssignment({ code: 'P16-EMP-TR3', employee: fx.mehmet, age: 40 });

  const filter = { olderThan: CUTOFF.toISOString() };
  const keep = { employeeIds: [hr.id] };
  const data = await preview({ entity: 'assignments', filter, keep });
  assert.equal(data.willDelete, 2, JSON.stringify(data));
  assert.equal(data.keptTotal, 1, JSON.stringify(data.kept));
  assert.deepEqual(labels(data.kept), ['P16-EMP-HR']);
  assert.equal(data.kept[0].reason, 'kept by employee "P16 HR Person"');

  const applied = await applyPurge({ entity: 'assignments', filter, keep });
  assert.equal(applied.kept, 1);
  assert.ok(await prisma.assignment.findUnique({ where: { id: kept.id } }), 'the kept row survived apply');
  assert.equal(await prisma.assignment.count({ where: { assignmentCode: { in: ['P16-EMP-SOFIA', 'P16-EMP-TR3'] } } }), 0);
});

/* ───────────────────────────── 5. keep + filter together ───────────────────────────── */

test('keep + filter — only rows the filter would have deleted can be kept', async () => {
  await reset();
  const oldSofia = await makeAssignment({ code: 'P16-FILT-OLD', employee: fx.sofia, age: 40 });
  const newSofia = await makeAssignment({ code: 'P16-FILT-NEW', employee: fx.sofia, age: 1 });
  const elifRow = await makeAssignment({ code: 'P16-FILT-ELIF', employee: fx.elif, age: 40 });
  const tr3Row = await makeAssignment({ code: 'P16-FILT-TR3', employee: fx.mehmet, age: 40 });

  // Sofia is kept, but only her OLD TR1 row matches the filter — and the room/date filters exclude the rest.
  const body = {
    entity: 'assignments',
    filter: { olderThan: CUTOFF.toISOString(), roomId: fx.roomTr1.id },
    keep: { employeeIds: [fx.sofia.id] },
  };
  const data = await preview(body);
  assert.equal(data.willDelete, 0, JSON.stringify(data));
  assert.deepEqual(data.sample, []);
  assert.equal(data.keptTotal, 1, JSON.stringify(data.kept));
  assert.deepEqual(labels(data.kept), ['P16-FILT-OLD']);

  const applied = await applyPurge(body);
  assert.equal(applied.deleted, 0, JSON.stringify(applied));
  assert.equal(applied.kept, 1);
  for (const id of [oldSofia.id, newSofia.id, elifRow.id, tr3Row.id]) {
    assert.ok(await prisma.assignment.findUnique({ where: { id } }), 'nothing was deleted with these filters');
  }
});

/* ───────────────────────────── 6. activeCandidates ───────────────────────────── */

test('activeCandidates — counts the ACTIVE rows the filters cover, and a guardrail still wins over keep', async () => {
  await reset();
  const hr = await makeHrEmployee();
  const activeHr = await makeAssignment({ code: 'P16-ACT-HR', employee: hr, status: 'ACTIVE', age: 45, assignedDaysAgo: 45, itemActive: true });
  const activeTr1 = await makeAssignment({ code: 'P16-ACT-TR1', employee: fx.sofia, status: 'ACTIVE', age: 45, assignedDaysAgo: 45, itemActive: true });
  await makeAssignment({ code: 'P16-ACT-NEW', employee: hr, status: 'ACTIVE', age: 1, assignedDaysAgo: 1, itemActive: true });
  await makeAssignment({ code: 'P16-RET-HR', employee: hr, age: 40 });

  const filter = { olderThan: CUTOFF.toISOString() };
  const data = await preview({ entity: 'assignments', filter });
  assert.equal(data.activeCandidates, 2, JSON.stringify(data));
  assert.equal(data.blockedTotal, 2, JSON.stringify(data.blocked));
  assert.deepEqual(labels(data.blocked), ['P16-ACT-HR', 'P16-ACT-TR1']);
  assert.equal(data.willDelete, 1);

  // Keep the HR department: the RETURNED HR row is kept; the ACTIVE HR row is still BLOCKED, not kept.
  const withKeep = await preview({ entity: 'assignments', filter, keep: { departmentTeamIds: [fx.hrDept.id] } });
  assert.deepEqual(labels(withKeep.kept), ['P16-RET-HR']);
  assert.equal(idSet(withKeep.kept).has(activeHr.id), false, 'a guardrail row is reported as blocked, never as kept');
  assert.equal(idSet(withKeep.blocked).has(activeHr.id), true);
  assert.equal(withKeep.activeCandidates, 2, 'the hint counts ACTIVE rows whatever the keep-list says');

  // The same filters narrowed to one department / one room count only the ACTIVE rows they cover.
  const byDept = await preview({ entity: 'assignments', filter: { ...filter, departmentTeamId: fx.hrDept.id } });
  assert.equal(byDept.activeCandidates, 1, JSON.stringify(byDept));
  assert.deepEqual(labels(byDept.blocked), ['P16-ACT-HR']);
  const byRoom = await preview({ entity: 'assignments', filter: { ...filter, roomId: fx.roomTr1.id } });
  assert.equal(byRoom.activeCandidates, 1, JSON.stringify(byRoom));
  assert.deepEqual(labels(byRoom.blocked), ['P16-ACT-TR1']);
  assert.equal(idSet(byRoom.blocked).has(activeTr1.id), true);
});

/* ───────────────────────────── 7. refusals ───────────────────────────── */

test('keep refuses what it cannot identify — unknown ids and keep on assets are 400s', async () => {
  await reset();
  const a = await as('admin');
  const missing = crypto.randomUUID();

  const unknownDept = await a.req('POST', '/admin/purge/preview', {
    body: { entity: 'assignments', filter: {}, keep: { departmentTeamIds: [missing] } },
  });
  assert.equal(unknownDept.status, 400, JSON.stringify(unknownDept.body));
  assert.match(unknownDept.body.error.message, /department ids that do not exist/);

  const unknownRoom = await a.req('POST', '/admin/purge/preview', {
    body: { entity: 'assignments', filter: {}, keep: { roomIds: [missing] } },
  });
  assert.equal(unknownRoom.status, 400, JSON.stringify(unknownRoom.body));
  assert.match(unknownRoom.body.error.message, /room ids that do not exist/);

  const unknownEmployee = await a.req('POST', '/admin/purge/preview', {
    body: { entity: 'assignments', filter: {}, keep: { employeeIds: [missing] } },
  });
  assert.equal(unknownEmployee.status, 400, JSON.stringify(unknownEmployee.body));
  assert.match(unknownEmployee.body.error.message, /employee ids that do not exist/);

  // keep names people; an asset purge has no department/employee of its own.
  const assetsKeep = await a.req('POST', '/admin/purge/preview', {
    body: { entity: 'assets', filter: {}, keep: { roomIds: [fx.roomTr1.id] } },
  });
  assert.equal(assetsKeep.status, 400, JSON.stringify(assetsKeep.body));
  assert.match(assetsKeep.body.error.details[0].message, /only available for entity "assignments"/);

  // An all-empty block is a harmless no-op (shared UI state in delete mode); only a meaningful keep is refused.
  const assetsEmptyKeep = await preview({
    entity: 'assets',
    filter: { neverAssigned: true },
    keep: { departmentTeamIds: [], roomIds: [], employeeIds: [] },
  });
  assert.deepEqual(assetsEmptyKeep.kept, []);
  assert.equal(assetsEmptyKeep.keptTotal, 0);

  // Without keep, the assets answer keeps the shared shape (empty lists, 0 active) and still previews.
  const assetsPlain = await preview({ entity: 'assets', filter: { neverAssigned: true } });
  assert.deepEqual(assetsPlain.kept, []);
  assert.equal(assetsPlain.keptTotal, 0);
  assert.equal(assetsPlain.activeCandidates, 0);

  // The typed confirmation is still the only way through, with or without a keep-list.
  for (const confirm of ['delete', 'Delete', '', 'DELETE ']) {
    const r = await a.req('POST', '/admin/purge/apply', {
      body: { entity: 'assignments', filter: {}, keep: { roomIds: [fx.roomTr1.id] }, confirm },
    });
    assert.equal(r.status, 400, `confirm=${JSON.stringify(confirm)}: ${JSON.stringify(r.body)}`);
    assert.equal(r.body.error.code, 'VALIDATION_ERROR');
  }
  const missingConfirm = await a.req('POST', '/admin/purge/apply', { body: { entity: 'assignments', filter: {} } });
  assert.equal(missingConfirm.status, 400, JSON.stringify(missingConfirm.body));
});

/* ───────────────────────────── 8. everything kept ───────────────────────────── */

test('everything kept — apply deletes 0, reports the kept count, and writes no audit row', async () => {
  await reset();
  const hr = await makeHrEmployee();
  const kept1 = await makeAssignment({ code: 'P16-KEEP-1', employee: hr, age: 200 });
  const kept2 = await makeAssignment({ code: 'P16-KEEP-2', employee: hr, age: 200 });
  await makeAssignment({ code: 'P16-OTHER', employee: fx.mehmet, age: 40 });

  // A date window only the two HR rows fall into, kept by department → nothing left to delete.
  const filter = { olderThan: dayAgo(100).toISOString() };
  const keep = { departmentTeamIds: [fx.hrDept.id] };
  const data = await preview({ entity: 'assignments', filter, keep });
  assert.equal(data.willDelete, 0, JSON.stringify(data));
  assert.equal(data.keptTotal, 2, JSON.stringify(data.kept));
  assert.equal(data.activeCandidates, 0);

  const auditBefore = await prisma.auditLog.count({ where: { action: 'admin.purge' } });
  const applied = await applyPurge({ entity: 'assignments', filter, keep });
  assert.equal(applied.deleted, 0, JSON.stringify(applied));
  assert.equal(applied.blocked, 0);
  assert.equal(applied.kept, 2);
  assert.equal(await prisma.auditLog.count({ where: { action: 'admin.purge' } }), auditBefore, 'a 0-delete purge writes no audit row');
  assert.ok(await prisma.assignment.findUnique({ where: { id: kept1.id } }));
  assert.ok(await prisma.assignment.findUnique({ where: { id: kept2.id } }));
});

/* ───────────────────────────── 9. the payload the owner sees (DoD) ───────────────────────────── */

test('preview payload — 2 will be deleted, 3 kept, 1 activeCandidate; apply deletes exactly those 2', async () => {
  await reset();
  const hr = await makeHrEmployee();
  await makeAssignment({ code: 'P16-DEPT-HR', employee: hr, age: 40 });
  await makeAssignment({ code: 'P16-DEPT-CC', employee: fx.sofia, age: 40 });
  await makeAssignment({ code: 'P16-EMP-SOFIA', employee: fx.sofia, age: 40 });
  await makeAssignment({ code: 'P16-SEAT-TR1', employee: fx.elif, workIdentityId: fx.seatTr1.id, age: 40 });
  await makeAssignment({ code: 'P16-PLAIN-1', employee: fx.mehmet, age: 40 });
  const active = await makeAssignment({ code: 'P16-ACTIVE', employee: fx.sofia, status: 'ACTIVE', age: 45, assignedDaysAgo: 45, itemActive: true });

  const body = {
    entity: 'assignments',
    filter: { status: ['RETURNED', 'CLOSED'], olderThan: CUTOFF.toISOString() },
    keep: { departmentTeamIds: [fx.hrDept.id], roomIds: [], employeeIds: [fx.sofia.id] },
  };
  const data = await preview(body);
  console.log('\nPOST /admin/purge/preview payload:\n' + JSON.stringify(data, null, 2) + '\n');

  assert.equal(data.willDelete, 2, JSON.stringify(data));
  assert.equal(data.keptTotal, 3, JSON.stringify(data.kept));
  assert.equal(data.blockedTotal, 1, JSON.stringify(data.blocked));
  assert.equal(data.activeCandidates, 1, JSON.stringify(data));
  assert.deepEqual(labels(data.kept), ['P16-DEPT-CC', 'P16-DEPT-HR', 'P16-EMP-SOFIA']);
  assert.deepEqual(labels(data.blocked), ['P16-ACTIVE']);
  assert.deepEqual([...data.sample].sort(), ['P16-PLAIN-1', 'P16-SEAT-TR1']);
  const reasons = new Map(data.kept.map((k) => [k.label, k.reason]));
  assert.equal(reasons.get('P16-DEPT-HR'), 'kept by department "HR (IK)"');
  assert.equal(reasons.get('P16-DEPT-CC'), 'kept by employee "Sofia Petrova"');
  assert.equal(reasons.get('P16-EMP-SOFIA'), 'kept by employee "Sofia Petrova"');

  const applied = await applyPurge(body);
  assert.equal(applied.deleted, 2, JSON.stringify(applied));
  assert.equal(applied.kept, 3);
  assert.equal(applied.blocked, 1);
  assert.equal(await prisma.assignment.count({ where: { assignmentCode: { in: ['P16-SEAT-TR1', 'P16-PLAIN-1'] } } }), 0);
  assert.equal(await prisma.assignment.count({ where: { assignmentCode: { in: ['P16-DEPT-HR', 'P16-DEPT-CC', 'P16-EMP-SOFIA'] } } }), 3);
  assert.ok(await prisma.assignment.findUnique({ where: { id: active.id } }), 'the ACTIVE row is never deleted');
});
