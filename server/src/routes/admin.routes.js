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
 */
const express = require('express');
const { z } = require('zod');
const prisma = require('../db');
const { asyncHandler, forbidden } = require('../utils/errors');
const { validate } = require('../middleware/validate');
const { removeFile } = require('../services/upload.service');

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
const SAMPLE_LIMIT = 10;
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

const previewBody = z.discriminatedUnion('entity', [
  z.object({ entity: z.literal('assignments'), filter: assignmentFilter.default({}) }).strict(),
  z.object({ entity: z.literal('assets'), filter: assetFilter.default({}) }).strict(),
]);

const applyBody = z.discriminatedUnion('entity', [
  z
    .object({
      entity: z.literal('assignments'),
      filter: assignmentFilter.default({}),
      confirm: z.literal('DELETE', { error: 'Type DELETE (exactly) to confirm a purge' }),
    })
    .strict(),
  z
    .object({
      entity: z.literal('assets'),
      filter: assetFilter.default({}),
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

/** Candidate / blocked split for `entity: 'assignments'`. `db` is prisma or the running transaction client. */
async function evaluateAssignments(db, filter) {
  const and = [];
  const older = assignmentOlderThanWhere(filter.olderThan);
  if (older) and.push(older);
  if (filter.roomId) and.push({ employee: { roomId: filter.roomId } });
  if (filter.departmentTeamId) and.push({ employee: { departmentTeamId: filter.departmentTeamId } });

  const [rows, boundAccounts] = await Promise.all([
    db.assignment.findMany({
      where: { AND: and },
      select: { id: true, assignmentCode: true, status: true, assignedAt: true, returnedAt: true, createdAt: true },
    }),
    db.account.findMany({ where: { currentAssignmentId: { not: null } }, select: { identifier: true, currentAssignmentId: true } }),
  ]);
  const accountByAssignment = new Map(boundAccounts.map((a) => [a.currentAssignmentId, a.identifier]));
  const statuses = filter.status?.length ? filter.status : null;

  const candidates = [];
  const blocked = [];
  for (const row of rows) {
    const account = accountByAssignment.get(row.id);
    let reason = null;
    if (row.status === 'ACTIVE' || row.status === 'DRAFT')
      reason = `Assignment is ${row.status} — ACTIVE and DRAFT assignments can never be purged`;
    else if (account) reason = `Account "${account}" is still bound to it (deleting would unbind a kept account)`;

    if (reason) {
      blocked.push({ id: row.id, label: row.assignmentCode, status: row.status, reason });
      continue;
    }
    if (statuses && !statuses.includes(row.status)) continue;
    candidates.push({ id: row.id, label: row.assignmentCode, status: row.status, at: row.returnedAt ?? row.assignedAt ?? row.createdAt });
  }
  candidates.sort((a, b) => a.at - b.at || a.label.localeCompare(b.label));
  blocked.sort((a, b) => a.label.localeCompare(b.label));
  return { candidates, blocked };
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
  if (!rows.length) return { candidates: [], blocked: [] };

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
  return { candidates, blocked };
}

const evaluate = (db, entity, filter) => (entity === 'assignments' ? evaluateAssignments(db, filter) : evaluateAssets(db, filter));

/** One audit row for the whole purge: the filter and the counts (never the ids of thousands of rows). */
function writeAudit(db, req, entity, filter, deleted, blocked) {
  return db.auditLog.create({
    data: {
      actorId: req.user?.id ?? null,
      action: 'admin.purge',
      targetType: entity === 'assignments' ? 'Assignment' : 'Asset',
      targetId: null,
      meta: { entity, filter, deleted, blocked },
      ip: req.ip,
    },
  });
}

/* ───────────────────────────── POST /admin/purge/preview ───────────────────────────── */

router.post(
  '/purge/preview',
  validate({ body: previewBody }),
  asyncHandler(async (req, res) => {
    const { entity, filter } = req.body;
    const { candidates, blocked } = await evaluate(prisma, entity, filter);
    res.json({
      data: {
        entity,
        willDelete: candidates.length,
        blockedTotal: blocked.length,
        blocked: blocked.slice(0, BLOCKED_LIMIT),
        sample: candidates.slice(0, SAMPLE_LIMIT).map((c) => c.label),
      },
    });
  }),
);

/* ───────────────────────────── POST /admin/purge/apply ───────────────────────────── */

router.post(
  '/purge/apply',
  validate({ body: applyBody }),
  asyncHandler(async (req, res) => {
    const { entity, filter } = req.body;

    const result = await prisma.$transaction(async (tx) => {
      const { candidates, blocked } = await evaluate(tx, entity, filter);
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
        } else {
          photoPaths = (await tx.photo.findMany({ where: { assetId: { in: ids } }, select: { path: true } })).map((p) => p.path);
          // Custom values, the phone detail and the photos cascade from the asset row.
          deleted = (await tx.asset.deleteMany({ where: { id: { in: ids } } })).count;
        }
      }

      await writeAudit(tx, req, entity, filter, deleted, blocked.length);
      return { deleted, blocked: blocked.length, photoPaths };
    }, TX_OPTS);

    await Promise.all(result.photoPaths.map((p) => removeFile(p))); // files never belong to the transaction
    res.json({ data: { entity, deleted: result.deleted, blocked: result.blocked } });
  }),
);

module.exports = router;
