'use strict';
const express = require('express');
const { z } = require('zod');
const prisma = require('../db');
const { asyncHandler, notFound, badRequest, conflict, forbidden, keyed } = require('../utils/errors');
const { ERROR_KEYS: K } = require('../utils/errorKeys');
const { validate } = require('../middleware/validate');
const { requireCapability, roomScope } = require('../middleware/rbac');
const { paginationQuery, paginate, pageMeta } = require('../utils/pagination');
const { audit } = require('../services/audit.service');
const { upload, persistImages, removeFile } = require('../services/upload.service');
const svc = require('../services/assignment.service');
const { getUnreturned, loadAssignment, applyReturn, assertReturnable } = require('../services/return.service');

const router = express.Router();
const read = requireCapability('assignments:read');
const write = requireCapability('assignments:write'); // Admin only

const idParams = z.object({ id: z.uuid() });
const assignmentType = z.enum(['PHONE', 'LAPTOP', 'PRINTER', 'SIM', 'GENERAL', 'COMPUTERS', 'MONITORS', 'MOUSE', 'KEYBOARDS', 'HEADPHONES']);
const genericType = z.enum(['LAPTOP', 'PRINTER', 'SIM', 'GENERAL', 'COMPUTERS', 'MONITORS', 'MOUSE', 'KEYBOARDS', 'HEADPHONES']); // PHONE goes through /phone
const assignmentStatus = z.enum(['DRAFT', 'ACTIVE', 'RETURNED', 'CLOSED']);
const condition = z.enum(['NEW', 'GOOD', 'FAIR', 'POOR', 'DAMAGED', 'DISPOSED']);
const waVariant = z.enum(['BUSINESS', 'NORMAL']);
/** Accepts YYYY-MM-DD or full ISO datetime (contract §7.6 uses date-only). */
const dateish = z.string().refine((v) => !Number.isNaN(Date.parse(v)), 'Invalid date');
/** CHANGE 4 — manual work-identity input (create/upsert on-the-fly). */
const workIdentityInput = z.object({
  name: z.string().trim().min(1).max(100),
  departmentTeamId: z.uuid().nullish(),
  roomId: z.uuid().nullish(),
});

/** TEAM_LEADER must only reach assignments whose room they manage (fail closed when unscoped).
 *  CALL_CENTER_MANAGER reaches assignments in any CALLCENTER room. An assignment's room is its work
 *  identity's (seat) room, else the employee's room — one rule, shared with the detail guard and the
 *  photo guard through assignment.service. */
const scoped = svc.assignmentScopeWhere;

/** Full hydrated assignment for detail + TEAM_LEADER / CALL_CENTER_MANAGER room guard.
 *  The guard is part of the query (same `scoped()` as the list), so a list row is always openable. */
async function loadScoped(id, req, include) {
  const assignment = await prisma.assignment.findFirst({ where: { AND: [{ id }, scoped(roomScope(req.user))] }, include });
  if (!assignment) throw keyed.notFound(K.assignmentNotFound);
  return assignment;
}

/** The employee of an assignment (R3): identity + department and room, which the handover form prints.
 *  presentAssignment() reshapes `departmentTeam` into `department`. */
const employeeSelect = {
  id: true,
  fullName: true,
  departmentTeam: { select: { id: true, name: true } },
  room: { select: { id: true, code: true } },
};

/** An item's asset (R3): everything the handover form prints per item — identity, serial number, quantity, notes,
 *  category, room, phone data. The category's custom columns are loaded separately for ALL items at once
 *  (svc.customFieldsByAsset), `categoryId` / `category.parentId` only tell which of them apply.
 *  `photos` = the asset's OWN gallery only (`assignmentId` null): a photo taken for an assignment (Phase 8 R5) may
 *  carry the asset's id too, but it belongs to that assignment's `photos`, not to the asset's gallery. */
const itemAssetSelect = {
  id: true,
  code: true,
  name: true,
  serialNumber: true,
  qty: true,
  notes: true,
  categoryId: true,
  category: { select: { id: true, name: true, parentId: true } },
  room: { select: { id: true, code: true } },
  phoneDetail: { select: { imei: true, make: true, model: true, color: true, storage: true } },
  photos: { where: { assignmentId: null }, orderBy: { createdAt: 'asc' }, select: { id: true, type: true } },
};

/** An assignment's OWN photos (R5): `assetId` says which item a photo shows (null = the whole handover),
 *  `context` whether it was taken at HANDOVER or at RETURN. */
const assignmentPhotoSelect = { id: true, type: true, context: true, assetId: true, fileName: true, mimeType: true, sizeBytes: true, createdAt: true };

/** Photo URL = the existing photo file endpoint. */
const photoUrl = (p) => `/api/v1/photos/${p.id}/file`;

