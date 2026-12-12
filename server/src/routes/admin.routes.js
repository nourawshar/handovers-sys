'use strict';
/**
 * Phase 15 BE-A — Settings → "Clean up old data": preview + apply a purge of old rows
 * (docs/PHASE_15_OPERATIONS.md §3).
 *
 *   POST /admin/purge/preview  { entity: 'assignments'|'assets', filter }
 *        → { entity, willDelete, blockedTotal, blocked: [{ id, label, status, reason }], sample: [labels] }
 *   POST /admin/purge/apply    { entity, filter, confirm: 'DELETE' }
 *        → { entity, deleted, blocked }   (blocked = how many stayed, as a number)
 *
 * Strictly ADMIN (a MANAGER must not hard-delete history), and the confirmation is the typed word DELETE —
 * anything else is a 400 before a single row is read.
 *
 * Guardrails, never optional and never overridable by a filter:
 *   assignments  ACTIVE / DRAFT are never deletable. An assignment that still holds a bound Account is kept too:
 *                deleting it would SetNull the binding of an account that stays behind (a missing WhatsApp/Bitrix
 *                item must not silently go free).
 *   assets       an asset in an ACTIVE assignment is blocked; an asset referenced by a KEPT return record is blocked
 *                (with that reason); so is any asset that appears in assignment history at all (the timeline /
 *                item / primary-asset FKs are RESTRICT — deleting it would break a kept record) and an asset that
 *                holds a kept Account (same SetNull argument). The remaining statuses (ASSIGNED, RETURNED,
 *                IN_REPAIR) are not purgeable either.
 *
 * The `status` filter narrows what counts as a CANDIDATE. `blocked` is computed from the other filters on purpose:
 * a date range that still covers live rows has to say so ("blocked: 3 — still active"), whatever status was picked.
 * That is also why the assignments preview shows ACTIVE rows even though the status enum only offers RETURNED/CLOSED.
 *
 * Apply re-evaluates everything inside its transaction (there is no preview token to expire) and returns the REAL
 * deleted count. It writes one audit row carrying the filter and the counts, and removes the files of every photo
 * that belonged to a deleted row.
 *
 * Phase 16 BE-16B — keep-list mode (docs/PHASE_16_CLEANUP.md §3). `preview` and `apply` accept an optional
 * `keep: { departmentTeamIds, roomIds, employeeIds }` for `entity: 'assignments'` only. A row that matches the
 * filters but whose employee is in one of those departments, whose room (the seat room, else the employee's own
 * room) is one of those rooms, or who is one of those employees is reported in a separate `kept[]` list with a
 * human reason (`kept by department "HR"`) — never in `blocked`, and apply never deletes it. A hard guardrail
 * still wins: an ACTIVE row stays `blocked`, not `kept`. The preview also answers `activeCandidates` — the ACTIVE
 * assignments matching the same filters, whatever the status filter says — plus an `activeHint` key for the UI's
 * "return them first" sentence. Without `keep` the answer is unchanged apart from those additive fields
 * (`kept: []`). Apply writes its audit row only when something was actually deleted: a purge that removed
 * nothing is not history worth logging.
 *
 * Phase 22 BE-22A — `entity: 'accounts'` (docs/PHASE_22_ACCOUNTS_UI_PURGE.md §3). Accounts are purged by
 * `kind` / `isActive` / `olderThan` (Account.createdAt — an account has no other lifecycle date). Two guardrails,
 * worded exactly like POST /accounts/bulk/delete so one delete rule has one sentence:
 *   held now         Account.currentAssignmentId set -> blocked "assigned to <holder> — return the handover first"
 *   handover history a PhoneAssignmentDetail.bitrixAccountId still points at it -> blocked "used in a handover —
 *                    set it inactive instead" (that FK is ON DELETE SET NULL: deleting would silently empty a
 *                    returned handover's Bitrix link)
 * Neither is ever deleted. `keep` is meaningless for accounts — there is no department, room or employee on a
 * login — so ANY keep block, including the empty `{}` a shared UI state object sends for the other entities, is a
 * 400 that says so; the other two entities keep their Phase 16 behaviour unchanged.
 *
 * Phase 23 BE-23B — Settings → Numbering (docs/PHASE_23_CODE_SEQUENCES.md §2), appended at the end of this file:
 *
 *   GET  /admin/numbering          → [{ prefix, next, lastUsed, items }] for every asset code prefix, then "A"
 *   POST /admin/numbering/:prefix  { next } → the same row, after that prefix's sequence was set to `next`
 *
 * Setting is refused (409, the max in `details.max`) at or below the highest code in use and answered 404 for a
 * prefix nobody knows; every change writes one `numbering.update` audit row with the old and the new value.
 */
