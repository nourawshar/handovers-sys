'use strict';
/**
 * Phase 20 BE-20A (docs/PHASE_20_DASHBOARD.md §1) — GET /dashboard/summary
 *
 * The dashboard's whole page in one request: the counters, the five "needs attention" groups, the WhatsApp backup
 * table, the inventory per room and per department, the condition breakdown, four health numbers and the last ten
 * audit rows. Additive: nothing here changes GET /attention or any existing response.
 *
 * Scope — exactly the room scopes GET /attention uses:
 *   assignments   assignment.service.assignmentScopeWhere (the seat's room, else the employee's room)
 *   assets        the asset detail rule (assets.routes.js scopeWhere): in the caller's room or held by an employee
 *                 of it — kept local like attention.routes.js / scan.routes.js / search.routes.js do
 *   employees     the employee detail rule: the employee's own room
 *   rooms         TEAM_LEADER own room, CALL_CENTER_MANAGER every CALLCENTER room, ADMIN / MANAGER all rooms
 *   activity      audit rows about entities of those rooms (see loadActivity)
 *
 * The five attention groups are the /attention derivation with that endpoint's thresholds —
 *   overdueReturns  ACTIVE assignments whose expectedReturnAt is before today
 *   staleBackups    ACTIVE phone assignments with a WhatsApp number whose wa1BackupDate is null or older than 7 days
 *                   (measured in whole days, cut at the start of the day 7 days back — the same window the BE-20B
 *                   list filter uses, so the card and the list it opens count the same rows)
 *   unreturnedOpen  items still OPEN from RETURNED assignments — return.service.getUnreturned(), reused, never
 *                   re-implemented
 *   poorCondition   assets in POOR / DAMAGED that are not DISPOSED
 *   missingPhotos   ASSIGNED assets with zero photos
 * Each group keeps five items, worst first (the panel's window). Every item's href carries the filter of its group's
 * seeAllHref (BE-20B implements those query keys on the list routes), so opening a row keeps the list it came from.
 *
 * Read cost: one parallel round of queries (Promise.all) and no query per row — the page answers in well under a
 * second on 500 assets whatever the table sizes.
 */
const express = require('express');
const prisma = require('../db');
const { asyncHandler } = require('../utils/errors');
const { requireCapability, roomScope } = require('../middleware/rbac');
const { assignmentScopeWhere } = require('../services/assignment.service');
const { getUnreturned } = require('../services/return.service');

const router = express.Router();
/** Everyone signed in reads the dashboard: `inventory:read` covers exactly the four roles that also hold
 *  assignments:read / people:read. */
const read = requireCapability('inventory:read');

/** How many items each attention group returns — the panel's window (GET /attention). */
const ITEM_LIMIT = 5;
/** A WhatsApp backup older than this many days is stale (spec §1, the /attention threshold). */
const BACKUP_STALE_DAYS = 7;
/** How many rows the dashboard's backup table shows (spec §1). */
const BACKUP_ROW_LIMIT = 20;
/** How many audit rows the activity block shows (spec §1). */
const ACTIVITY_LIMIT = 10;
/** How many audit rows a room-scoped caller may look through to fill its ten (see loadActivity). */
const ACTIVITY_WINDOW = 200;

const DAY_MS = 24 * 3600 * 1000;

/** AssetCondition values (mirrors the Prisma enum), best → worst — every one is reported, zero included. */
const CONDITIONS = ['NEW', 'GOOD', 'FAIR', 'POOR', 'DAMAGED', 'DISPOSED'];

/** The list every attention group's "see all" opens, and the query keys BE-20B adds to those routes (spec §1/§2).
 *  The item hrefs reuse the very same query string, so a row and its card can never drift apart. */
