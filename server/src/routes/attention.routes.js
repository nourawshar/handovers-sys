'use strict';
/**
 * Phase 15 BE-W (docs/PHASE_15_OPERATIONS.md §5) — GET /attention
 *
 * The dashboard's "Needs attention" block in one request: five groups, each `{ count, items }` where `count`
 * is the whole number of offenders and `items` the first 5 (worst first) as `{ id, label, href, meta }`.
 *   overdueReturns  ACTIVE assignments whose expectedReturnAt is before today            (assignment room scope)
 *   staleBackups    ACTIVE phone assignments with a WhatsApp number whose wa1BackupDate is null or older
 *                   than 7 days                                                          (assignment room scope)
 *   unreturnedOpen  items still OPEN from RETURNED assignments — the derivation is return.service.getUnreturned(),
 *                   reused, never re-implemented                                         (assignment room scope)
 *   poorCondition   assets in POOR / DAMAGED that are not DISPOSED                       (asset room scope)
 *   missingPhotos   ASSIGNED assets with zero photos (the asset's own photo relation: gallery photos and the
 *                   per-asset handover photos)                                          (asset room scope)
 *
 * The room scopes are the ones of the detail routes: assignments follow assignment.service.assignmentScopeWhere
 * (seat room, else employee room), assets follow the asset detail rule (in the caller's room or held by an
 * employee of it) — TEAM_LEADER own room, CALL_CENTER_MANAGER every CALLCENTER room, ADMIN / MANAGER everything.
 *
 * `meta` is per group (documented in each group below) and only carries facts the UI formats itself — labels and
 * dates are never baked into translated text here.
 */
const express = require('express');
const prisma = require('../db');
const { asyncHandler } = require('../utils/errors');
const { requireCapability, roomScope } = require('../middleware/rbac');
const { assignmentScopeWhere } = require('../services/assignment.service');
const { getUnreturned } = require('../services/return.service');

const router = express.Router();
/** Everyone signed in reads the panel: `inventory:read` covers exactly the four roles that also hold
 *  assignments:read / people:read. */
const read = requireCapability('inventory:read');

/** How many items each group returns (spec §5: "the first 5"). */
const ITEM_LIMIT = 5;
/** A WhatsApp backup older than this many days is stale (spec §5). */
const BACKUP_STALE_DAYS = 7;

/** Today at 00:00 in the server's timezone — "expectedReturnAt < today" means the expected day has passed. */
function startOfToday() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
}

/** Now minus `days` days. */
function daysAgo(days) {
  const d = new Date();
  d.setDate(d.getDate() - days);
  return d;
}

/** `{ AND: [{ field: { not: null } }, { NOT: { field: '' } }] }` — the field holds a non-empty value. */
const hasText = (field) => ({ AND: [{ [field]: { not: null } }, { NOT: { [field]: '' } }] });

/** Asset visibility for a scoped user — the rule of GET /assets/:id (assets.routes.js scopeWhere), kept local
 *  like scan.routes.js and photos.routes.js do so the four stay in step. */
function assetScopeWhere(scope) {
  if (!scope) return {};
  return scope.allCallCenter
    ? { OR: [{ room: { teamType: 'CALLCENTER' } }, { currentHolder: { room: { teamType: 'CALLCENTER' } } }] }
    : { OR: [{ roomId: scope.roomId }, { currentHolder: { roomId: scope.roomId } }] };
}

/** An item of an asset-scoped group: meta = { condition, room, holder } (condition only for poorCondition). */
const assetItem = (hrefOf) => (a, extra = {}) => ({
  id: a.id,
  label: `${a.code} — ${a.name}`,
  href: hrefOf(a),
  meta: { room: a.room?.code ?? null, holder: a.currentHolder?.fullName ?? null, ...extra },
});

/** An item of an assignment-scoped group: the code plus the employee is what the operator scans for. */
const assignmentItem = (a, meta) => ({
  id: a.id,
  label: `${a.assignmentCode} — ${a.employee.fullName}`,
  href: `/assignments/${a.id}`,
  meta: { assignmentCode: a.assignmentCode, employee: a.employee.fullName, ...meta },
});

/* ───────────────────────────── the five groups ───────────────────────────── */

/** ACTIVE assignments whose expected return date has passed. Worst first = the longest overdue. */
async function overdueReturns(scope) {
  const where = { AND: [assignmentScopeWhere(scope), { status: 'ACTIVE' }, { expectedReturnAt: { lt: startOfToday() } }] };
  const [count, rows] = await Promise.all([
    prisma.assignment.count({ where }),
    prisma.assignment.findMany({
      where,
      orderBy: [{ expectedReturnAt: 'asc' }, { id: 'asc' }],
      take: ITEM_LIMIT,
      select: { id: true, assignmentCode: true, expectedReturnAt: true, employee: { select: { fullName: true } } },
    }),
  ]);
  const items = rows.map((a) => assignmentItem(a, { expectedReturnAt: a.expectedReturnAt }));
  return { count, items };
}

/** ACTIVE phone assignments that carry a WhatsApp number but whose WhatsApp 1 backup is missing (null) or
 *  older than 7 days. Worst first = never backed up, then the oldest backup date. */