const express = require('express');
const { z } = require('zod');
const prisma = require('../db');
const { asyncHandler, badRequest, forbidden, notFound, conflict } = require('../utils/errors');
const { validate } = require('../middleware/validate');
const { removeFile } = require('../services/upload.service');
const { audit } = require('../services/audit.service');

const router = express.Router();

/** Purge is strictly ADMIN — not MANAGER, not a CALL_CENTER_MANAGER. Same envelope/message as the RBAC guard. */
function adminOnly(req, res, next) {
  if (req.user?.role === 'ADMIN') return next();
  return next(forbidden());
}
router.use(adminOnly);

const PURGABLE_ASSIGNMENT_STATUSES = ['RETURNED', 'CLOSED'];
const PURGABLE_ASSET_STATUSES = ['AVAILABLE', 'DISPOSED'];
const BLOCKED_LIMIT = 50; // the preview details the first 50; blockedTotal carries the real number
const KEPT_LIMIT = 50; // the kept list is detailed the same way; keptTotal carries the real number
const SAMPLE_LIMIT = 10;
const KEEP_LIMIT = 200; // ids per keep list — the pickers are pages, not the whole table
const ACTIVE_HINT_KEY = 'purge.activeHint'; // the UI's translation key (bulk namespace) for the "return them first" hint
const TX_OPTS = { timeout: 60000, maxWait: 10000 };

const isoDate = z.string().trim().refine((v) => !Number.isNaN(Date.parse(v)), 'olderThan must be an ISO date');

/**
 * Filter schemas. `status` is accepted only inside the deletable set: asking for ACTIVE / DRAFT (or an ASSIGNED
 * asset) is a 400 with that very sentence instead of a silent no-op. An empty array means "no status filter".
 */
const assignmentFilter = z
  .object({
    status: z
      .array(z.enum(PURGABLE_ASSIGNMENT_STATUSES, { error: 'ACTIVE and DRAFT assignments can never be purged — status may only list RETURNED, CLOSED' }))
      .max(2)
      .optional(),
    olderThan: isoDate.optional(),
    roomId: z.uuid().optional(),
    departmentTeamId: z.uuid().optional(),
  })
  .strict();

const assetFilter = z
  .object({
    status: z
      .array(z.enum(PURGABLE_ASSET_STATUSES, { error: 'Only AVAILABLE and DISPOSED assets can be purged — the other statuses are owned by an active assignment' }))
      .max(2)
      .optional(),
    categoryId: z.uuid().optional(),
    olderThan: isoDate.optional(),
    neverAssigned: z.boolean().optional(),
  })
  .strict();

const ACCOUNT_KINDS = ['GMAIL', 'WHATSAPP', 'BITRIX', 'OTHER'];

/**
 * Accounts — every filter narrows what the preview SCANS (kind, the active flag, the creation date); the guardrails
 * in `evaluateAccounts` then split what it found into candidates and blocked rows. There is no status enum to
 * exclude from the candidate side: an account is blocked by what holds it, not by a status it carries.
 */
const accountFilter = z
  .object({
    kind: z.enum(ACCOUNT_KINDS, { error: `kind must be one of ${ACCOUNT_KINDS.join(', ')}` }).optional(),
    isActive: z.boolean().optional(),
    olderThan: isoDate.optional(),
  })
  .strict();

/**
 * Accounts have no department, room or employee, so there is nothing a keep-list could protect. Unlike assets —
 * where an all-empty block is a harmless no-op for a shared UI state object — ANY keep block is refused here,
 * including the empty `{}`: accepting it would promise a protection the purge cannot apply. `null` reads as "no
 * keep block" like every other entity, so a client that always sends the key with a null value still works.
 */
const keepOnAccounts = z.custom((value) => value == null, {
  error: 'keep is not available for entity "accounts" — accounts have no department, room or employee to keep; send no keep block',
});

/**
 * The keep-list (Phase 16 §3). Ids only: the labels the `kept` reasons print are loaded from the database, so
 * an id that no longer exists is refused (`resolveKeep`) instead of silently protecting nothing.
 */
const keepBlock = z
  .object({
    departmentTeamIds: z.array(z.uuid()).max(KEEP_LIMIT).optional(),
    roomIds: z.array(z.uuid()).max(KEEP_LIMIT).optional(),
    employeeIds: z.array(z.uuid()).max(KEEP_LIMIT).optional(),
  })
  .strict();

/**
 * `keep` names people; assets have no department/employee of their own. A block that names nothing is a harmless
 * no-op (a shared UI state object may send it in delete mode); one that names something is refused, not guessed.
 */