/** items[].asset in the shape the handover form / detail page consume (R3):
 *  { id, code, name, serialNumber, qty, notes, category:{id,name}, room:{id,code}|null,
 *    phone:{imei,make,model,color,storage}|null, customFields:[{key,label,type,value}], photos:[{id,type,url}] } */
function shapeItemAsset(asset, customFields) {
  return {
    id: asset.id,
    code: asset.code,
    name: asset.name,
    serialNumber: asset.serialNumber,
    qty: asset.qty,
    notes: asset.notes,
    category: asset.category ? { id: asset.category.id, name: asset.category.name } : null,
    room: asset.room ?? null,
    phone: asset.phoneDetail ?? null,
    customFields,
    photos: (asset.photos ?? []).map((p) => ({ ...p, url: photoUrl(p) })),
  };
}

/** A loaded assignment (detailInclude / phoneDetailInclude) → the response body of the detail and of every create
 *  endpoint: `employee` gains `department` + `room`, every item's asset is enriched (custom fields of ALL items are
 *  read in a single query), `photos` = this assignment's own photos with their url. Existing fields are kept. */
async function presentAssignment(assignment) {
  const items = assignment.items ?? [];
  const customFields = await svc.customFieldsByAsset(items.map((it) => it.asset));
  const { employee } = assignment;
  return {
    ...assignment,
    employee: employee && { id: employee.id, fullName: employee.fullName, department: employee.departmentTeam ?? null, room: employee.room ?? null },
    items: items.map((it) => ({ ...it, asset: it.asset ? shapeItemAsset(it.asset, customFields.get(it.asset.id) ?? []) : it.asset })),
    photos: (assignment.photos ?? []).map((p) => ({ ...p, url: photoUrl(p) })),
  };
}

/** Print order of an assignment's items (R3 handover form, one block per item): the main asset first, then SIM 1,
 *  SIM 2, charger cable, charger adapter (= the AssignmentItemRole enum order), then the bundled accessories by code. */
const itemOrder = [{ role: 'asc' }, { asset: { code: 'asc' } }];

const detailInclude = {
  employee: { select: employeeSelect },
  workIdentity: { select: { id: true, name: true, roomId: true } },
  asset: { select: { id: true, code: true, name: true } },
  items: {
    orderBy: itemOrder,
    include: {
      asset: { select: itemAssetSelect },
    },
  },
  phoneDetail: {
    include: {
      bitrixAccount: { select: { id: true, identifier: true, email: true } },
      // Phase 27 BE-27: the linked backup Gmails beside the wa1/wa2BackupEmail text columns.
      wa1BackupAccount: { select: { id: true, identifier: true, email: true } },
      wa2BackupAccount: { select: { id: true, identifier: true, email: true } },
      chargerCableAsset: { select: { id: true, code: true, name: true } },
      chargerAdapterAsset: { select: { id: true, code: true, name: true } },
    },
  },
  photos: { orderBy: { createdAt: 'asc' }, select: assignmentPhotoSelect },
  timelineEntries: { orderBy: { createdAt: 'desc' }, take: 20, select: { id: true, eventType: true, snapshot: true, createdAt: true, createdBy: { select: { id: true, fullName: true } } } },
  // Return records with their discrepancy fields (BE-2): the discrepancy is surfaced
  // here — the comparison that the return flow produced — alongside the assignment view.
  returnRecords: {
    orderBy: { returnedAt: 'desc' },
    include: {
      comparisonFields: {
        where: { isDiscrepancy: true },
        select: { fieldKey: true, label: true, valueAtHandover: true, valueAtReturn: true, severity: true, isDiscrepancy: true },
      },
    },
  },
};

/** Phone-detail include: items carry conditionAtHandover + returnCondition (drawer needs them). */
const phoneDetailInclude = {
  employee: { select: employeeSelect },
  workIdentity: { select: { id: true, name: true, roomId: true } },
  asset: { select: { id: true, code: true, name: true } },
  items: {
    orderBy: itemOrder,
    select: {
      id: true,
      assetId: true,
      role: true,
      isActive: true,
      asset: { select: itemAssetSelect },
      conditionAtHandover: true,
      returnCondition: true,
    },
  },
  phoneDetail: {
    include: {
      bitrixAccount: { select: { id: true, identifier: true, email: true } },
      // Phase 27 BE-27: the linked backup Gmails beside the wa1/wa2BackupEmail text columns.
      wa1BackupAccount: { select: { id: true, identifier: true, email: true } },
      wa2BackupAccount: { select: { id: true, identifier: true, email: true } },
      chargerCableAsset: { select: { id: true, code: true, name: true } },
      chargerAdapterAsset: { select: { id: true, code: true, name: true } },
    },
  },
  photos: { orderBy: { createdAt: 'asc' }, select: assignmentPhotoSelect },
  timelineEntries: { orderBy: { createdAt: 'desc' }, take: 20, select: { id: true, eventType: true, snapshot: true, createdAt: true, createdBy: { select: { id: true, fullName: true } } } },
  returnRecords: {
    orderBy: { returnedAt: 'desc' },
    include: {
      comparisonFields: {
        where: { isDiscrepancy: true },
        select: { fieldKey: true, label: true, valueAtHandover: true, valueAtReturn: true, severity: true, isDiscrepancy: true },
      },
    },
  },
};

