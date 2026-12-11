'use strict';
const express = require('express');
const { z } = require('zod');
const prisma = require('../db');
const { asyncHandler, notFound, badRequest, conflict, forbidden } = require('../utils/errors');
const { validate } = require('../middleware/validate');
const { requireCapability, roomScope } = require('../middleware/rbac');
const { paginationQuery, paginate, pageMeta } = require('../utils/pagination');
const { audit } = require('../services/audit.service');

/**
 * Employees full CRUD (Phase 5 / BE-6).
 * Reads: people:read (ADMIN/MANAGER/TEAM_LEADER/CALL_CENTER_MANAGER — TL/CCM room-scoped).
 * Writes: people:write (Admin only).
 * Bulk status / bulk delete (Phase 17 / BE-17B): ADMIN and MANAGER (explicit role list — MANAGER is read-only
 * everywhere else, and the capability table has no "may bulk-edit people" entry).
 * Return first, then Left (Phase 17 / BE-17C): a LEFT transition is refused while the employee still holds an
 * ACTIVE handover — on PATCH (409) and on the bulk route (a skipped row). ACTIVE and ON_LEAVE are unrestricted.
 */
const router = express.Router();
const read = requireCapability('people:read');
const write = requireCapability('people:write');

const idParams = z.object({ id: z.uuid() });
const employeeStatus = z.enum(['ACTIVE', 'LEFT', 'ON_LEAVE']);

/**
 * Phase 17 / BE-17C — "return first, then Left". The identity a refused LEFT transition carries: `key` is the
 * translatable identity Phase 15 clients look up, `message` is the English fallback, and `details.assignmentCodes`
 * names the handovers still in the way. Emitted through the explicit-identity form of utils/errors.js (pattern 2),
 * so the sentence is written once here for both routes; the key itself is not (yet) in the errorKeys registry.
 */
const ACTIVE_HANDOVERS_KEY = 'employeeHasActiveHandovers';
const ACTIVE_HANDOVERS_MESSAGE = 'Return their handovers before marking them as left';

/**
 * Response shape shared by list/detail/create/update. Kept identical to the legacy
 * lookup includes (departmentTeam{id,name}, room{id,code}) so the FE keeps working.
 */
const detailInclude = {
  departmentTeam: { select: { id: true, name: true } },
  room: { select: { id: true, code: true } },
};

const createBody = z
  .object({
    fullName: z.string().trim().min(1).max(150),
    departmentTeamId: z.uuid(),
    roomId: z.uuid().nullish(),
    phoneContact: z.string().trim().max(50).nullish(),
    internalEmail: z.email().max(200).nullish(),
    notes: z.string().trim().max(5000).nullish(),
  })
  .strict();

const patchBody = z
  .object({
    fullName: z.string().trim().min(1).max(150),
    departmentTeamId: z.uuid(),
    roomId: z.uuid().nullable(),
    phoneContact: z.string().trim().max(50).nullable(),
    internalEmail: z.email().max(200).nullable(),
    notes: z.string().trim().max(5000).nullable(),
    status: employeeStatus,
  })
  .partial()
  .strict();

/** Validate that referenced FK rows exist; throws 400 otherwise (avoids P2003 → 500). */
async function assertRefs(departmentTeamId, roomId) {
  if (departmentTeamId && !(await prisma.departmentTeam.findUnique({ where: { id: departmentTeamId }, select: { id: true } })))
    throw badRequest('departmentTeamId does not exist');
  if (roomId && !(await prisma.room.findUnique({ where: { id: roomId }, select: { id: true } })))
    throw badRequest('roomId does not exist');
}

/** Map a Prisma P2002 unique violation (fullName+departmentTeamId) to a 409. */
function isDup(e) {
  return e?.code === 'P2002';
}

/** TEAM_LEADER → own room; CALL_CENTER_MANAGER → all CALLCENTER rooms; else unrestricted.
 *  The optional roomId filter narrows WITHIN that scope (a scoped user asking for another room gets
 *  nothing, never the rows of their own scope — QA F-29). Shared by the list and the detail (QA F-04). */