const GROUP_LIST = {
  overdueReturns: '/assignments',
  staleBackups: '/assignments',
  unreturnedOpen: '/assignments',
  poorCondition: '/assets',
  missingPhotos: '/assets',
};
const GROUP_FILTER = {
  overdueReturns: 'status=ACTIVE&overdue=1',
  staleBackups: 'status=ACTIVE&waBackupStale=1',
  unreturnedOpen: 'status=RETURNED&unreturned=1',
  poorCondition: 'conditionIn=POOR,DAMAGED',
  missingPhotos: 'missingPhoto=1',
};
const GROUP_SEE_ALL = Object.fromEntries(
  Object.entries(GROUP_FILTER).map(([group, query]) => [group, `${GROUP_LIST[group]}?${query}`]),
);

/* ───────────────────────────── shared helpers ───────────────────────────── */

/** Today at 00:00 in the server's timezone — "expectedReturnAt < today" means the expected day has passed. */
function startOfToday() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
}

/** The instant a backup must be newer than to count as fresh: the start of the day, 7 days back (whole days, so a
 *  backup dated exactly 7 days ago is still inside the window and the boundary does not depend on the clock time the
 *  page is opened at). BE-20B's `waBackupStale=1` filter uses the same cut. */
const backupFloor = () => new Date(startOfToday().getTime() - BACKUP_STALE_DAYS * DAY_MS);

/** Whole days between a past instant and now (a future date — clock skew — counts as 0, never negative). */
function wholeDaysSince(date, now) {
  if (!date) return null;
  return Math.max(0, Math.floor((now.getTime() - date.getTime()) / DAY_MS));
}

/** `{ AND: [{ field: { not: null } }, { NOT: { field: '' } }] }` — the field holds a non-empty value. */
const hasText = (field) => ({ AND: [{ [field]: { not: null } }, { NOT: { [field]: '' } }] });

/** A Prisma Decimal (or a plain number) as a JSON number, null when empty. */
const num = (v) => (v === null || v === undefined ? null : Number(v));

/** Asset visibility for a scoped user — the rule of GET /assets/:id (assets.routes.js scopeWhere), kept local like
 *  attention.routes.js does so the two stay in step. */
function assetScopeWhere(scope) {
  if (!scope) return {};
  return scope.allCallCenter
    ? { OR: [{ room: { teamType: 'CALLCENTER' } }, { currentHolder: { room: { teamType: 'CALLCENTER' } } }] }
    : { OR: [{ roomId: scope.roomId }, { currentHolder: { roomId: scope.roomId } }] };
}

/** Employee visibility — the employee detail's rule (employees.routes.js scopeWhere). */
function employeeScopeWhere(scope) {
  if (!scope) return {};
  return scope.allCallCenter ? { room: { teamType: 'CALLCENTER' } } : { roomId: scope.roomId };
}

/** Room visibility — TEAM_LEADER own room, CALL_CENTER_MANAGER every CALLCENTER room, else all rooms. */
function roomScopeWhere(scope) {
  if (!scope) return {};
  return scope.allCallCenter ? { teamType: 'CALLCENTER' } : { id: scope.roomId };
}

/** The room an assignment sits in: its seat's room, else the employee's room (contract §11). */
const assignmentRoomCode = (a) => a.workIdentity?.room?.code ?? a.employee?.room?.code ?? null;

/* ───────────────────────────── 1. the counters ───────────────────────────── */

/**
 * counts — the seven headline numbers, in the caller's scope:
 *   assets             every asset (all statuses — `health.disposed` says how many are written off)
 *   available/assigned assets in that status
 *   employees          every employee record in scope (LEFT ones included, like GET /employees)
 *   activeAssignments  ACTIVE assignments
 *   phones             assets of the Phones category (the app's definition of a phone asset)
 *   accounts           credentials are not room-scoped: they are counted for the roles that may open the accounts
 *                      page (ADMIN / MANAGER) and 0 for the room-scoped roles, whose card is hidden anyway
 */