const keepOnAssets = z
  .object({
    departmentTeamIds: z.array(z.uuid()).max(KEEP_LIMIT).optional(),
    roomIds: z.array(z.uuid()).max(KEEP_LIMIT).optional(),
    employeeIds: z.array(z.uuid()).max(KEEP_LIMIT).optional(),
  })
  .strict()
  .refine((k) => ![k.departmentTeamIds, k.roomIds, k.employeeIds].some((ids) => ids && ids.length > 0), {
    error: 'keep is only available for entity "assignments" — departments, rooms and employees name people, not assets',
  });

const previewBody = z.discriminatedUnion('entity', [
  z.object({ entity: z.literal('assignments'), filter: assignmentFilter.default({}), keep: keepBlock.nullish() }).strict(),
  z.object({ entity: z.literal('assets'), filter: assetFilter.default({}), keep: keepOnAssets.nullish() }).strict(),
  z.object({ entity: z.literal('accounts'), filter: accountFilter.default({}), keep: keepOnAccounts.optional() }).strict(),
]);

const applyBody = z.discriminatedUnion('entity', [
  z
    .object({
      entity: z.literal('assignments'),
      filter: assignmentFilter.default({}),
      keep: keepBlock.nullish(),
      confirm: z.literal('DELETE', { error: 'Type DELETE (exactly) to confirm a purge' }),
    })
    .strict(),
  z
    .object({
      entity: z.literal('assets'),
      filter: assetFilter.default({}),
      keep: keepOnAssets.nullish(),
      confirm: z.literal('DELETE', { error: 'Type DELETE (exactly) to confirm a purge' }),
    })
    .strict(),
  z
    .object({
      entity: z.literal('accounts'),
      filter: accountFilter.default({}),
      keep: keepOnAccounts.optional(),
      confirm: z.literal('DELETE', { error: 'Type DELETE (exactly) to confirm a purge' }),
    })
    .strict(),
]);

/**
 * "Older than" for an assignment: its newest lifecycle timestamp — returnedAt, else assignedAt, else createdAt.
 * (A returned assignment is as old as its return; a legacy row without either date falls back to its creation.)
 */
function assignmentOlderThanWhere(olderThan) {
  if (!olderThan) return null;
  const d = new Date(olderThan);
  return {
    OR: [
      { returnedAt: { lt: d } },
      { returnedAt: null, assignedAt: { lt: d } },
      { returnedAt: null, assignedAt: null, createdAt: { lt: d } },
    ],
  };
}

/**
 * Load the keep-list ids with the labels their reasons print. Every id must exist: the operator named something
 * to protect, and silently protecting nothing because of a stale id would be the dangerous answer.
 */
async function resolveKeep(db, keep) {
  if (!keep) return null;
  const unique = (ids) => [...new Set(ids ?? [])];
  const departmentTeamIds = unique(keep.departmentTeamIds);
  const roomIds = unique(keep.roomIds);
  const employeeIds = unique(keep.employeeIds);
  const [departments, rooms, employees] = await Promise.all([
    departmentTeamIds.length ? db.departmentTeam.findMany({ where: { id: { in: departmentTeamIds } }, select: { id: true, name: true } }) : [],
    roomIds.length ? db.room.findMany({ where: { id: { in: roomIds } }, select: { id: true, code: true } }) : [],
    employeeIds.length ? db.employee.findMany({ where: { id: { in: employeeIds } }, select: { id: true, fullName: true } }) : [],
  ]);
  const assertAllFound = (what, wanted, found) => {
    const known = new Set(found.map((r) => r.id));
    const gone = wanted.filter((id) => !known.has(id));
    if (gone.length) throw badRequest(`Keep list names ${what} ids that do not exist: ${gone.join(', ')}`);
  };
  assertAllFound('department', departmentTeamIds, departments);
  assertAllFound('room', roomIds, rooms);
  assertAllFound('employee', employeeIds, employees);
  return {
    departments: new Map(departments.map((d) => [d.id, d.name])),
    rooms: new Map(rooms.map((r) => [r.id, r.code])),
    employees: new Map(employees.map((e) => [e.id, e.fullName])),
  };
}

/**
 * Why the keep-list protects this matching row, or null. When several rules match, the widest reason wins —
 * department, then room, then the person — the order §3 reads them in, so the UI sentence is stable.
 * The purge filter's own `roomId` keeps its Phase 15 meaning (the employee's room); only the keep-list uses the
 * seat-else-employee rule §3 specifies.
 */