function scopeWhere(user, f = {}) {
  const s = roomScope(user);
  const byRoom = f.roomId ? { roomId: f.roomId } : null;
  if (!s) return byRoom ?? {};
  const inScope = s.allCallCenter ? { room: { teamType: 'CALLCENTER' } } : { roomId: s.roomId };
  return byRoom ? { AND: [inScope, byRoom] } : inScope;
}

/**
 * Phase 9 / P2 — `sort` + `order` on the list. The key is whitelisted (an unknown one is a 400 VALIDATION_ERROR that
 * names the allowed keys). Default = fullName asc, as before.
 * `name` / `lastAdded` are the pre-Phase-9 values the current Employees page still sends: accepted, but not advertised
 * (`name` = fullName asc, `lastAdded` = createdAt desc — unless an explicit `order` is given).
 */
const SORT_KEYS = ['fullName', 'createdAt', 'department', 'room'];
const LEGACY_SORT = { name: { sort: 'fullName', order: 'asc' }, lastAdded: { sort: 'createdAt', order: 'desc' } };
const sortQuery = {
  sort: z.enum([...SORT_KEYS, ...Object.keys(LEGACY_SORT)], { error: `Unknown sort key. Allowed: ${SORT_KEYS.join(', ')}` }).default('fullName'),
  order: z.enum(['asc', 'desc'], { error: 'Invalid order. Allowed: asc, desc' }).optional(), // default asc (legacy `lastAdded`: desc)
};

/**
 * Prisma orderBy for the validated query: the key itself, then fullName as the natural tie-break and ALWAYS `id` last,
 * so rows with equal values page deterministically. `department` sorts by the department's name and `room` by the room
 * code through the relation; employees without a room are NULLs, which PostgreSQL puts last when asc, first when desc.
 */
function orderByFor(f) {
  const legacy = LEGACY_SORT[f.sort];
  const sort = legacy?.sort ?? f.sort;
  const dir = f.order ?? legacy?.order ?? 'asc';
  return [
    ...{
      fullName: [{ fullName: dir }],
      createdAt: [{ createdAt: dir }, { fullName: 'asc' }],
      department: [{ departmentTeam: { name: dir } }, { fullName: 'asc' }],
      room: [{ room: { code: dir } }, { fullName: 'asc' }],
    }[sort],
    { id: 'asc' },
  ];
}

/**
 * Phase 10 C3 — the Employees list accepts a page of up to 500 rows (the shared `paginationQuery` caps at 100, and the
 * Employee filter combobox asks for 200 since Phase 10; R2). Pagination itself is unchanged: same defaults, same
 * `paginate` / `pageMeta`.
 */
const employeesPageSize = z.coerce.number().int().min(1).max(500).default(25);

router.get(
  '/',
  read,
  validate({ query: z.object({ ...paginationQuery, pageSize: employeesPageSize, q: z.string().trim().max(100).optional(), roomId: z.uuid().optional(), departmentTeamId: z.uuid().optional(), ...sortQuery }) }),
  asyncHandler(async (req, res) => {
    const f = req.validQuery;
    const where = { ...scopeWhere(req.user, f), ...(f.departmentTeamId && { departmentTeamId: f.departmentTeamId }), ...(f.q && { fullName: { contains: f.q, mode: 'insensitive' } }) };
    const [total, data] = await Promise.all([
      prisma.employee.count({ where }),
      prisma.employee.findMany({
        where,
        orderBy: orderByFor(f),
        include: detailInclude,
        ...paginate(f),
      }),
    ]);
    res.json({ data, meta: pageMeta(f, total) });
  }),
);

router.get(
  '/:id',
  read,
  validate({ params: idParams }),
  asyncHandler(async (req, res) => {
    // Same room scope as the list: an employee outside the caller's scope does not exist for them (404).
    const emp = await prisma.employee.findFirst({
      where: { AND: [{ id: req.params.id }, scopeWhere(req.user)] },
      include: {
        ...detailInclude,
        assignments: {
          orderBy: { createdAt: 'desc' },
          include: {
            asset: { select: { id: true, code: true, name: true } },
            workIdentity: { select: { id: true, name: true } },
          },
        },
      },
    });
    if (!emp) throw notFound('Employee');
    const history = emp.assignments.map((a) => ({
      assignmentId: a.id,
      assignmentCode: a.assignmentCode,
      assetCode: a.asset.code,
      assetName: a.asset.name,
      workIdentityName: a.workIdentity?.name ?? null,
      status: a.status,
      assignedAt: a.assignedAt,
      returnedAt: a.returnedAt,
    }));
    const { assignments, ...employee } = emp;
    res.json({ data: { ...employee, history } });
  }),
);