/**
 * Phase 9 / P2 — `sort` + `order` on the list. The key is whitelisted (an unknown one is a 400 VALIDATION_ERROR that
 * names the allowed keys). Default = newest first (assignedAt desc), as before.
 */
const SORT_KEYS = ['assignedAt', 'assignmentCode', 'status', 'type', 'employee'];
const sortQuery = {
  sort: z.enum(SORT_KEYS, { error: `Unknown sort key. Allowed: ${SORT_KEYS.join(', ')}` }).default('assignedAt'),
  order: z.enum(['asc', 'desc'], { error: 'Invalid order. Allowed: asc, desc' }).default('desc'),
};

/** Newest first: the date the assignment was handed over, a DRAFT (no assignedAt yet) after all the others, then creation. */
const NEWEST_FIRST = [{ assignedAt: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }];

/**
 * Prisma orderBy for a sort key: the key itself, then newest first inside equal values and ALWAYS `id` last, so rows
 * with equal values page deterministically. `employee` sorts by the employee's full name through the relation;
 * `status` and `type` follow the enum's declaration order — the order PostgreSQL gives an enum column. A DRAFT has no
 * assignedAt: it sorts after the dated rows either way.
 */
const orderByFor = (sort, dir) => [
  ...{
    assignedAt: [{ assignedAt: { sort: dir, nulls: 'last' } }, { createdAt: dir }],
    assignmentCode: [{ assignmentCode: dir }],
    status: [{ status: dir }, ...NEWEST_FIRST],
    type: [{ type: dir }, ...NEWEST_FIRST],
    employee: [{ employee: { fullName: dir } }, ...NEWEST_FIRST],
  }[sort],
  { id: 'asc' },
];

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 24 * 3600 * 1000;
const dateFilter = z.string().trim().refine((v) => !Number.isNaN(Date.parse(v)), 'Invalid date');

/** `assignedAt` range of the `assignedFrom` / `assignedTo` filters. `assignedFrom` is an inclusive lower bound. A
 *  date-only `assignedTo` ("2026-11-21") parses as 00:00 UTC and would silently drop that whole day, so it means
 *  "through the end of that day (UTC)" — the audit-logs `to` rule (QA F-17); a full timestamp stays an inclusive bound.
 *  An assignment without assignedAt (a DRAFT) is in no range. */
function assignedAtRange({ assignedFrom, assignedTo }) {
  const range = {};
  if (assignedFrom) range.gte = new Date(assignedFrom);
  if (assignedTo) {
    const d = new Date(assignedTo);
    if (DATE_ONLY.test(assignedTo)) range.lt = new Date(d.getTime() + DAY_MS);
    else range.lte = d;
  }
  return Object.keys(range).length ? { assignedAt: range } : null;
}

/** `assignedBefore` — strictly before that instant (exclusive, unlike assignedTo's inclusive end-of-day). Date-only
 *  "2026-11-21" means before that day began (00:00 UTC). A DRAFT (no assignedAt) is in no range, as above. */
function assignedBeforeWhere(value) {
  return { assignedAt: { lt: new Date(value) } };
}

/* ── Phase 20 BE-20B — the filters behind the dashboard's "see all" links (docs/PHASE_20_DASHBOARD.md §2) ──
 * overdue=1, waBackupStale=1 and unreturned=1 are the three assignment groups of GET /attention, asked of the list
 * instead of the panel: same rules (startOfToday / 7-day backup window / getUnreturned), same room scope. */

/** How many whole days a WhatsApp backup may age before it counts as stale — the /attention rule. */
const BACKUP_STALE_DAYS = 7;

/** Today at 00:00 in the server's timezone — "expectedReturnAt < today" means the expected day has passed. The same
 *  "today" GET /attention uses for its overdue group (attention.routes.js startOfToday). */
function startOfToday() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
}

/** `{ AND: [{ field: { not: null } }, { NOT: { field: '' } }] }` — the field holds a non-empty value. */
const hasText = (field) => ({ AND: [{ [field]: { not: null } }, { NOT: { [field]: '' } }] });

/** ACTIVE phone assignments that carry a WhatsApp number whose WhatsApp 1 backup is missing (null) or older than 7
 *  days — the /attention staleBackups rule. "Carries a WhatsApp number" = its WhatsApp 1 number, or the SIM 1 number
 *  that number is the single source of (SIM_WHATSAPP_CORRECTIONS_PLAN).
 *  The window is whole days, like the dashboard's own `daysSince`: a backup dated 7 days ago is still in the window,
 *  8 days ago is stale, and never having backed up at all (null) is always stale. Comparing against the start of the
 *  day 7 days back keeps that boundary independent of the time of day the list is opened. */