function keepReason(row, keepIndex) {
  if (!keepIndex) return null;
  if (keepIndex.departments.has(row.employee.departmentTeamId))
    return `kept by department "${keepIndex.departments.get(row.employee.departmentTeamId)}"`;
  // seat-else-employee: the assignment's seat room wins; only a seatless row falls back to the employee's room.
  const roomId = row.workIdentity ? row.workIdentity.roomId : row.employee.roomId;
  if (roomId && keepIndex.rooms.has(roomId)) return `kept by room "${keepIndex.rooms.get(roomId)}"`;
  if (keepIndex.employees.has(row.employeeId)) return `kept by employee "${keepIndex.employees.get(row.employeeId)}"`;
  return null;
}

/** Candidate / blocked / kept split for `entity: 'assignments'`. `db` is prisma or the running transaction client. */
async function evaluateAssignments(db, filter, keep) {
  const and = [];
  const older = assignmentOlderThanWhere(filter.olderThan);
  if (older) and.push(older);
  if (filter.roomId) and.push({ employee: { roomId: filter.roomId } });
  if (filter.departmentTeamId) and.push({ employee: { departmentTeamId: filter.departmentTeamId } });

  const [rows, boundAccounts, keepIndex] = await Promise.all([
    db.assignment.findMany({
      where: { AND: and },
      select: {
        id: true,
        assignmentCode: true,
        status: true,
        assignedAt: true,
        returnedAt: true,
        createdAt: true,
        employeeId: true,
        employee: { select: { id: true, fullName: true, departmentTeamId: true, roomId: true } },
        workIdentity: { select: { roomId: true } },
      },
    }),
    db.account.findMany({ where: { currentAssignmentId: { not: null } }, select: { identifier: true, currentAssignmentId: true } }),
    resolveKeep(db, keep),
  ]);
  const accountByAssignment = new Map(boundAccounts.map((a) => [a.currentAssignmentId, a.identifier]));
  const statuses = filter.status?.length ? filter.status : null;

  const candidates = [];
  const blocked = [];
  const kept = [];
  let activeCandidates = 0;
  for (const row of rows) {
    // The hint counts ACTIVE rows matching the same filters, whatever the status filter says: a status can never
    // list ACTIVE, so the only useful reading is "these filters also cover N live handovers — return them first".
    if (row.status === 'ACTIVE') activeCandidates += 1;

    const account = accountByAssignment.get(row.id);
    let reason = null;
    if (row.status === 'ACTIVE' || row.status === 'DRAFT')
      reason = `Assignment is ${row.status} — ACTIVE and DRAFT assignments can never be purged`;
    else if (account) reason = `Account "${account}" is still bound to it (deleting would unbind a kept account)`;

    // A hard guardrail is reported as blocked, never as kept: the row could not be deleted whatever the keep-list says.
    if (reason) {
      blocked.push({ id: row.id, label: row.assignmentCode, status: row.status, reason });
      continue;
    }
    if (statuses && !statuses.includes(row.status)) continue;
    const protectedBy = keepReason(row, keepIndex);
    if (protectedBy) {
      kept.push({ id: row.id, label: row.assignmentCode, status: row.status, reason: protectedBy });
      continue;
    }
    candidates.push({ id: row.id, label: row.assignmentCode, status: row.status, at: row.returnedAt ?? row.assignedAt ?? row.createdAt });
  }
  candidates.sort((a, b) => a.at - b.at || a.label.localeCompare(b.label));
  blocked.sort((a, b) => a.label.localeCompare(b.label));
  kept.sort((a, b) => a.label.localeCompare(b.label));
  return { candidates, blocked, kept, activeCandidates };
}