router.post(
  '/',
  write,
  validate({ body: createBody }),
  asyncHandler(async (req, res) => {
    await assertRefs(req.body.departmentTeamId, req.body.roomId);
    try {
      const emp = await prisma.employee.create({
        data: { ...req.body, roomId: req.body.roomId ?? null, status: 'ACTIVE' },
        include: detailInclude,
      });
      await audit(req, 'employee.create', 'Employee', emp.id, { fullName: emp.fullName, departmentTeamId: emp.departmentTeamId });
      res.status(201).json({ data: emp });
    } catch (e) {
      if (isDup(e)) throw conflict('An employee with this fullName already exists in this department');
      throw e;
    }
  }),
);

router.patch(
  '/:id',
  write,
  validate({ params: idParams, body: patchBody }),
  asyncHandler(async (req, res) => {
    const existing = await prisma.employee.findUnique({ where: { id: req.params.id }, select: { id: true, status: true } });
    if (!existing) throw notFound('Employee');
    await assertRefs(req.body.departmentTeamId, req.body.roomId);

    // Phase 17 / BE-17C — return first, then Left: setting LEFT is refused (409) while a handover is ACTIVE, so a
    // status can never hide an unresolved handover. Only the transition is refused — an employee already LEFT is
    // not re-refused, and every other PATCH keeps its old behaviour (a no-op status key included).
    if (req.body.status === 'LEFT' && existing.status !== 'LEFT') {
      const active = await prisma.assignment.findMany({
        where: { employeeId: existing.id, status: 'ACTIVE' },
        select: { assignmentCode: true },
        orderBy: { assignmentCode: 'asc' },
      });
      if (active.length)
        throw conflict(
          ACTIVE_HANDOVERS_MESSAGE,
          { assignmentCodes: active.map((a) => a.assignmentCode) },
          { key: ACTIVE_HANDOVERS_KEY, params: {} },
        );
    }

    try {
      const emp = await prisma.employee.update({ where: { id: existing.id }, data: req.body, include: detailInclude });
      await audit(req, 'employee.update', 'Employee', emp.id, { changes: Object.keys(req.body) });
      res.json({ data: emp });
    } catch (e) {
      if (isDup(e)) throw conflict('An employee with this fullName already exists in this department');
      throw e;
    }
  }),
);

router.delete(
  '/:id',
  write,
  validate({ params: idParams }),
  asyncHandler(async (req, res) => {
    const emp = await prisma.employee.findUnique({
      where: { id: req.params.id },
      include: {
        _count: { select: { managedRooms: true, currentAssets: true, assignments: true, timelineEntries: true } },
        assignments: { where: { status: 'ACTIVE' }, select: { id: true } },
      },
    });
    if (!emp) throw notFound('Employee');

    if (emp._count.managedRooms > 0) throw conflict('Employee is the manager of one or more rooms');
    if (emp._count.currentAssets > 0) throw conflict('Employee currently holds active assets');
    if (emp.assignments.length > 0) throw conflict('Employee has an active assignment');

    const hasHistory = emp._count.assignments > 0 || emp._count.timelineEntries > 0;
    if (hasHistory) {
      await prisma.employee.update({ where: { id: emp.id }, data: { status: 'LEFT' } });
      await audit(req, 'employee.deactivate', 'Employee', emp.id);
      return res.json({ data: { id: emp.id, softDeleted: true } });
    }

    await prisma.employee.delete({ where: { id: emp.id } });
    await audit(req, 'employee.delete', 'Employee', emp.id, { fullName: emp.fullName });
    res.status(204).end();
  }),
);

