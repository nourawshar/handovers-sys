'use strict';
/**
 * Phase 15 BE-W (docs/PHASE_15_OPERATIONS.md §4) — GET /search?q=
 *
 * One box for the header's command palette: assets, employees, assignments and accounts, at most 5 of each.
 * Every type carries the same row shape `{ id, code, name, label, href }` so the palette can render a mixed
 * list without knowing the type, plus the room scope of that type's detail routes:
 *   assets       the asset detail rule (assets.routes.js scopeWhere): in the caller's room or held by an
 *                employee of it — TEAM_LEADER own room, CALL_CENTER_MANAGER every CALLCENTER room;
 *   employees    the employee detail rule (employees.routes.js scopeWhere): the employee's own room;
 *   assignments  the assignment detail rule (assignment.service.assignmentScopeWhere): the seat's room,
 *                else the employee's room;
 *   accounts     the accounts list rule (accounts.routes.js): NO room scope, but only the roles that hold
 *                `accounts:read` may see accounts at all — everyone else gets an empty list, never a 403
 *                (the palette asks all four types in one request; a forbidden accounts list must not kill
 *                the other three).
 *
 * Match (contains, case-insensitive): asset code / name / serial / IMEI, employee full name / phone / e-mail,
 * assignment code, account identifier / e-mail. Ordering: exact-prefix matches first (alphabetical), then the
 * remaining contains matches (alphabetical). Both rounds are DB-side: the prefix round asks for `startsWith`,
 * the second round for `contains` minus the ids already taken, so a type never answers more than 5 rows and a
 * prefix hit is never pushed out by alphabetically earlier contains-only rows.
 */
const express = require('express');
const { z } = require('zod');
const prisma = require('../db');
const { asyncHandler } = require('../utils/errors');
const { validate } = require('../middleware/validate');
const { requireCapability, roomScope, can } = require('../middleware/rbac');
const { assignmentScopeWhere } = require('../services/assignment.service');

const router = express.Router();
/** Everyone signed in may search: `inventory:read` covers exactly the four roles the palette is offered to. */
const read = requireCapability('inventory:read');

/** At most this many rows per type (spec §4). */
const LIMIT = 5;

/** q: 1..100 characters after trimming; an empty or missing q is a 400 (spec §4). */
const searchQuery = z.object({ q: z.string().trim().min(1).max(100) });

/** `{ code: { startsWith: q, mode: 'insensitive' } }` — `path` may be dotted for a to-one relation
 *  (`phoneDetail.imei` → `{ phoneDetail: { imei: { contains: q } } }`), the form Prisma accepts for both. */
function clause(path, op, q) {
  const [head, ...tail] = path.split('.');
  if (!tail.length) return { [head]: { [op]: q, mode: 'insensitive' } };
  return { [head]: clause(tail.join('.'), op, q) };
}

/**
 * The two-round search shared by all four types: prefix matches first, then contains matches that the first
 * round did not already return, each round alphabetically by `orderBy`. Rows are shaped by the caller.
 * @param {{ findMany: Function }} delegate a prisma model delegate (prisma.asset, prisma.employee, …)
 * @param {{ q: string, scope: object, fields: string[], orderBy: object[], select: object, shape: Function }} opts
 */
async function searchType(delegate, { q, scope, fields, orderBy, select, shape }) {
  const prefixRows = await delegate.findMany({
    where: { AND: [scope, { OR: fields.map((f) => clause(f, 'startsWith', q)) }] },
    orderBy,
    take: LIMIT,
    select,
  });
  const taken = prefixRows.map((r) => r.id);
  const remaining = LIMIT - prefixRows.length;
  const fillRows = remaining
    ? await delegate.findMany({
        where: {
          AND: [scope, { OR: fields.map((f) => clause(f, 'contains', q)) }, ...(taken.length ? [{ id: { notIn: taken } }] : [])],
        },
        orderBy,
        take: remaining,
        select,
      })
    : [];
  return [...prefixRows, ...fillRows].map(shape);
}

/** Asset visibility for a scoped user — TEAM_LEADER: in their room or held by an employee of it;
 *  CALL_CENTER_MANAGER: any CALLCENTER room or held by an employee of one; ADMIN / MANAGER: everything.
 *  Same rule as GET /assets/:id (assets.routes.js scopeWhere), kept local like scan.routes.js does. */
