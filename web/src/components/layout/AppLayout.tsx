import { useEffect } from 'react'
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom'
import { Trans, useTranslation } from 'react-i18next'
import {
  BarChart3, Boxes, Building2, DatabaseBackup, DoorOpen, FileSpreadsheet, FolderTree, KeyRound, LayoutDashboard, LogOut, Menu,
  ClipboardList, ScanBarcode, ScrollText, Users, UserCog, X, type LucideIcon,
} from 'lucide-react'
import { useAuthStore, useUiStore } from '@/store/auth'
import { can, ROLE_LABEL, type RouteKey } from '@/lib/permissions'
import { signOut, useResetCacheOnLogout } from '@/features/auth/auth'
import { cn } from '@/lib/utils'
import { LanguageSwitcher } from '@/i18n/LanguageSwitcher'

interface NavItem { to: string; labelKey: string; icon: LucideIcon; access?: RouteKey; adminOnly?: boolean }
interface NavGroup { titleKey: string; items: NavItem[] }

/** Keys, not sentences: the sidebar reads its labels out of `nav` at render time (Phase 13). */
const NAV: NavGroup[] = [
  {
    titleKey: 'groups.overview',
    items: [
      { to: '/dashboard', labelKey: 'items.dashboard', icon: LayoutDashboard, access: 'dashboard' },
      // Phase 11 FE-Q2 — first in the list so the drawer opens on it (thumb reach). The server's
      // `inventory:read` for /scan/resolve covers exactly the roles that may open the dashboard.
      { to: '/scan', labelKey: 'items.scan', icon: ScanBarcode, access: 'dashboard' },
    ],
  },
  {
    titleKey: 'groups.inventory',
    items: [
      { to: '/assets', labelKey: 'items.assets', icon: Boxes, access: 'assets' },
      { to: '/accounts', labelKey: 'items.accounts', icon: KeyRound, access: 'accounts' },
    ],
  },
  {
    titleKey: 'groups.handover',
    items: [{ to: '/assignments', labelKey: 'items.assignments', icon: ClipboardList, access: 'assignments' }],
  },
  {
    titleKey: 'groups.people',
    items: [
      { to: '/employees', labelKey: 'items.employees', icon: Users, access: 'employees' },
      { to: '/rooms', labelKey: 'items.rooms', icon: DoorOpen, access: 'rooms' },
      { to: '/departments', labelKey: 'items.departments', icon: Building2, access: 'departments' },
    ],
  },
  {
    titleKey: 'groups.insights',
    items: [{ to: '/reports', labelKey: 'items.reports', icon: BarChart3, access: 'reports' }],
  },
  {
    titleKey: 'groups.settings',
    items: [
      { to: '/settings/categories', labelKey: 'items.categories', icon: FolderTree, access: 'settings.categories' },
      { to: '/settings/users', labelKey: 'items.users', icon: UserCog, access: 'settings.users' },
      // Phase 14 FE-B — the backup file carries every record and the stored passwords: ADMIN only.
      // No RouteKey exists for it on purpose (permissions.ts is not this card's file), so the item
      // declares the same gate the page itself enforces.
      { to: '/settings/backup', labelKey: 'backup:navLabel', icon: DatabaseBackup, adminOnly: true },
      // Phase 14 FE-X — an import writes whole records too, so it sits next to Backup behind the same gate.
      { to: '/settings/import', labelKey: 'import:navLabel', icon: FileSpreadsheet, adminOnly: true },
      { to: '/settings/logs', labelKey: 'items.logs', icon: ScrollText, access: 'settings.logs' },
    ],
  },
]