/** Candidate / blocked split for `entity: 'assets'`. */
async function evaluateAssets(db, filter) {
  const and = [];
  if (filter.categoryId) {
    // The list's rule: a category means the category plus its direct children.
    const kids = await db.assetCategory.findMany({ where: { parentId: filter.categoryId }, select: { id: true } });
    and.push({ categoryId: { in: [filter.categoryId, ...kids.map((k) => k.id)] } });
  }
  if (filter.olderThan) and.push({ createdAt: { lt: new Date(filter.olderThan) } });
  if (filter.neverAssigned) and.push({ assignmentItems: { none: {} }, assignmentsAsPrimary: { none: {} } });

  const rows = await db.asset.findMany({
    where: { AND: and },
    select: { id: true, code: true, name: true, status: true, createdAt: true },
  });
  // Assets have no keep-list (there is no department/employee that belongs to an asset itself) and no ACTIVE
  // assignments of their own; the shared answer shape still carries the empty lists so one client reads both.
  if (!rows.length) return { candidates: [], blocked: [], kept: [], activeCandidates: 0 };

  const ids = rows.map((r) => r.id);
  const idSet = new Set(ids);
  const [activeItems, historyItems, primary, timeline, detailRefs, accounts, returned] = await Promise.all([
    db.assignmentItem.findMany({
      where: { assetId: { in: ids }, isActive: true },
      select: { assetId: true, assignment: { select: { assignmentCode: true } } },
    }),
    db.assignmentItem.findMany({
      where: { assetId: { in: ids } },
      select: { assetId: true, assignment: { select: { assignmentCode: true } } },
    }),
    db.assignment.findMany({ where: { assetId: { in: ids } }, select: { assetId: true, assignmentCode: true } }),
    db.assignmentTimelineEntry.findMany({
      where: { assetId: { in: ids } },
      select: { assetId: true, assignment: { select: { assignmentCode: true } } },
    }),
    db.phoneAssignmentDetail.findMany({
      where: {
        OR: [
          { sim1AssetId: { in: ids } },
          { sim2AssetId: { in: ids } },
          { chargerCableAssetId: { in: ids } },
          { chargerAdapterAssetId: { in: ids } },
        ],
      },
      select: {
        sim1AssetId: true, sim2AssetId: true, chargerCableAssetId: true, chargerAdapterAssetId: true,
        assignment: { select: { assignmentCode: true } },
      },
    }),
    db.account.findMany({ where: { assetId: { in: ids } }, select: { assetId: true, identifier: true } }),
    // A "kept return record": every asset the returned assignment describes (its primary asset and its items).
    db.assignment.findMany({
      where: { returnRecords: { some: {} }, OR: [{ assetId: { in: ids } }, { items: { some: { assetId: { in: ids } } } }] },
      select: { assignmentCode: true, assetId: true, items: { where: { assetId: { in: ids } }, select: { assetId: true } } },
    }),
  ]);

  const activeByAsset = new Map(activeItems.map((i) => [i.assetId, i.assignment.assignmentCode]));
  const historyByAsset = new Map();
  const remember = (assetId, code) => {
    if (idSet.has(assetId) && !historyByAsset.has(assetId)) historyByAsset.set(assetId, code);
  };
  for (const i of historyItems) remember(i.assetId, i.assignment.assignmentCode);
  for (const a of primary) remember(a.assetId, a.assignmentCode);
  for (const t of timeline) remember(t.assetId, t.assignment.assignmentCode);
  for (const d of detailRefs) {
    for (const key of ['sim1AssetId', 'sim2AssetId', 'chargerCableAssetId', 'chargerAdapterAssetId']) {
      if (d[key]) remember(d[key], d.assignment.assignmentCode);
    }
  }
  const returnByAsset = new Map();
  for (const a of returned) {
    for (const assetId of new Set([a.assetId, ...a.items.map((i) => i.assetId)])) {
      if (idSet.has(assetId)) returnByAsset.set(assetId, a.assignmentCode);
    }
  }
  const accountByAsset = new Map(accounts.map((a) => [a.assetId, a.identifier]));
  const statuses = filter.status?.length ? filter.status : null;

  const candidates = [];
  const blocked = [];
  for (const row of rows) {
    const activeCode = activeByAsset.get(row.id);
    const returnCode = returnByAsset.get(row.id);
    const historyCode = historyByAsset.get(row.id);
    const account = accountByAsset.get(row.id);
    let reason = null;
    if (activeCode) reason = `Asset is part of active assignment ${activeCode}; return it first`;
    else if (returnCode) reason = `Referenced by the return record of kept assignment ${returnCode}`;
    else if (historyCode) reason = `Asset has assignment history (${historyCode}) — deleting it would break a kept record`;
    else if (account) reason = `Kept account "${account}" is linked to it`;
    else if (!PURGABLE_ASSET_STATUSES.includes(row.status)) reason = `Asset status ${row.status} cannot be purged (only AVAILABLE / DISPOSED)`;

    const label = `${row.code} — ${row.name}`;
    if (reason) {
      blocked.push({ id: row.id, label, status: row.status, reason });
      continue;
    }
    if (statuses && !statuses.includes(row.status)) continue;
    candidates.push({ id: row.id, label, status: row.status, at: row.createdAt });
  }
  candidates.sort((a, b) => a.at - b.at || a.label.localeCompare(b.label));
  blocked.sort((a, b) => a.label.localeCompare(b.label));
  return { candidates, blocked, kept: [], activeCandidates: 0 };
}

/**
 * Candidate / blocked split for `entity: 'accounts'`. Both guardrails use the wording of POST /accounts/bulk/delete
 * word for word — the same two refusals guard both doors:
 *   held right now   Account.currentAssignmentId -> "assigned to <holder> — return the handover first"
 *   handover history PhoneAssignmentDetail.bitrixAccountId still names it (the FK is ON DELETE SET NULL, so deleting
 *                    would silently empty a returned handover) -> "used in a handover — set it inactive instead"
 * A blocked account is never deleted, never deactivated behind the caller's back, and always reported with its row.
 */