function assetScopeWhere(scope) {
  if (!scope) return {};
  return scope.allCallCenter
    ? { OR: [{ room: { teamType: 'CALLCENTER' } }, { currentHolder: { room: { teamType: 'CALLCENTER' } } }] }
    : { OR: [{ roomId: scope.roomId }, { currentHolder: { roomId: scope.roomId } }] };
}

/** Employee visibility — the employee detail's rule (employees.routes.js scopeWhere): own room / CALLCENTER rooms. */
function employeeScopeWhere(scope) {
  if (!scope) return {};
  return scope.allCallCenter ? { room: { teamType: 'CALLCENTER' } } : { roomId: scope.roomId };
}

/* ───────────────────────────── the four searches ───────────────────────────── */

const ASSET_FIELDS = ['code', 'name', 'serialNumber', 'phoneDetail.imei', 'notes'];
const assetItem = (a) => ({ id: a.id, code: a.code, name: a.name, label: `${a.code} — ${a.name}`, href: `/assets/${a.id}` });
const searchAssets = (q, scope) =>
  searchType(prisma.asset, {
    q,
    scope: assetScopeWhere(scope),
    fields: ASSET_FIELDS,
    orderBy: [{ code: 'asc' }, { id: 'asc' }],
    select: { id: true, code: true, name: true },
    shape: assetItem,
  });

const EMPLOYEE_FIELDS = ['fullName', 'phoneContact', 'internalEmail', 'notes'];
/** An employee has no code: `code` stays null so every row of the palette has the same five keys. */
const employeeItem = (e) => ({ id: e.id, code: null, name: e.fullName, label: e.fullName, href: `/employees/${e.id}` });
const searchEmployees = (q, scope) =>
  searchType(prisma.employee, {
    q,
    scope: employeeScopeWhere(scope),
    fields: EMPLOYEE_FIELDS,
    orderBy: [{ fullName: 'asc' }, { id: 'asc' }],
    select: { id: true, fullName: true },
    shape: employeeItem,
  });

const ASSIGNMENT_FIELDS = ['assignmentCode'];
const assignmentItem = (a) => ({
  id: a.id,
  code: a.assignmentCode,
  name: a.employee.fullName,
  label: `${a.assignmentCode} — ${a.employee.fullName}`,
  href: `/assignments/${a.id}`,
});
const searchAssignments = (q, scope) =>
  searchType(prisma.assignment, {
    q,
    scope: assignmentScopeWhere(scope),
    fields: ASSIGNMENT_FIELDS,
    orderBy: [{ assignmentCode: 'asc' }, { id: 'asc' }],
    select: { id: true, assignmentCode: true, employee: { select: { fullName: true } } },
    shape: assignmentItem,
  });

const ACCOUNT_FIELDS = ['identifier', 'email', 'notes'];
/** Accounts have no detail page: the row navigates to the accounts list, which is where they are managed. */
const accountItem = (a) => ({
  id: a.id,
  code: a.identifier,
  name: a.email ?? a.identifier,
  label: a.email && a.email !== a.identifier ? `${a.identifier} — ${a.email}` : a.identifier,
  href: '/accounts',
});
const searchAccounts = (q) =>
  searchType(prisma.account, {
    q,
    scope: {},
    fields: ACCOUNT_FIELDS,
    orderBy: [{ identifier: 'asc' }, { id: 'asc' }],
    select: { id: true, identifier: true, email: true },
    shape: accountItem,
  });

// GET /api/v1/search?q=<1..100>
router.get(
  '/',
  read,
  validate({ query: searchQuery }),
  asyncHandler(async (req, res) => {
    const { q } = req.validQuery;
    const scope = roomScope(req.user);
    // The accounts list is refused by capability everywhere else; here a denied caller just gets nothing back
    // (the palette searches all four types in one request — see the header comment).
    const maySeeAccounts = can(req.user.role, 'accounts:read');
    const [assets, employees, assignments, accounts] = await Promise.all([
      searchAssets(q, scope),
      searchEmployees(q, scope),
      searchAssignments(q, scope),
      maySeeAccounts ? searchAccounts(q) : [],
    ]);
    res.json({ data: { assets, employees, assignments, accounts } });
  }),
);

module.exports = router;
