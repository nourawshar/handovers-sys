import type { Role, User } from '@/api/types'

/** Route access per README §7 (access column). */
export type RouteKey =
  | 'dashboard'
  | 'assets'
  | 'assets.new'
  | 'assets.edit'
  | 'assets.detail'
  | 'assignments'
  | 'accounts'
  | 'employees'
  | 'rooms'
  | 'departments'
  | 'reports'
  | 'settings.categories'
  | 'settings.users'
  | 'settings.logs'
  | 'settings.backup'
  | 'settings.import'
  | 'settings.purge'

const ALL: Role[] = ['ADMIN', 'MANAGER', 'TEAM_LEADER', 'CALL_CENTER_MANAGER']
const ADMIN: Role[] = ['ADMIN']
const MGR: Role[] = ['ADMIN', 'MANAGER', 'CALL_CENTER_MANAGER']

/**
 * Phase 28 — IT_HELPDESK is the data-entry role (`server/src/middleware/rbac.js`): it opens every page the
 * read roles open, plus the write screens, and is refused Reports and all of Settings.
 *
 *   ALL_AND_HELPDESK  the read pages a help desk works in (everything the four other roles see, bar Reports)
 *   WRITERS           the screens that create / edit / hand over — Admin and the help desk (`*:write`)
 *   MGR_AND_HELPDESK  Rooms: read was MGR, and the help desk keeps rooms/teams up to date (`people:write`)
 */
const ALL_AND_HELPDESK: Role[] = [...ALL, 'IT_HELPDESK']
const WRITERS: Role[] = ['ADMIN', 'IT_HELPDESK']
const MGR_AND_HELPDESK: Role[] = [...MGR, 'IT_HELPDESK']

// NOTE: README §7 lists /reports as Manager/Admin, but §9 + contract §11 say Team Leaders can view
// reports within their own room scope (no export). We follow §9/§11 (R10): the route is open to ALL,
// and the ReportsPage hides scope pickers + export for TEAM_LEADER (server enforces the room scope).
export const ROUTE_ACCESS: Record<RouteKey, Role[]> = {
  dashboard: ALL_AND_HELPDESK,
  assets: ALL_AND_HELPDESK,
  'assets.new': WRITERS,
  'assets.edit': WRITERS,
  'assets.detail': ALL_AND_HELPDESK,
  assignments: ALL_AND_HELPDESK,
  // Phase 28 — the help desk files logins (`accounts:read` / `accounts:write`) but can never decrypt one.
  accounts: WRITERS,
  employees: ALL_AND_HELPDESK,
  rooms: MGR_AND_HELPDESK,
  departments: ALL_AND_HELPDESK,
  reports: ALL,
  'settings.categories': ADMIN,
  'settings.users': ADMIN,
  'settings.logs': ADMIN,
  // Phase 28 — these three used to rely on an in-page "admin only" card, which still rendered the
  // page (header, subtitle, the lot) to any role. The IT help desk must not see the Settings section
  // at all, so they get the same route guard as the rest.
  'settings.backup': ADMIN,
  'settings.import': ADMIN,
  'settings.purge': ADMIN,
}

export function can(role: Role | undefined | null, key: RouteKey): boolean {
  return !!role && ROUTE_ACCESS[key].includes(role)
}

/**
 * Phase 25 FE-25A — client mirror of `server/src/middleware/rbac.js`'s capability map. A capability is
 * not a route, so it does not belong in `ROUTE_ACCESS`: `reports:export` is the privilege the reports'
 * own exports use, and since BE-25A the asset list's export uses it too. The server is the authority —
 * this exists so the control can be shown and disabled honestly instead of vanishing (or 403-ing).
 */
export const CAPABILITIES = {
  'reports:export': ['ADMIN', 'MANAGER'],
  // Phase 28 — the write half of `server/src/middleware/rbac.js`, mirrored so a screen can gate a button by
  // what the server will actually allow instead of comparing `user.role === 'ADMIN'`. `accounts:decrypt` is
  // here for the same reason: the reveal eye must stay ADMIN-only while the help desk may edit the row.
  'inventory:write': ['ADMIN', 'IT_HELPDESK'],
  'people:write': ['ADMIN', 'IT_HELPDESK'],
  'accounts:write': ['ADMIN', 'IT_HELPDESK'],
  'accounts:decrypt': ['ADMIN'],
} as const satisfies Record<string, readonly Role[]>

export type Capability = keyof typeof CAPABILITIES

export function hasCapability(role: Role | undefined | null, capability: Capability): boolean {
  return !!role && (CAPABILITIES[capability] as readonly Role[]).includes(role)
}

export const isAdmin = (u?: User | null) => u?.role === 'ADMIN'

export const ROLE_LABEL: Record<Role, string> = {
  ADMIN: 'Admin',
  MANAGER: 'Manager',
  TEAM_LEADER: 'Team Leader',
  CALL_CENTER_MANAGER: 'Call Center Manager',
  IT_HELPDESK: 'IT Help Desk',
}

/** Role-aware landing page. Everyone lands on the dashboard; kept as a function so it can diverge per role. */
export function homeFor(role: Role | undefined | null): string {
  switch (role) {
    case 'ADMIN':
    case 'MANAGER':
    case 'TEAM_LEADER':
    case 'CALL_CENTER_MANAGER':
    case 'IT_HELPDESK':
      return '/dashboard'
    default:
      return '/login'
  }
}