async function evaluateAccounts(db, filter) {
  const rows = await db.account.findMany({
    where: {
      ...(filter.kind && { kind: filter.kind }),
      ...(filter.isActive !== undefined && { isActive: filter.isActive }),
      ...(filter.olderThan && { createdAt: { lt: new Date(filter.olderThan) } }),
    },
    select: {
      id: true,
      identifier: true,
      kind: true,
      isActive: true,
      createdAt: true,
      currentAssignmentId: true,
      currentAssignment: { select: { employee: { select: { fullName: true } } } },
      _count: { select: { phoneAssignmentDetails: true } },
    },
  });

  const candidates = [];
  const blocked = [];
  for (const row of rows) {
    // The shared row shape carries `status`; an account has no status enum, so its KIND travels there (the UI
    // already knows how to draw a "Gmail" badge from it) and the active flag rides alongside.
    const state = { id: row.id, label: row.identifier, status: row.kind, kind: row.kind, isActive: row.isActive };
    if (row.currentAssignmentId) {
      const holder = row.currentAssignment?.employee?.fullName ?? 'an employee';
      blocked.push({ ...state, reason: `assigned to ${holder} — return the handover first` });
      continue;
    }
    if (row._count.phoneAssignmentDetails > 0) {
      blocked.push({ ...state, reason: 'used in a handover — set it inactive instead' });
      continue;
    }
    candidates.push({ ...state, at: row.createdAt });
  }
  candidates.sort((a, b) => a.at - b.at || a.label.localeCompare(b.label));
  blocked.sort((a, b) => a.label.localeCompare(b.label));
  return { candidates, blocked, kept: [], activeCandidates: 0 };
}

const evaluate = (db, entity, filter, keep) => {
  if (entity === 'assignments') return evaluateAssignments(db, filter, keep);
  if (entity === 'accounts') return evaluateAccounts(db, filter);
  return evaluateAssets(db, filter);
};

/** The audit `targetType` per entity — the shape stays the Phase 15 one, accounts included. */
const AUDIT_TARGET_TYPE = { assignments: 'Assignment', assets: 'Asset', accounts: 'Account' };

/** One audit row for the whole purge: the filter and the counts (never the ids of thousands of rows). */
function writeAudit(db, req, entity, filter, counts, keep) {
  return db.auditLog.create({
    data: {
      actorId: req.user?.id ?? null,
      action: 'admin.purge',
      targetType: AUDIT_TARGET_TYPE[entity],
      targetId: null,
      meta: { entity, filter, ...(keep ? { keep } : {}), ...counts },
      ip: req.ip,
    },
  });
}

/* ───────────────────────────── POST /admin/purge/preview ───────────────────────────── */

router.post(
  '/purge/preview',
  validate({ body: previewBody }),
  asyncHandler(async (req, res) => {
    const { entity, filter, keep } = req.body;
    const { candidates, blocked, kept, activeCandidates } = await evaluate(prisma, entity, filter, keep);
    res.json({
      data: {
        entity,
        willDelete: candidates.length,
        blockedTotal: blocked.length,
        blocked: blocked.slice(0, BLOCKED_LIMIT),
        keptTotal: kept.length,
        kept: kept.slice(0, KEPT_LIMIT),
        sample: candidates.slice(0, SAMPLE_LIMIT).map((c) => c.label),
        activeCandidates,
        // The UI owns the sentence; this is its translation key (bulk namespace) plus the count to interpolate.
        activeHint: { key: ACTIVE_HINT_KEY, params: { count: activeCandidates } },
      },
    });
  }),
);

/* ───────────────────────────── POST /admin/purge/apply ───────────────────────────── */