const waBackupStaleWhere = () => ({
  status: 'ACTIVE',
  phoneDetail: {
    AND: [
      { OR: [{ wa1BackupDate: null }, { wa1BackupDate: { lt: new Date(startOfToday().getTime() - BACKUP_STALE_DAYS * DAY_MS) } }] },
      { OR: [hasText('wa1PhoneNumber'), hasText('sim1Number')] },
    ],
  },
});

/** A boolean query flag. The dashboard links send `=1`; `true` / `0` / `false` are accepted too, anything else is a
 *  400 VALIDATION_ERROR (like every other query value). */
const flagQuery = z
  .enum(['1', '0', 'true', 'false'], { error: 'Expected 1 or 0 (or true / false)' })
  .transform((v) => v === '1' || v === 'true');

/** `unreturned=1` — RETURNED assignments that still owe at least one item. An assignment owes an item when
 *  return.service.getUnreturned() (THE derivation: an asset the employee never handed back, or an account still bound
 *  to the assignment) lists it as OPEN. That rule spans three queries over other tables, so it is not restated as a
 *  `where`: the derivation is reused, once, on the ids the caller's other filters leave (it is batched, no N+1). */
async function unreturnedOpenIds(and) {
  const candidates = await prisma.assignment.findMany({ where: { AND: [...and, { status: 'RETURNED' }] }, select: { id: true } });
  if (!candidates.length) return [];
  const unreturned = await getUnreturned(candidates.map((r) => r.id));
  return candidates.filter((r) => (unreturned.get(r.id) ?? []).some((e) => e.status === 'OPEN')).map((r) => r.id);
}

const listQuery = z.object({
  ...paginationQuery,
  type: assignmentType.optional(),
  status: assignmentStatus.optional(),
  employeeId: z.uuid().optional(),
  workIdentityId: z.uuid().optional(),
  roomId: z.uuid().optional(),
  /** Phase 16 — the employee's OWN department (the seat's department is not consulted: the filter answers
   *  "what does this department hold", and the department on a row is the employee's). */
  departmentTeamId: z.uuid().optional(),
  q: z.string().trim().max(100).optional(),
  /** Handed over on or after this date / through the end of this date (YYYY-MM-DD, or a full ISO timestamp). */
  assignedFrom: dateFilter.optional(),
  assignedTo: dateFilter.optional(),
  /** Handed over strictly before this date (YYYY-MM-DD = before that day, UTC) — the exclusive twin of assignedTo. */
  assignedBefore: dateFilter.optional(),
  /** Phase 20 BE-20B — the dashboard's three assignment groups, as list filters (all combine with everything above). */
  overdue: flagQuery.optional(),
  waBackupStale: flagQuery.optional(),
  unreturned: flagQuery.optional(),
  ...sortQuery,
});

/** What the list needs of an assignment's return (Phase 9 P5a): its latest ReturnRecord — when it was made and whether
 *  one of its comparison fields is a discrepancy (one is enough, so at most one is read per record). A nested read, so
 *  it is batched for the whole page by Prisma — one query, not one per row. */
const returnSummarySelect = {
  orderBy: [{ returnedAt: 'desc' }, { id: 'asc' }],
  take: 1, // one return per assignment; the newest if a legacy row ever says otherwise
  select: { returnedAt: true, comparisonFields: { where: { isDiscrepancy: true }, select: { id: true }, take: 1 } },
};

/**
 * The list rows with `returnRecord: { returnedAt, hasDiscrepancies, unreturnedOpen } | null` (Phase 9 P5a) in place of
 * the raw `returnRecords` that returnSummarySelect read: null for an assignment that was never returned; otherwise when
 * its latest return was made, whether that return shows a discrepancy, and how many of the items that did not come
 * back are still OPEN — getUnreturned(), THE derivation, asked once for all the returned rows of the page.
 */
async function withReturnRecord(rows) {
  const owed = await getUnreturned(rows.filter((r) => r.returnRecords.length).map((r) => r.id));
  return rows.map(({ returnRecords: [record], ...row }) => ({
    ...row,
    returnRecord: record
      ? {
          returnedAt: record.returnedAt,
          hasDiscrepancies: record.comparisonFields.length > 0,
          unreturnedOpen: (owed.get(row.id) ?? []).filter((e) => e.status === 'OPEN').length,
        }
      : null,
  }));
}

/** Phase 16 — a list row's employee carries `department {id,name}` (the employee's own department), the same shape the
 *  detail returns (`presentAssignment`), so the UI can show / filter it without a second request. */