async function staleBackups(scope) {
  const where = {
    AND: [
      assignmentScopeWhere(scope),
      { status: 'ACTIVE' },
      {
        phoneDetail: {
          AND: [
            { OR: [{ wa1BackupDate: null }, { wa1BackupDate: { lt: daysAgo(BACKUP_STALE_DAYS) } }] },
            // "while a WhatsApp number exists": the WhatsApp 1 number, or the SIM 1 number it is the single source of.
            { OR: [hasText('wa1PhoneNumber'), hasText('sim1Number')] },
          ],
        },
      },
    ],
  };
  const [count, rows] = await Promise.all([
    prisma.assignment.count({ where }),
    prisma.assignment.findMany({
      where,
      orderBy: [{ phoneDetail: { wa1BackupDate: { sort: 'asc', nulls: 'first' } } }, { id: 'asc' }],
      take: ITEM_LIMIT,
      select: {
        id: true,
        assignmentCode: true,
        employee: { select: { fullName: true } },
        phoneDetail: { select: { wa1BackupDate: true, wa1PhoneNumber: true, sim1Number: true } },
      },
    }),
  ]);
  const items = rows.map((a) =>
    assignmentItem(a, {
      wa1BackupDate: a.phoneDetail?.wa1BackupDate ?? null,
      wa1PhoneNumber: a.phoneDetail?.wa1PhoneNumber ?? a.phoneDetail?.sim1Number ?? null,
    }),
  );
  return { count, items };
}

/**
 * Items still owed (OPEN) from RETURNED assignments. The derivation is getUnreturned() — the one the return record
 * and the /unreturned endpoints use — called once for every returned assignment in scope (it is batched: three
 * query rounds however many rows are asked for). Worst first = the oldest return first (longest owed).
 */
async function unreturnedOpen(scope) {
  const returned = await prisma.assignment.findMany({
    where: { AND: [assignmentScopeWhere(scope), { status: 'RETURNED' }] },
    orderBy: [{ returnedAt: 'asc' }, { id: 'asc' }],
    select: { id: true, assignmentCode: true, employee: { select: { fullName: true } } },
  });
  const unreturned = await getUnreturned(returned.map((a) => a.id));
  const open = [];
  for (const a of returned) {
    for (const entry of unreturned.get(a.id) ?? []) {
      if (entry.status === 'OPEN') open.push({ a, entry });
    }
  }
  const items = open.slice(0, ITEM_LIMIT).map(({ a, entry }) => ({
    // An owed item is an asset or an account — one of the two ids is always set (getUnreturned guarantees it).
    id: entry.assetId ?? entry.accountId,
    label: `${entry.code ?? entry.name} — ${a.assignmentCode}`,
    // Owed items are settled on the return record of their assignment.
    href: `/assignments/${a.id}/return-record`,
    meta: {
      assignmentCode: a.assignmentCode,
      employee: a.employee.fullName,
      kind: entry.kind,
      role: entry.role,
      code: entry.code,
      name: entry.name,
    },
  }));
  return { count: open.length, items };
}

/** Assets in POOR / DAMAGED that are not written off. Worst first = DAMAGED before POOR (the enum order), then code. */
async function poorCondition(scope) {
  const where = { AND: [assetScopeWhere(scope), { condition: { in: ['POOR', 'DAMAGED'] } }, { status: { not: 'DISPOSED' } }] };
  const [count, rows] = await Promise.all([
    prisma.asset.count({ where }),
    prisma.asset.findMany({
      where,
      orderBy: [{ condition: 'desc' }, { code: 'asc' }, { id: 'asc' }],
      take: ITEM_LIMIT,
      select: {
        id: true, code: true, name: true, condition: true,
        room: { select: { code: true } },
        currentHolder: { select: { fullName: true } },
      },
    }),
  ]);
  const item = assetItem((a) => `/assets/${a.id}`);
  return { count, items: rows.map((a) => item(a, { condition: a.condition })) };
}

/** ASSIGNED assets that have no photo at all — a handover nothing documents. */
async function missingPhotos(scope) {
  const where = { AND: [assetScopeWhere(scope), { status: 'ASSIGNED' }, { photos: { none: {} } }] };
  const [count, rows] = await Promise.all([
    prisma.asset.count({ where }),
    prisma.asset.findMany({
      where,
      orderBy: [{ code: 'asc' }, { id: 'asc' }],
      take: ITEM_LIMIT,
      select: {
        id: true, code: true, name: true,
        room: { select: { code: true } },
        currentHolder: { select: { fullName: true } },
      },
    }),
  ]);
  const item = assetItem((a) => `/assets/${a.id}`);
  return { count, items: rows.map((a) => item(a)) };
}

// GET /api/v1/attention
router.get(
  '/',
  read,
  asyncHandler(async (req, res) => {
    const scope = roomScope(req.user);
    const [overdue, stale, unreturned, poor, missing] = await Promise.all([
      overdueReturns(scope),
      staleBackups(scope),
      unreturnedOpen(scope),
      poorCondition(scope),
      missingPhotos(scope),
    ]);
    res.json({
      data: {
        overdueReturns: overdue,
        staleBackups: stale,
        unreturnedOpen: unreturned,
        poorCondition: poor,
        missingPhotos: missing,
      },
      generatedAt: new Date().toISOString(),
    });
  }),
);

module.exports = router;