router.post(
  '/purge/apply',
  validate({ body: applyBody }),
  asyncHandler(async (req, res) => {
    const { entity, filter, keep } = req.body;

    const result = await prisma.$transaction(async (tx) => {
      const { candidates, blocked, kept } = await evaluate(tx, entity, filter, keep);
      const ids = candidates.map((c) => c.id);
      let deleted = 0;
      let photoPaths = [];

      if (ids.length) {
        if (entity === 'assignments') {
          photoPaths = (await tx.photo.findMany({ where: { assignmentId: { in: ids } }, select: { path: true } })).map((p) => p.path);
          // The two RESTRICT relations a purge has to clear first: the assignment's history rows.
          await tx.assignmentTimelineEntry.deleteMany({ where: { assignmentId: { in: ids } } });
          await tx.returnRecord.deleteMany({ where: { assignmentId: { in: ids } } }); // comparison fields cascade
          // Items, phone details and photos cascade from the assignment row.
          deleted = (await tx.assignment.deleteMany({ where: { id: { in: ids } } })).count;
        } else if (entity === 'accounts') {
          photoPaths = (await tx.photo.findMany({ where: { accountId: { in: ids } }, select: { path: true } })).map((p) => p.path);
          // Photos cascade from the account row. The two guardrails are re-applied in the DELETE itself: the history
          // FK is ON DELETE SET NULL, so an account bound between the read and the delete would silently lose its
          // handover instead of erroring — and this purge never deletes a row it reported as blocked.
          deleted = (
            await tx.account.deleteMany({
              where: { id: { in: ids }, currentAssignmentId: null, phoneAssignmentDetails: { none: {} } },
            })
          ).count;
        } else {
          photoPaths = (await tx.photo.findMany({ where: { assetId: { in: ids } }, select: { path: true } })).map((p) => p.path);
          // Custom values, the phone detail and the photos cascade from the asset row.
          deleted = (await tx.asset.deleteMany({ where: { id: { in: ids } } })).count;
        }
      }

      // A purge that removed nothing is not history worth logging (Phase 16): a filter that only hit kept rows
      // must leave the audit trail exactly as it was.
      if (deleted > 0) await writeAudit(tx, req, entity, filter, { deleted, blocked: blocked.length, kept: kept.length }, keep);
      return { deleted, blocked: blocked.length, kept: kept.length, photoPaths };
    }, TX_OPTS);

    await Promise.all(result.photoPaths.map((p) => removeFile(p))); // files never belong to the transaction
    res.json({ data: { entity, deleted: result.deleted, blocked: result.blocked, kept: result.kept } });
  }),
);

/* ───────────────────────────── Phase 23 BE-23B — Settings → Numbering ───────────────────────────── */

/**
 * docs/PHASE_23_CODE_SEQUENCES.md §2. One row per code prefix:
 *
 *   { prefix, next, lastUsed, items }
 *
 *   lastUsed  the highest number the database actually holds for the prefix (0 when it holds none)
 *   items     how many codes carry the prefix
 *   next      the number the next created code will take — read as the true nextval() (never consumed here),
 *             so a sequence that was never used answers 1 and the panel can never skip a number by looking
 *   order     every asset prefix alphabetically, then "A" (assignments) last — it numbers handovers, not assets
 *
 * The prefixes are the categories' `codePrefix` values (that is what asset codes are built from in
 * assets.routes.js / import.service.js / backupRestore.service.js) plus any prefix still present in an existing
 * Asset code — renaming a category leaves its old codes behind, and a prefix the panel could not see would be a
 * sequence the owner cannot advance. The one-letter assignment prefix "A" (contract §7.1) is added last.
 *
 * POST sets the sequence so that the *next* created code is exactly the number typed. `next` at or below
 * `lastUsed` is a 409 (that refusal is the duplicate this panel exists to prevent) whose details carry the
 * ceiling as `{ prefix, max, requested }`; an unknown prefix is a 404. Strictly ADMIN by the router-wide guard
 * above, and one audit row `numbering.update` carries the old and the new value.
 */

const ASSIGNMENT_CODE_PREFIX = 'A';
/** asset.service's sequence naming (asset_code_seq_phn); the assignment sequence keeps its own name. */
const SEQUENCE_FOR = (prefix) => (prefix === ASSIGNMENT_CODE_PREFIX ? 'assignment_code_seq' : `asset_code_seq_${prefix.toLowerCase()}`);

/** SQL for the highest trailing number of `column` — codes are "<PREFIX>-000123", and `.padStart(6)` never
 *  truncates, so only the trailing digits count. A code that does not end in digits adds no maximum. */
const highestCodeNumber = (column) => `COALESCE(MAX((substring(upper(${column}) from '([0-9]+)$'))::bigint), 0)::text`;

/** What a prefix holds right now: the highest code number in use and how many rows carry it. */
async function prefixUsage(prefix) {
  const [row] =
    prefix === ASSIGNMENT_CODE_PREFIX
      ? await prisma.$queryRawUnsafe(
          `SELECT COUNT(*)::int AS "items", ${highestCodeNumber('"assignmentCode"')} AS "lastUsed" FROM "Assignment" WHERE upper("assignmentCode") LIKE $1`,
          `${prefix}-%`,
        )
      : await prisma.$queryRawUnsafe(
          `SELECT COUNT(*)::int AS "items", ${highestCodeNumber('code')} AS "lastUsed" FROM "Asset" WHERE upper(code) LIKE $1`,
          `${prefix}-%`,
        );
  return { items: row.items, lastUsed: Number(row.lastUsed) };
}