function withDepartment(row) {
  const { employee, ...rest } = row;
  if (!employee) return row;
  const { departmentTeam, ...who } = employee;
  return { ...rest, employee: { ...who, department: departmentTeam ?? null } };
}

// GET /api/v1/assignments — list/filter (paginated, contract §7.1)
router.get(
  '/',
  read,
  validate({ query: listQuery }),
  asyncHandler(async (req, res) => {
    const f = req.validQuery;
    const scope = roomScope(req.user);
    const and = [scoped(scope)];
    if (f.type) and.push({ type: f.type });
    if (f.status) and.push({ status: f.status });
    if (f.employeeId) and.push({ employeeId: f.employeeId });
    if (f.workIdentityId) and.push({ workIdentityId: f.workIdentityId });
    if (f.roomId) and.push(svc.assignmentRoomWhere({ id: f.roomId })); // same seat-else-employee rule as the scope
    if (f.departmentTeamId) and.push({ employee: { departmentTeamId: f.departmentTeamId } }); // the employee's OWN department
    const assignedAt = assignedAtRange(f);
    if (assignedAt) and.push(assignedAt);
    if (f.assignedBefore) and.push(assignedBeforeWhere(f.assignedBefore));
    if (f.q)
      and.push({
        OR: [
          { assignmentCode: { contains: f.q, mode: 'insensitive' } },
          { asset: { code: { contains: f.q, mode: 'insensitive' } } },
          { asset: { name: { contains: f.q, mode: 'insensitive' } } },
          { asset: { phoneDetail: { imei: { contains: f.q } } } },
          { phoneDetail: { sim1Number: { contains: f.q } } },
          { phoneDetail: { sim2Number: { contains: f.q } } },
          { employee: { fullName: { contains: f.q, mode: 'insensitive' } } },
          { workIdentity: { name: { contains: f.q, mode: 'insensitive' } } },
        ],
      });
    // Phase 20 BE-20B — the dashboard's "see all" links land here, actually filtered. overdue and waBackupStale are
    // plain `where` clauses; unreturned asks the derivation which of the rows left so far still owe an item.
    if (f.overdue) and.push({ status: 'ACTIVE' }, { expectedReturnAt: { lt: startOfToday() } });
    if (f.waBackupStale) and.push(waBackupStaleWhere());
    if (f.unreturned) and.push({ id: { in: await unreturnedOpenIds(and) } });
    const where = { AND: and };
    const [total, rows] = await Promise.all([
      prisma.assignment.count({ where }),
      prisma.assignment.findMany({
        where,
        orderBy: orderByFor(f.sort, f.order),
        select: {
          id: true, assignmentCode: true, type: true, status: true,
          employeeId: true, workIdentityId: true, assetId: true,
          assignedAt: true, expectedReturnAt: true, returnedAt: true, createdById: true,
          employee: { select: { id: true, fullName: true, departmentTeam: { select: { id: true, name: true } } } },
          workIdentity: { select: { id: true, name: true } },
          asset: { select: { id: true, code: true, name: true, phoneDetail: { select: { make: true, model: true } } } },
          returnRecords: returnSummarySelect,
        },
        ...paginate(f),
      }),
    ]);
    res.json({ data: (await withReturnRecord(rows)).map(withDepartment), meta: pageMeta(f, total) });
  }),
);

/**
 * Phase 16 — bulk return. An ACTIVE assignment is never deleted in place; it is RETURNED first (owner decision):
 * assets go back to AVAILABLE, the items are marked returned, bound accounts unbind and the record stays.
 *
 * Every id goes through the EXISTING return flow (`applyReturn` — the same engine `POST /:id/return` uses) with the
 * defaults the UI uses when nothing is chosen: no `returnState` (every omitted comparable field means "unchanged", so
 * nothing is reported as lost), no notes, and — when no `returnCondition` is given — each asset keeps its current
 * condition (`releaseAssets` falls back to it), so no condition is written back.
 *
 * One id can never abort the others: an unknown id, an id outside the caller's room scope and a non-ACTIVE assignment
 * are `skipped` rows, and a failure inside the return flow of one id is caught and reported the same way.
 */
const BULK_RETURN_ROLES = ['ADMIN', 'MANAGER', 'TEAM_LEADER'];
/** ADMIN / MANAGER / TEAM_LEADER may hand back (TEAM_LEADER: own room, enforced below). CALL_CENTER_MANAGER stays
 *  read-only, and the RBAC matrix has no capability for "may return", so the route names its roles explicitly. */
const mayBulkReturn = (req, res, next) => (BULK_RETURN_ROLES.includes(req.user?.role) ? next() : next(forbidden()));

const bulkReturnBody = z
  .object({
    ids: z.array(z.uuid()).min(1).max(100),
    /** Condition the PRIMARY asset comes back in. Absent = the asset's current condition (unchanged). */
    returnCondition: condition.nullish(),
  })
  .strict();