async function loadCounts(scope) {
  const assetWhere = assetScopeWhere(scope);
  const [assets, available, assigned, employees, activeAssignments, phones, accounts] = await Promise.all([
    prisma.asset.count({ where: assetWhere }),
    prisma.asset.count({ where: { AND: [assetWhere, { status: 'AVAILABLE' }] } }),
    prisma.asset.count({ where: { AND: [assetWhere, { status: 'ASSIGNED' }] } }),
    prisma.employee.count({ where: employeeScopeWhere(scope) }),
    prisma.assignment.count({ where: { AND: [assignmentScopeWhere(scope), { status: 'ACTIVE' }] } }),
    prisma.asset.count({ where: { AND: [assetWhere, { category: { name: 'Phones' } }] } }),
    scope ? 0 : prisma.account.count(),
  ]);
  return { assets, available, assigned, employees, activeAssignments, phones, accounts };
}

/* ───────────────────────── 2. the WhatsApp backup table ───────────────────────── */

/**
 * backups — every ACTIVE phone assignment that carries a WhatsApp number, worst first (never backed up first, then
 * the oldest backup date), `daysSince` in whole days. The table shows 20 rows; `total` and `stale` count them all,
 * and `staleRows` (kept for the attention card, not serialised) is the same list filtered by the staleness rule.
 */
async function loadBackups(scope, now) {
  const rows = await prisma.assignment.findMany({
    where: {
      AND: [
        assignmentScopeWhere(scope),
        { status: 'ACTIVE' },
        {
          // "carries a WhatsApp number": the WhatsApp 1 number, or the SIM 1 number it is the single source of. A
          // NULL phoneDetail cannot match either, so this also says "is a phone handover".
          phoneDetail: { OR: [hasText('wa1PhoneNumber'), hasText('sim1Number')] },
        },
      ],
    },
    orderBy: [{ phoneDetail: { wa1BackupDate: { sort: 'asc', nulls: 'first' } } }, { id: 'asc' }],
    select: {
      id: true,
      assignmentCode: true,
      employee: { select: { fullName: true, room: { select: { code: true } } } },
      workIdentity: { select: { room: { select: { code: true } } } },
      phoneDetail: {
        select: {
          wa1PhoneNumber: true,
          sim1Number: true,
          wa1BackupDate: true,
          wa1BackupUsedGB: true,
          wa1BackupTotalGB: true,
          wa1ChatNormalCount: true,
          wa1ChatArchivedCount: true,
        },
      },
    },
  });

  const floor = backupFloor();
  const mapped = rows.map((a) => {
    const pd = a.phoneDetail ?? {};
    const lastBackupAt = pd.wa1BackupDate ?? null;
    return {
      assignmentId: a.id,
      assignmentCode: a.assignmentCode,
      employee: a.employee.fullName,
      room: assignmentRoomCode(a),
      phoneNumber: pd.wa1PhoneNumber || pd.sim1Number || null,
      lastBackupAt: lastBackupAt ? lastBackupAt.toISOString() : null,
      daysSince: wholeDaysSince(lastBackupAt, now),
      gbUsed: num(pd.wa1BackupUsedGB),
      gbTotal: num(pd.wa1BackupTotalGB),
      chatsNormal: pd.wa1ChatNormalCount ?? null,
      chatsArchived: pd.wa1ChatArchivedCount ?? null,
      href: `/assignments/${a.id}`,
      /** Stale = never backed up, or older than the 7-day window (BE-20B's `waBackupStale=1` rule). */
      stale: !lastBackupAt || lastBackupAt < floor,
    };
  });

  return {
    total: mapped.length,
    stale: mapped.filter((r) => r.stale).length,
    rows: mapped.slice(0, BACKUP_ROW_LIMIT).map(({ stale, ...row }) => row),
    /** The whole stale list, worst first — the attention card's items come from here. */
    staleRows: mapped.filter((r) => r.stale),
  };
}

/* ───────────────────────────── 3. needs attention ───────────────────────────── */