/** The value the next nextval() will hand out, read WITHOUT consuming it (1 when the sequence does not exist). */
async function sequenceNext(seq) {
  const [state] = await prisma.$queryRawUnsafe('SELECT to_regclass($1) IS NOT NULL AS "exists"', `"${seq}"`);
  if (!state.exists) return 1;
  const [row] = await prisma.$queryRawUnsafe(`SELECT last_value::text AS "lastValue", is_called AS "isCalled" FROM "${seq}"`);
  const lastValue = Number(row.lastValue);
  // is_called = false means the sequence was just set and the next nextval() returns last_value itself.
  return row.isCalled ? lastValue + 1 : lastValue;
}

/**
 * Point a sequence at `next`, so the very next nextval() returns exactly it: setval(..., false) leaves the value
 * "not yet called". NOT bumpSequence() on purpose — that helper only advances (GREATEST) and leaves is_called =
 * true, i.e. it can only promise "the next value is min + 1", which cannot honour a number the owner typed when
 * the sequence already sits higher (a deleted asset leaves the sequence ahead of the codes in the table).
 */
async function setSequence(seq, next) {
  await prisma.$executeRawUnsafe(`CREATE SEQUENCE IF NOT EXISTS "${seq}" START 1`);
  await prisma.$queryRawUnsafe(`SELECT setval('"${seq}"', $1::bigint, false)`, next);
}

/** Every prefix the panel knows (and every prefix POST accepts): the categories', any prefix still in an Asset
 *  code, then "A". */
async function knownPrefixes() {
  const [categories, fromCodes] = await Promise.all([
    prisma.assetCategory.findMany({ select: { codePrefix: true } }),
    prisma.$queryRawUnsafe(
      `SELECT DISTINCT split_part(upper(code), '-', 1) AS "prefix" FROM "Asset" WHERE upper(code) ~ '^[A-Z]{2,5}-[0-9]+$'`,
    ),
  ]);
  const assets = [...new Set([...categories.map((c) => c.codePrefix), ...fromCodes.map((r) => r.prefix)])]
    // A category cannot declare the one-letter assignment prefix (2–5 letters are required); a legacy row that
    // does is shadowed by "A", whose sequence belongs to Assignment — numbering it as an asset prefix would lie.
    .filter((p) => p && p !== ASSIGNMENT_CODE_PREFIX)
    .sort();
  return [...assets, ASSIGNMENT_CODE_PREFIX];
}

/** One panel row. */
async function numberingRow(prefix) {
  const [usage, next] = await Promise.all([prefixUsage(prefix), sequenceNext(SEQUENCE_FOR(prefix))]);
  return { prefix, next, lastUsed: usage.lastUsed, items: usage.items };
}

const numberingParams = z.object({ prefix: z.string().trim().toUpperCase().min(1).max(16) });
/** `next` is the number itself (91 → the next ADP is ADP-000091), not an offset. A UI input may send "91". */
const numberingBody = z.object({ next: z.coerce.number().int().min(1).max(999999999) }).strict();

router.get(
  '/numbering',
  asyncHandler(async (req, res) => {
    const prefixes = await knownPrefixes();
    res.json({ data: await Promise.all(prefixes.map(numberingRow)) });
  }),
);

router.post(
  '/numbering/:prefix',
  validate({ params: numberingParams, body: numberingBody }),
  asyncHandler(async (req, res) => {
    const { prefix } = req.params;
    const { next } = req.body;

    if (!(await knownPrefixes()).includes(prefix)) throw notFound(`Code prefix "${prefix}"`);

    const seq = SEQUENCE_FOR(prefix);
    const before = await sequenceNext(seq);
    const { items, lastUsed } = await prefixUsage(prefix);

    // Never below a code that exists: reusing a number that is already on a printed sticker is the collision
    // this whole phase is about. The ceiling travels in details so the UI can print the server's number.
    if (next <= lastUsed) {
      const highest = `${prefix}-${String(lastUsed).padStart(6, '0')}`;
      throw conflict(
        `Cannot set the next ${prefix} to ${next}: the highest ${prefix} code in use is ${highest} — the next number must be above ${lastUsed}`,
        { prefix, max: lastUsed, requested: next },
      );
    }

    await setSequence(seq, next);
    await audit(req, 'numbering.update', 'CodeSequence', prefix, { prefix, old: before, new: next });
    res.json({ data: { prefix, next, lastUsed, items } });
  }),
);

module.exports = router;