/* ──────────────────────────── Phase 17 / BE-17B — bulk status + bulk delete ────────────────────────────
 * docs/PHASE_17_SAFETY.md §2. Both endpoints answer one row per requested id and can never fail the whole batch:
 * an unknown id, an unchanged status, an employee who cannot be deleted and a per-id write error all become a
 * `skipped` row with a human reason. Nothing is ever cascaded; the status change touches nothing but `status`.
 *
 * The two roles are named explicitly: MANAGER may bulk-edit people (owner decision, Phase 17) while `people:write`
 * stays ADMIN-only for the single-record routes.
 */
const BULK_ROLES = ['ADMIN', 'MANAGER'];
const mayBulk = (req, res, next) => (BULK_ROLES.includes(req.user?.role) ? next() : next(forbidden()));

/** 1..100 ids — the same cap as every other bulk endpoint (assignments, assets, purge). */
const bulkIds = z.array(z.uuid()).min(1).max(100);
const bulkStatusBody = z.object({ ids: bulkIds, status: employeeStatus }).strict();
const bulkDeleteBody = z.object({ ids: bulkIds }).strict();

/** Skip reasons are the API's own wording (English, human) — the UI translates around them. */
const REASON_NOT_FOUND = 'not found';
const REASON_UNCHANGED = 'unchanged';
const REASON_ACTIVE_HANDOVERS = 'holds active handovers — return them first';
const REASON_STILL_HOLDS_ACTIVE = 'still holds active handovers — return them first';
const REASON_HAS_HISTORY = 'has handover history — set them to Left instead';
const REASON_ROOM_MANAGER = 'is the manager of a room — change the room manager first';
const REASON_HOLDS_ASSETS = 'holds assets — return them first';

/**
 * POST /employees/bulk/status { ids, status } -> { data: { updated: [fullName], skipped: [{ id, fullName, reason }] } }
 * Only the status column changes: no handover is closed and no asset is freed (the UI explains that).
 * Phase 17 / BE-17C — a LEFT change skips whoever still holds an ACTIVE handover (the same rule PATCH enforces with
 * a 409): the return comes first. ACTIVE and ON_LEAVE do not look at the handovers at all, and an employee who is
 * already LEFT is reported `unchanged` (the per-id order is not-found, unchanged, still-holds, then the update).
 */
router.post(
  '/bulk/status',
  mayBulk,
  validate({ body: bulkStatusBody }),
  asyncHandler(async (req, res) => {
    const { ids, status } = req.body;

    // One read for the whole batch: name + current status of every id, then a per-id decision in the given order.
    const rows = await prisma.employee.findMany({ where: { id: { in: ids } }, select: { id: true, fullName: true, status: true } });
    const byId = new Map(rows.map((r) => [r.id, r]));

    // Phase 17 / BE-17C — one grouped read of who still holds an ACTIVE handover, and only when LEFT is the target.
    const holders =
      status === 'LEFT'
        ? await prisma.assignment.findMany({
            where: { employeeId: { in: [...byId.keys()] }, status: 'ACTIVE' },
            select: { employeeId: true },
            distinct: ['employeeId'],
          })
        : [];
    const holderSet = new Set(holders.map((a) => a.employeeId));

    const updated = [];
    const skipped = [];
    for (const id of ids) {
      const row = byId.get(id);
      if (!row) {
        skipped.push({ id, fullName: null, reason: REASON_NOT_FOUND });
        continue;
      }
      if (row.status === status) {
        skipped.push({ id, fullName: row.fullName, reason: REASON_UNCHANGED });
        continue;
      }
      if (holderSet.has(id)) {
        skipped.push({ id, fullName: row.fullName, reason: REASON_STILL_HOLDS_ACTIVE });
        continue;
      }
      try {
        await prisma.employee.update({ where: { id }, data: { status } });
        updated.push(row.fullName);
        await audit(req, 'employee.bulkStatus', 'Employee', id, { fullName: row.fullName, from: row.status, to: status });
        row.status = status; // a duplicated id in the same call is then `unchanged`, not a second update
      } catch (e) {
        skipped.push({ id, fullName: row.fullName, reason: e.message || 'status change failed' });
      }
    }

    // Summary row next to the per-employee rows above (assignment.bulkReturn does the same, Phase 16).
    await audit(req, 'employee.bulkStatus.summary', 'Employee', null, {
      ids,
      requested: ids.length,
      status,
      updated: updated.length,
      skipped: skipped.map(({ id, reason }) => ({ id, reason })),
    });
    res.json({ data: { updated, skipped } });
  }),
);