/** An item of an asset-scoped group: meta = { room, holder, [condition] }. `href` carries the group's filter. */
const assetItem = (group) => (a, extra = {}) => ({
  id: a.id,
  label: `${a.code} — ${a.name}`,
  href: `/assets/${a.id}?${GROUP_FILTER[group]}`,
  meta: { room: a.room?.code ?? null, holder: a.currentHolder?.fullName ?? null, ...extra },
});

/** An item of an assignment-scoped group: the code plus the employee is what the operator scans for. */
const assignmentItem = (a, meta, href) => ({
  id: a.id,
  label: `${a.assignmentCode} — ${a.employee.fullName}`,
  href,
  meta: { assignmentCode: a.assignmentCode, employee: a.employee.fullName, ...meta },
});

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
  const items = rows.map((a) =>
    assignmentItem(a, { expectedReturnAt: a.expectedReturnAt }, `/assignments/${a.id}?${GROUP_FILTER.overdueReturns}`),
  );
  return { count, items, seeAllHref: GROUP_SEE_ALL.overdueReturns };
}

/** The stale backups of the table, head first (never backed up, then the oldest backup). */
function staleBackups(staleRows) {
  const items = staleRows.slice(0, ITEM_LIMIT).map((r) => ({
    id: r.assignmentId,
    label: `${r.assignmentCode} — ${r.employee}`,
    href: `/assignments/${r.assignmentId}?${GROUP_FILTER.staleBackups}`,
    meta: {
      assignmentCode: r.assignmentCode,
      employee: r.employee,
      wa1BackupDate: r.lastBackupAt,
      wa1PhoneNumber: r.phoneNumber,
      daysSince: r.daysSince,
    },
  }));
  return { count: staleRows.length, items, seeAllHref: GROUP_SEE_ALL.staleBackups };
}

/**
 * Items still owed (OPEN) from RETURNED assignments — return.service.getUnreturned(), the same derivation the return
 * record and the /unreturned endpoints use, called once for every returned assignment in scope (it is batched).
 * Worst first = the oldest return first (longest owed).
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
    href: `/assignments/${a.id}/return-record?${GROUP_FILTER.unreturnedOpen}`,
    meta: {
      assignmentCode: a.assignmentCode,
      employee: a.employee.fullName,
      kind: entry.kind,
      role: entry.role,
      code: entry.code,
      name: entry.name,
    },
  }));
  return { count: open.length, items, seeAllHref: GROUP_SEE_ALL.unreturnedOpen };
}

/** Assets in POOR / DAMAGED that are not written off. Worst first = DAMAGED before POOR, then code. */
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
  const item = assetItem('poorCondition');
  return { count, items: rows.map((a) => item(a, { condition: a.condition })), seeAllHref: GROUP_SEE_ALL.poorCondition };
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
  const item = assetItem('missingPhotos');
  return { count, items: rows.map((a) => item(a)), seeAllHref: GROUP_SEE_ALL.missingPhotos };
}

/** The five groups, built in parallel from the scope (and the backup list already loaded). */
async function loadAttention(scope, staleRows) {
  const [overdue, unreturned, poor, missing] = await Promise.all([
    overdueReturns(scope),
    unreturnedOpen(scope),
    poorCondition(scope),
    missingPhotos(scope),
  ]);
  return {
    overdueReturns: overdue,
    staleBackups: staleBackups(staleRows),
    unreturnedOpen: unreturned,
    poorCondition: poor,
    missingPhotos: missing,
  };
}

/* ───────────────────────────── 4. inventory by room / department ───────────────────────────── */

/** `[{ key, _count: { _all } }]` → Map(key → count). */
const countBy = (rows, key) => new Map(rows.map((r) => [r[key], r._count._all]));

/**
 * byRoom — every room in scope, zero counts included, in code order:
 * { roomId, code, teamType, employees, assets, assigned, phones }. The asset numbers are the assets LOCATED in the
 * room (asset.roomId); an asset that is held by an employee of the room but sits in another room is in the caller's
 * scope (counts.assets) yet belongs to the room it is in.
 */