function SidebarContent({ onNavigate }: { onNavigate?: () => void }) {
  const { t } = useTranslation('nav')
  const user = useAuthStore((s) => s.user)
  const groups = NAV.map((g) => ({
    ...g,
    items: g.items.filter((i) => (i.access ? can(user?.role, i.access) : i.adminOnly ? user?.role === 'ADMIN' : true)),
  })).filter((g) => g.items.length)
  return (
    <div className="flex h-full flex-col bg-brand-900 text-brand-50">
      <div className="flex h-16 items-center gap-2 px-5">
        <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-white/10 ring-1 ring-white/20"><Boxes className="h-4 w-4" /></div>
        <span className="text-base font-semibold tracking-tight">{t('brand')}</span>
      </div>
      <nav className="flex-1 space-y-5 overflow-y-auto px-3 pb-4" aria-label={t('header.mainNav')}>
        {groups.map((g) => (
          <div key={g.titleKey}>
            <p className="mb-1 px-2 text-[11px] font-semibold uppercase tracking-wider text-brand-300/80">{t(g.titleKey)}</p>
            <ul className="space-y-0.5">
              {g.items.map((i) => (
                <li key={i.to}>
                  <NavLink
                    to={i.to}
                    onClick={onNavigate}
                    className={({ isActive }) => cn(
                      'flex items-center gap-3 rounded-lg px-2.5 py-2 text-sm font-medium transition',
                      isActive ? 'bg-white/15 text-white' : 'text-brand-100 hover:bg-white/10 hover:text-white')}
                  >
                    <i.icon className="h-4 w-4 shrink-0" /> {t(i.labelKey)}
                  </NavLink>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </nav>
      {/* Phase 13 — the same switcher on desktop (sidebar) and inside the mobile drawer. */}
      <div className="border-t border-white/10 p-3">
        <LanguageSwitcher variant="select" onDark className="w-full" />
      </div>
    </div>
  )
}

export default function AppLayout() {
  const { t } = useTranslation()
  const user = useAuthStore((s) => s.user)
  const demo = useAuthStore((s) => s.demo)
  const { sidebarOpen, setSidebarOpen, toggleSidebar } = useUiStore()
  const nav = useNavigate()
  const loc = useLocation()
  useResetCacheOnLogout()

  useEffect(() => { setSidebarOpen(false) }, [loc.pathname, setSidebarOpen])

  const logout = async () => {
    await signOut()
    nav('/login', { replace: true })
  }

  return (
    <div className="flex h-full">
      {/* Desktop sidebar (document dir=rtl puts it on the right in Arabic with no extra class) */}
      <aside className="hidden w-64 shrink-0 lg:block"><SidebarContent /></aside>

      {/* Mobile drawer */}
      {sidebarOpen && (
        <div className="fixed inset-0 z-40 lg:hidden" role="dialog" aria-modal="true">
          <div className="absolute inset-0 bg-slate-900/50" onClick={() => setSidebarOpen(false)} />
          <div className="absolute inset-y-0 start-0 w-64 shadow-xl">
            <SidebarContent onNavigate={() => setSidebarOpen(false)} />
            <button onClick={() => setSidebarOpen(false)} aria-label={t('nav:header.closeMenu')} className="absolute end-2 top-4 rounded p-1 text-brand-100 hover:bg-white/10"><X className="h-5 w-5" /></button>
          </div>
        </div>
      )}

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-16 shrink-0 items-center justify-between border-b border-slate-200 bg-white px-4 sm:px-6">
          <div className="flex items-center gap-1 lg:hidden">
            <button onClick={toggleSidebar} aria-label={t('nav:header.openMenu')} className="rounded-lg p-2 text-slate-600 hover:bg-slate-100"><Menu className="h-5 w-5" /></button>
            {/* Phase 11 FE-Q2 — the scanner one tap from anywhere on a phone, not buried in the drawer. */}
            <NavLink to="/scan" aria-label={t('nav:header.scanCode')}
              className={({ isActive }) => cn('flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-sm font-medium transition',
                isActive ? 'bg-brand-50 text-brand-800' : 'text-slate-700 hover:bg-slate-100')}>
              <ScanBarcode className="h-5 w-5" /> {t('nav:items.scan')}
            </NavLink>
          </div>
          <div className="hidden text-sm text-slate-500 lg:block">
            {user?.role === 'TEAM_LEADER' && user.room
              /* The room code stays LTR inside the Arabic sentence. */
              ? <Trans ns="nav" i18nKey="header.scopedToRoom" values={{ room: user.room.code }}
                  components={{ room: <span dir="ltr" className="font-semibold text-slate-800" /> }} />
              : t('nav:header.clinicIt')}
          </div>
          <div className="flex items-center gap-2 sm:gap-3">
            <LanguageSwitcher />
            <div className="hidden text-end leading-tight sm:block">
              <p className="text-sm font-medium text-slate-900">{user?.fullName}</p>
              <p className="text-xs text-slate-500">{user && t(`nav:roles.${user.role}`, { defaultValue: ROLE_LABEL[user.role] })}</p>
            </div>
            <div className="flex h-9 w-9 items-center justify-center rounded-full bg-brand-100 text-sm font-semibold text-brand-800">
              {user?.fullName?.slice(0, 1).toUpperCase()}
            </div>
            <button onClick={logout} aria-label={t('nav:header.signOut')} title={t('nav:header.signOut')} className="rounded-lg p-2 text-slate-500 hover:bg-slate-100 hover:text-slate-800"><LogOut className="h-4 w-4" /></button>
          </div>
        </header>
        {demo && <div className="bg-amber-100 px-4 py-1.5 text-center text-xs font-medium text-amber-900">{t('nav:demoBanner')}</div>}
        <main className="flex-1 overflow-y-auto">
          <div className="mx-auto w-full max-w-7xl px-4 py-6 sm:px-6 lg:px-8"><Outlet /></div>
        </main>
      </div>
    </div>
  )
}