/**
 * POST /employees/bulk/delete { ids } -> { data: { deleted: [fullName], skipped: [{ id, fullName, reason }] } }
 *
 * An employee row is only removed when NOTHING references it — never a cascade, never a 500. The rules, in the
 * order they are checked: an ACTIVE assignment (return it first), then any assignment/timeline row (that is
 * handover history — the row must stay for the audit trail, so `Left` exists), then the two optional FKs the
 * schema would silently null out (room manager, current holder of assets) — skipping those keeps this route from
 * rewriting other rows behind the caller's back.
 */
router.post(
  '/bulk/delete',
  mayBulk,
  validate({ body: bulkDeleteBody }),
  asyncHandler(async (req, res) => {
    const { ids } = req.body;

    const rows = await prisma.employee.findMany({ where: { id: { in: ids } }, select: { id: true, fullName: true } });
    const byId = new Map(rows.map((r) => [r.id, r]));
    const present = [...byId.keys()];

    // Which of the present ids would leave a dangling/referenced row — five grouped reads, not one per employee.
    const [withActive, withAssignments, withTimeline, managingRooms, holdingAssets] = await Promise.all([
      prisma.assignment.findMany({ where: { employeeId: { in: present }, status: 'ACTIVE' }, select: { employeeId: true }, distinct: ['employeeId'] }),
      prisma.assignment.findMany({ where: { employeeId: { in: present } }, select: { employeeId: true }, distinct: ['employeeId'] }),
      prisma.assignmentTimelineEntry.findMany({ where: { employeeId: { in: present } }, select: { employeeId: true }, distinct: ['employeeId'] }),
      prisma.room.findMany({ where: { managerEmployeeId: { in: present } }, select: { managerEmployeeId: true } }),
      prisma.asset.findMany({ where: { currentHolderEmployeeId: { in: present } }, select: { currentHolderEmployeeId: true } }),
    ]);
    const activeSet = new Set(withActive.map((r) => r.employeeId));
    const assignmentSet = new Set(withAssignments.map((r) => r.employeeId));
    const timelineSet = new Set(withTimeline.map((r) => r.employeeId));
    const managerSet = new Set(managingRooms.map((r) => r.managerEmployeeId));
    const holderSet = new Set(holdingAssets.map((r) => r.currentHolderEmployeeId));

    const deleted = [];
    const skipped = [];
    for (const id of ids) {
      const row = byId.get(id);
      if (!row) {
        skipped.push({ id, fullName: null, reason: REASON_NOT_FOUND });
        continue;
      }
      if (activeSet.has(id)) {
        skipped.push({ id, fullName: row.fullName, reason: REASON_ACTIVE_HANDOVERS });
        continue;
      }
      if (assignmentSet.has(id) || timelineSet.has(id)) {
        skipped.push({ id, fullName: row.fullName, reason: REASON_HAS_HISTORY });
        continue;
      }
      if (managerSet.has(id)) {
        skipped.push({ id, fullName: row.fullName, reason: REASON_ROOM_MANAGER });
        continue;
      }
      if (holderSet.has(id)) {
        skipped.push({ id, fullName: row.fullName, reason: REASON_HOLDS_ASSETS });
        continue;
      }
      try {
        await prisma.employee.delete({ where: { id } });
        deleted.push(row.fullName);
        await audit(req, 'employee.bulkDelete', 'Employee', id, { fullName: row.fullName });
        byId.delete(id); // a duplicated id in the same call is then `not found`
      } catch (e) {
        // Someone referenced the row between the reads above and the delete, or it was already gone: skipped, never 500.
        skipped.push({ id, fullName: row.fullName, reason: e.code === 'P2025' ? REASON_NOT_FOUND : 'could not delete — still referenced' });
      }
    }

    await audit(req, 'employee.bulkDelete.summary', 'Employee', null, {
      ids,
      requested: ids.length,
      deleted: deleted.length,
      skipped: skipped.map(({ id, reason }) => ({ id, reason })),
    });
    res.json({ data: { deleted, skipped } });
  }),
);

module.exports = router;