async function loadByRoom(scope) {
  const assetWhere = assetScopeWhere(scope);
  const [rooms, employees, assets, assigned, phones] = await Promise.all([
    prisma.room.findMany({
      where: roomScopeWhere(scope),
      orderBy: [{ code: 'asc' }, { id: 'asc' }],
      select: { id: true, code: true, teamType: true },
    }),
    prisma.employee.groupBy({ by: ['roomId'], where: employeeScopeWhere(scope), _count: { _all: true } }),
    prisma.asset.groupBy({ by: ['roomId'], where: assetWhere, _count: { _all: true } }),
    prisma.asset.groupBy({ by: ['roomId'], where: { AND: [assetWhere, { status: 'ASSIGNED' }] }, _count: { _all: true } }),
    prisma.asset.groupBy({ by: ['roomId'], where: { AND: [assetWhere, { category: { name: 'Phones' } }] }, _count: { _all: true } }),
  ]);
  const byEmployee = countBy(employees, 'roomId');
  const byAsset = countBy(assets, 'roomId');
  const byAssigned = countBy(assigned, 'roomId');
  const byPhone = countBy(phones, 'roomId');
  return rooms.map((r) => ({
    roomId: r.id,
    code: r.code,
    teamType: r.teamType,
    employees: byEmployee.get(r.id) ?? 0,
    assets: byAsset.get(r.id) ?? 0,
    assigned: byAssigned.get(r.id) ?? 0,
    phones: byPhone.get(r.id) ?? 0,
  }));
}

/**
 * byDepartment — the departments of the caller's employees, zero counts included, in name order:
 * { departmentId, name, employees, activeAssignments }. `activeAssignments` counts the employee's ACTIVE
 * assignments, the same department the assignments list's `departmentTeamId` filter asks for (the employee's own
 * department, never the seat's). A room-scoped caller only sees the departments their own employees belong to.
 */
async function loadByDepartment(scope) {
  const employeesByDept = await prisma.employee.groupBy({
    by: ['departmentTeamId'],
    where: employeeScopeWhere(scope),
    _count: { _all: true },
  });
  const [departments, active] = await Promise.all([
    prisma.departmentTeam.findMany({
      where: scope ? { id: { in: [...employeesByDept.map((r) => r.departmentTeamId)] } } : {},
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      select: { id: true, name: true },
    }),
    prisma.assignment.findMany({
      where: { AND: [assignmentScopeWhere(scope), { status: 'ACTIVE' }] },
      select: { employee: { select: { departmentTeamId: true } } },
    }),
  ]);
  const byEmployee = countBy(employeesByDept, 'departmentTeamId');
  const byActive = new Map();
  for (const a of active) {
    const id = a.employee.departmentTeamId;
    byActive.set(id, (byActive.get(id) ?? 0) + 1);
  }
  return departments.map((d) => ({
    departmentId: d.id,
    name: d.name,
    employees: byEmployee.get(d.id) ?? 0,
    activeAssignments: byActive.get(d.id) ?? 0,
  }));
}

/* ───────────────────────────── 5. conditions + health ───────────────────────────── */

/** Asset counts per condition in scope — every enum value present, zero included, in enum order. */
async function loadConditions(scope) {
  const grouped = await prisma.asset.groupBy({ by: ['condition'], where: assetScopeWhere(scope), _count: { _all: true } });
  const byCondition = countBy(grouped, 'condition');
  return CONDITIONS.map((condition) => ({ condition, count: byCondition.get(condition) ?? 0 }));
}

/** Assets written off (status DISPOSED) in scope. */
function loadDisposed(scope) {
  return prisma.asset.count({ where: { AND: [assetScopeWhere(scope), { status: 'DISPOSED' }] } });
}

/* ───────────────────────────── 6. recent activity ───────────────────────────── */