router.post(
  '/bulk/return',
  mayBulkReturn,
  validate({ body: bulkReturnBody }),
  asyncHandler(async (req, res) => {
    const { ids, returnCondition } = req.body;
    const scope = roomScope(req.user);

    // Existence / code / status of every id in one read, plus the room rule (the very `scoped()` of the list and the
    // detail guard) in a second: an id the caller may not reach is a `skipped` row with reason `forbidden`, never a 500.
    const rows = await prisma.assignment.findMany({
      where: { id: { in: ids } },
      select: { id: true, assignmentCode: true, status: true },
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    const inScope = scope
      ? new Set((await prisma.assignment.findMany({ where: { id: { in: ids }, ...scoped(scope) }, select: { id: true } })).map((r) => r.id))
      : new Set(byId.keys());

    const returned = [];
    const skipped = [];
    for (const id of ids) {
      const row = byId.get(id);
      if (!row) {
        skipped.push({ id, code: null, reason: 'not found' });
        continue;
      }
      if (!inScope.has(id)) {
        skipped.push({ id, code: row.assignmentCode, reason: 'forbidden' });
        continue;
      }
      if (row.status !== 'ACTIVE') {
        skipped.push({ id, code: row.assignmentCode, reason: 'not active' });
        continue;
      }
      try {
        const assignment = await loadAssignment(id);
        assertReturnable(assignment); // fresh status: 409 when it was returned between the read above and now
        await applyReturn(assignment, { returnCondition: returnCondition ?? null, returnNotes: null, returnState: null, itemConditions: null }, req.user);
        returned.push(assignment.assignmentCode);
        await audit(req, 'assignment.bulkReturn', 'Assignment', id, { assignmentCode: assignment.assignmentCode });
      } catch (e) {
        skipped.push({ id, code: row.assignmentCode, reason: e.message || 'return failed' });
      }
    }

    // One summary row with the ids and the counts, next to the per-assignment rows above.
    await audit(req, 'assignment.bulkReturn.summary', 'Assignment', null, {
      ids,
      requested: ids.length,
      returned: returned.length,
      skipped: skipped.map(({ id, reason }) => ({ id, reason })),
    });
    res.json({ data: { returned, skipped } });
  }),
);

// GET /api/v1/assignments/:id — full detail (contract §7.2). Phase 8 R3/R5: employee carries department + room,
// every item's asset is the enriched shape (serial, qty, notes, category, room, phone, customFields), `photos` = this
// assignment's own photos { id, type, context, assetId, url, createdAt }.
router.get(
  '/:id',
  read,
  validate({ params: idParams }),
  asyncHandler(async (req, res) => {
    const assignment = await loadScoped(req.params.id, req, phoneDetailInclude);
    res.json({ data: await presentAssignment(assignment) });
  }),
);

// POST /api/v1/assignments — create a DRAFT (contract §7.3)
const createBody = z
  .object({
    type: assignmentType,
    employeeId: z.uuid(),
    workIdentityId: z.uuid().nullish(),
    assetId: z.uuid(),
    expectedReturnAt: dateish.nullish(),
    notes: z.string().trim().max(5000).nullish(),
  })
  .strict();

router.post(
  '/',
  write,
  validate({ body: createBody }),
  asyncHandler(async (req, res) => {
    const b = req.body;
    if (!(await prisma.employee.findUnique({ where: { id: b.employeeId }, select: { id: true } }))) throw keyed.badRequest(K.fieldDoesNotExist, { field: 'employeeId' });
    if (b.workIdentityId && !(await prisma.workIdentity.findUnique({ where: { id: b.workIdentityId }, select: { id: true } }))) throw keyed.badRequest(K.fieldDoesNotExist, { field: 'workIdentityId' });
    if (!(await prisma.asset.findUnique({ where: { id: b.assetId }, select: { id: true } }))) throw keyed.badRequest(K.fieldDoesNotExist, { field: 'assetId' });

    const assignment = await svc.createDraft(b, req.user.id);
    await audit(req, 'assignment.create', 'Assignment', assignment.id, { assignmentCode: assignment.assignmentCode, status: 'DRAFT' });
    const full = await prisma.assignment.findUnique({ where: { id: assignment.id }, include: detailInclude });
    res.status(201).json({ data: await presentAssignment(full) });
  }),
);

// POST /api/v1/assignments/phone — core wizard (contract §7.6). Must precede /:id routes.
const phoneBody = z
  .object({
    employeeId: z.uuid(),
    workIdentityId: z.uuid().nullish(),
    workIdentity: workIdentityInput.nullish(),
    phoneAssetId: z.uuid(),
    imei: z.string().trim().regex(/^\d{14,17}$/, 'IMEI must be 14-17 digits').nullish(),
    sim1Number: z.string().trim().max(30).nullish(),
    sim1AssetId: z.uuid().nullish(),
    wa1Business: z.boolean().default(false),
    wa1PhoneNumber: z.string().trim().max(30).nullish(),
    wa1BackupEmail: z.email().max(200).nullish(),
    /** Phase 27 BE-27 — the WhatsApp backup Gmail as a linked Account row; when given it wins over `wa1BackupEmail`. */
    wa1BackupAccountId: z.uuid().nullish(),
    wa1BackupDate: dateish.nullish(),
    wa1BackupUsedGB: z.number().nonnegative().nullish(),
    wa1BackupTotalGB: z.number().nonnegative().nullish(),
    wa1ChatNormalCount: z.number().int().nonnegative().nullish(),
    wa1ChatArchivedCount: z.number().int().nonnegative().nullish(),
    wa1AppVariant: waVariant.nullish(),
    sim2Number: z.string().trim().max(30).nullish(),
    sim2AssetId: z.uuid().nullish(),
    wa2Business: z.boolean().default(false),
    wa2PhoneNumber: z.string().trim().max(30).nullish(),
    wa2BackupEmail: z.email().max(200).nullish(),
    /** Phase 27 BE-27 — the WhatsApp backup Gmail as a linked Account row; when given it wins over `wa2BackupEmail`. */
    wa2BackupAccountId: z.uuid().nullish(),
    wa2BackupDate: dateish.nullish(),
    wa2BackupUsedGB: z.number().nonnegative().nullish(),
    wa2BackupTotalGB: z.number().nonnegative().nullish(),
    wa2ChatNormalCount: z.number().int().nonnegative().nullish(),
    wa2ChatArchivedCount: z.number().int().nonnegative().nullish(),
    wa2AppVariant: waVariant.nullish(),
    bitrixAccountId: z.uuid().nullish(),
    chargerCableAssetId: z.uuid().nullish(),
    chargerAdapterAssetId: z.uuid().nullish(),
    expectedReturnAt: dateish.nullish(),
    notes: z.string().trim().max(5000).nullish(),
    /** Condition the PHONE is handed over in (Phase 8 R4). Default: the phone's current condition. Differs → the phone's own condition is updated. */
    phoneCondition: condition.nullish(),
    /** Condition of the SIM / charger items. Default: each item's own current condition. Differs → that asset's condition is updated. */
    condition: z.enum(['NEW', 'GOOD', 'FAIR', 'POOR', 'DAMAGED', 'DISPOSED']).nullish(),
  })
  .strict();

router.post(
  '/phone',
  write,
  validate({ body: phoneBody }),
  asyncHandler(async (req, res) => {
    const b = req.body;
    if (!(await prisma.employee.findUnique({ where: { id: b.employeeId }, select: { id: true } }))) throw keyed.badRequest(K.fieldDoesNotExist, { field: 'employeeId' });
    if (b.workIdentityId && !(await prisma.workIdentity.findUnique({ where: { id: b.workIdentityId }, select: { id: true } }))) throw keyed.badRequest(K.fieldDoesNotExist, { field: 'workIdentityId' });
    if (b.bitrixAccountId && !(await prisma.account.findUnique({ where: { id: b.bitrixAccountId }, select: { id: true } }))) throw keyed.badRequest(K.fieldDoesNotExist, { field: 'bitrixAccountId' });

    const { assignment, phoneDetail, items } = await svc.createPhoneAssignment(b, req.user.id);
    await audit(req, 'assignment.create', 'Assignment', assignment.id, { assignmentCode: assignment.assignmentCode, status: 'ACTIVE', type: 'PHONE' });
    const full = await prisma.assignment.findUnique({ where: { id: assignment.id }, include: detailInclude });
    res.status(201).json({ data: await presentAssignment(full) });
  }),
);

// POST /api/v1/assignments/generic — create + activate a NON-phone assignment
// atomically (CHANGE 1, contract §7.6 extension). Must precede /:id routes.
const genericBody = z
  .object({
    type: genericType,
    employeeId: z.uuid(),
    workIdentityId: z.uuid().nullish(),
    workIdentity: workIdentityInput.nullish(),
    assetId: z.uuid(),
    accessoryAssetIds: z.array(z.uuid()).max(20).nullish(),
    /** Optional per-accessory handover condition; an accessory without an entry is handed over in its current condition (QA F-22, Phase 8 R4). */
    accessoryConditions: z.array(z.object({ assetId: z.uuid(), condition }).strict()).max(20).nullish(),
    /** Condition the PRIMARY asset is handed over in. Optional (Phase 8 R4): default = the asset's current condition. */
    conditionAtHandover: condition.nullish(),
    expectedReturnAt: dateish.nullish(),
    notes: z.string().trim().max(5000).nullish(),
  })
  .strict();

router.post(
  '/generic',
  write,
  validate({ body: genericBody }),
  asyncHandler(async (req, res) => {
    const b = req.body;
    if (!(await prisma.employee.findUnique({ where: { id: b.employeeId }, select: { id: true } }))) throw keyed.badRequest(K.fieldDoesNotExist, { field: 'employeeId' });
    if (b.workIdentityId && !(await prisma.workIdentity.findUnique({ where: { id: b.workIdentityId }, select: { id: true } }))) throw keyed.badRequest(K.fieldDoesNotExist, { field: 'workIdentityId' });
    if (!(await prisma.asset.findUnique({ where: { id: b.assetId }, select: { id: true } }))) throw keyed.badRequest(K.fieldDoesNotExist, { field: 'assetId' });

    const { assignment } = await svc.createGenericAssignment(b, req.user.id);
    await audit(req, 'assignment.create', 'Assignment', assignment.id, { assignmentCode: assignment.assignmentCode, status: 'ACTIVE', type: assignment.type });
    const full = await prisma.assignment.findUnique({ where: { id: assignment.id }, include: detailInclude });
    res.status(201).json({ data: await presentAssignment(full) });
  }),
);

// POST /api/v1/assignments/:id/activate — DRAFT→ACTIVE (contract §7.4)
router.post(
  '/:id/activate',
  write,
  validate({ params: idParams }),
  asyncHandler(async (req, res) => {
    const assignment = await loadScoped(req.params.id, req, { phoneDetail: true });
    if (assignment.status !== 'DRAFT') throw keyed.conflict(K.assignmentNotDraft, { status: assignment.status });

    const accountIds = [];
    if (assignment.phoneDetail?.bitrixAccountId) accountIds.push(assignment.phoneDetail.bitrixAccountId);

    // The service re-reads the draft and its reserved items inside the transaction (fresh state wins over
    // this pre-read), so only the request-scoped facts travel with the call.
    const { assignment: updated } = await svc.activate(prisma, assignment.id, {
      employeeId: assignment.employeeId,
      workIdentityId: assignment.workIdentityId,
      accountIds,
      phoneDetail: assignment.phoneDetail,
      notes: assignment.notes,
      userId: req.user.id,
    });
    await audit(req, 'assignment.activate', 'Assignment', assignment.id, { assignmentCode: assignment.assignmentCode });
    res.json({ data: { id: updated.id, status: updated.status, assignedAt: updated.assignedAt, expectedReturnAt: updated.expectedReturnAt } });
  }),
);

// POST /api/v1/assignments/:id/photos — photos of this assignment (contract §7.2 photos + §4.12 pattern).
// Phase 8 R5: optional multipart fields `assetId` (must be an item of the assignment, else 400; says which item the
// photo shows — absent = the whole handover) and `context` (HANDOVER default | RETURN). Both are stored on the Photo row.
const photoFields = z.object({
  type: z.enum(['FRONT', 'BACK', 'CONDITION', 'GENERAL']).default('GENERAL'),
  context: z.enum(['HANDOVER', 'RETURN']).default('HANDOVER'),
  assetId: z.uuid().optional(),
});

router.post(
  '/:id/photos',
  write,
  validate({ params: idParams }),
  upload.array('photos', 10),
  asyncHandler(async (req, res) => {
    const assignment = await prisma.assignment.findUnique({ where: { id: req.params.id }, select: { id: true, assetId: true } });
    if (!assignment) throw keyed.notFound(K.assignmentNotFound);
    if (!req.files?.length) throw keyed.badRequest(K.noImagesUploaded);
    // Multipart text fields are strings; an empty one means "not given". Everything is validated before a file is written.
    const { type, context, assetId } = photoFields.parse({
      type: req.body?.type || undefined,
      context: req.body?.context || undefined,
      assetId: req.body?.assetId || undefined,
    });
    if (assetId && assetId !== assignment.assetId) {
      const item = await prisma.assignmentItem.findFirst({ where: { assignmentId: assignment.id, assetId }, select: { id: true } });
      if (!item) throw keyed.badRequest(K.assetNotItemOfAssignment);
    }
    const saved = await persistImages(req.files, 'assignments');
    const photos = await prisma.$transaction(
      saved.map((s) => prisma.photo.create({ data: { ...s, type, context, assetId: assetId ?? null, assignmentId: assignment.id, uploadedById: req.user.id }, select: assignmentPhotoSelect })),
    ).catch(async (e) => {
      await Promise.all(saved.map((s) => removeFile(s.path)));
      throw e;
    });
    await audit(req, 'assignment.photo.upload', 'Assignment', assignment.id, { count: photos.length, context, ...(assetId && { assetId }) });
    res.status(201).json({ data: photos.map((p) => ({ ...p, url: photoUrl(p) })) });
  }),
);

module.exports = router;