const ACTIVITY_SELECT = {
  id: true,
  createdAt: true,
  action: true,
  targetType: true,
  targetId: true,
  meta: true,
  actor: { select: { username: true } },
};

/** Where each kind of audited entity lives in the app (search.routes.js uses the same paths). */
const ACTIVITY_HREF = {
  Asset: '/assets',
  Assignment: '/assignments',
  Employee: '/employees',
  Room: '/rooms',
  Account: '/accounts',
  User: '/settings/users',
  AssetCategory: '/settings/categories',
  DepartmentTeam: '/departments',
};

/** The audit target types that carry a room — the ones a room-scoped caller may see. */
const ROOM_SCOPED_TARGETS = ['Asset', 'Assignment', 'Employee', 'Room', 'WorkIdentity'];

/**
 * Resolve `summary` (the human name of the target) and `href` for a batch of audit rows — one query per target type
 * present, never one per row. Unknown / removed targets fall back to the row's meta or null.
 */
async function activityFacts(rows) {
  const idsOf = (type) => [...new Set(rows.filter((r) => r.targetType === type && r.targetId).map((r) => r.targetId))];
  const [assetIds, assignmentIds, employeeIds, roomIds, accountIds, userIds, categoryIds, departmentIds] = [
    'Asset', 'Assignment', 'Employee', 'Room', 'Account', 'User', 'AssetCategory', 'DepartmentTeam',
  ].map(idsOf);
  const [assets, assignments, employees, rooms, accounts, users, categories, departments] = await Promise.all([
    assetIds.length ? prisma.asset.findMany({ where: { id: { in: assetIds } }, select: { id: true, code: true } }) : [],
    assignmentIds.length ? prisma.assignment.findMany({ where: { id: { in: assignmentIds } }, select: { id: true, assignmentCode: true } }) : [],
    employeeIds.length ? prisma.employee.findMany({ where: { id: { in: employeeIds } }, select: { id: true, fullName: true } }) : [],
    roomIds.length ? prisma.room.findMany({ where: { id: { in: roomIds } }, select: { id: true, code: true } }) : [],
    accountIds.length ? prisma.account.findMany({ where: { id: { in: accountIds } }, select: { id: true, identifier: true } }) : [],
    userIds.length ? prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, username: true } }) : [],
    categoryIds.length ? prisma.assetCategory.findMany({ where: { id: { in: categoryIds } }, select: { id: true, name: true } }) : [],
    departmentIds.length ? prisma.departmentTeam.findMany({ where: { id: { in: departmentIds } }, select: { id: true, name: true } }) : [],
  ]);
  const facts = new Map();
  const put = (type, id, summary, href) => facts.set(`${type}:${id}`, { summary, href });
  for (const a of assets) put('Asset', a.id, a.code, `/assets/${a.id}`);
  for (const a of assignments) put('Assignment', a.id, a.assignmentCode, `/assignments/${a.id}`);
  for (const e of employees) put('Employee', e.id, e.fullName, `/employees/${e.id}`);
  for (const r of rooms) put('Room', r.id, r.code, ACTIVITY_HREF.Room);
  for (const a of accounts) put('Account', a.id, a.identifier, ACTIVITY_HREF.Account);
  for (const u of users) put('User', u.id, u.username, ACTIVITY_HREF.User);
  for (const c of categories) put('AssetCategory', c.id, c.name, ACTIVITY_HREF.AssetCategory);
  for (const d of departments) put('DepartmentTeam', d.id, d.name, ACTIVITY_HREF.DepartmentTeam);
  return facts;
}

/** Shape the audit rows for the activity block; a row whose target is gone keeps its meta name when it has one. */
async function shapeActivity(rows) {
  const facts = await activityFacts(rows);
  const metaText = (meta) => {
    if (!meta || typeof meta !== 'object') return null;
    for (const key of ['code', 'name', 'identifier', 'fullName']) {
      if (typeof meta[key] === 'string' && meta[key]) return meta[key];
    }
    return null;
  };
  return rows.map((r) => {
    const fact = r.targetId ? facts.get(`${r.targetType}:${r.targetId}`) : null;
    return {
      id: r.id,
      at: r.createdAt.toISOString(),
      actor: r.actor?.username ?? null,
      action: r.action,
      entity: r.targetType,
      entityId: r.targetId,
      summary: fact?.summary ?? metaText(r.meta),
      href: fact?.href ?? (r.targetType ? ACTIVITY_HREF[r.targetType] ?? null : null),
    };
  });
}

/**
 * activity — the last ten audit rows in scope, newest first, with the actor's username.
 * An unrestricted caller reads the newest ten. A room-scoped caller reads a window of the newest rows and keeps
 * those about an entity of their rooms (assets / assignments / employees / rooms / seats of the scope); a row about
 * another room's entity — or about something with no room at all, like a user account — is not theirs to see. Both
 * paths are a fixed number of queries and the window keeps a noisy audit trail from producing an unbounded read.
 */
async function loadActivity(scope) {
  if (!scope) {
    const rows = await prisma.auditLog.findMany({
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      take: ACTIVITY_LIMIT,
      select: ACTIVITY_SELECT,
    });
    return shapeActivity(rows);
  }

  const [assets, assignments, employees, rooms, identities, recent] = await Promise.all([
    prisma.asset.findMany({ where: assetScopeWhere(scope), select: { id: true } }),
    prisma.assignment.findMany({ where: assignmentScopeWhere(scope), select: { id: true } }),
    prisma.employee.findMany({ where: employeeScopeWhere(scope), select: { id: true } }),
    prisma.room.findMany({ where: roomScopeWhere(scope), select: { id: true } }),
    prisma.workIdentity.findMany({ where: { room: roomScopeWhere(scope) }, select: { id: true } }),
    prisma.auditLog.findMany({
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      take: ACTIVITY_WINDOW,
      select: ACTIVITY_SELECT,
    }),
  ]);
  const idsInScope = {
    Asset: new Set(assets.map((r) => r.id)),
    Assignment: new Set(assignments.map((r) => r.id)),
    Employee: new Set(employees.map((r) => r.id)),
    Room: new Set(rooms.map((r) => r.id)),
    WorkIdentity: new Set(identities.map((r) => r.id)),
  };
  const mine = recent.filter(
    (r) => ROOM_SCOPED_TARGETS.includes(r.targetType) && r.targetId && idsInScope[r.targetType].has(r.targetId),
  );
  return shapeActivity(mine.slice(0, ACTIVITY_LIMIT));
}

/* ───────────────────────────── the endpoint ───────────────────────────── */

// GET /api/v1/dashboard/summary — the whole dashboard page in one request (spec §1).
router.get(
  '/summary',
  read,
  asyncHandler(async (req, res) => {
    const scope = roomScope(req.user);
    const now = new Date();

    // One round: the backup list is awaited twice (once for the table, once for the stale-backup card), so the card
    // and the table can never disagree, and nothing waits for a query it does not need.
    const backupsPromise = loadBackups(scope, now);
    const [counts, backups, attention, byRoom, byDepartment, conditions, disposed, activity] = await Promise.all([
      loadCounts(scope),
      backupsPromise,
      backupsPromise.then((b) => loadAttention(scope, b.staleRows)),
      loadByRoom(scope),
      loadByDepartment(scope),
      loadConditions(scope),
      loadDisposed(scope),
      loadActivity(scope),
    ]);

    res.json({
      data: {
        asOf: new Date().toISOString(),
        counts,
        attention,
        backups: { total: backups.total, stale: backups.stale, rows: backups.rows },
        byRoom,
        byDepartment,
        conditions,
        health: {
          poorDamaged: attention.poorCondition.count,
          missingPhotos: attention.missingPhotos.count,
          disposed,
          staleBackups: backups.stale,
        },
        activity,
      },
    });
  }),
);

module.exports = router;
