import { useCallback, useEffect, useRef, useState } from 'react'
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom'
import { Trans, useTranslation } from 'react-i18next'
import {
  BarChart3, Boxes, Building2, DatabaseBackup, DoorOpen, FileSpreadsheet, FolderTree, Hash, KeyRound, LayoutDashboard, LogOut, Menu,
  ClipboardList, ScanBarcode, ScrollText, Search, Trash2, Users, UserCog, X, type LucideIcon,
} from 'lucide-react'
import { useAuthStore, useUiStore } from '@/store/auth'
import { can, ROLE_LABEL, type RouteKey } from '@/lib/permissions'
import { signOut, useResetCacheOnLogout } from '@/features/auth/auth'
import { cn } from '@/lib/utils'
import { LanguageSwitcher } from '@/i18n/LanguageSwitcher'
import { ThemeSwitcher } from '@/components/layout/ThemeSwitcher'
import CommandPalette from '@/components/CommandPalette'

/** The palette's chord, spelled the way the keyboard has it: ⌘ on a Mac, Ctrl elsewhere. */
const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.userAgent)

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
      // Phase 23 FE-23 — the code counters behind every new asset/assignment number: ADMIN only.
      // The label lives in the `settings` namespace with the rest of the panel; no RouteKey exists for
      // it on purpose (permissions.ts belongs to no card), so the item declares the page's own gate.
      { to: '/settings/numbering', labelKey: 'settings:numbering.navLabel', icon: Hash, adminOnly: true },
      // Phase 14 FE-B — the backup file carries every record and the stored passwords: ADMIN only.
      // No RouteKey exists for it on purpose (permissions.ts is not this card's file), so the item
      // declares the same gate the page itself enforces.
      { to: '/settings/backup', labelKey: 'backup:navLabel', icon: DatabaseBackup, adminOnly: true },
      // Phase 14 FE-X — an import writes whole records too, so it sits next to Backup behind the same gate.
      { to: '/settings/import', labelKey: 'import:navLabel', icon: FileSpreadsheet, adminOnly: true },
      // Phase 15 FE-A — the only screen that deletes for good; ADMIN only, same gate as Backup / Import.
      { to: '/settings/purge', labelKey: 'bulk:navLabel', icon: Trash2, adminOnly: true },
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
      {/* Phase 19 FE-19A — the nav is the one scroll container that sits on the dark brand panel:
          .scrollbar-on-dark swaps the OS's light track for a 22% white thumb on nothing, and
          .scrollbar-gutter-stable reserves the 8px so the links do not shift when it appears. */}
      <nav className="scrollbar-on-dark scrollbar-gutter-stable flex-1 space-y-5 overflow-y-auto px-3 pb-4" aria-label={t('header.mainNav')}>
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

  // Phase 15 FE-W1 — the palette is mounted once here and opened from the header or Ctrl/⌘+K.
  const [searchOpen, setSearchOpen] = useState(false)
  const openSearch = useCallback(() => setSearchOpen(true), [])
  const closeSearch = useCallback(() => setSearchOpen(false), [])
  const shortcut = isMac ? '⌘K' : t('search:shortcut')

  useEffect(() => { setSidebarOpen(false) }, [loc.pathname, setSidebarOpen])

  // Phase 19 FE-19A — closing the drawer used to drop focus on <body>, so a phone user who tapped a
  // nav link landed at the top of the document with no target. Hand focus back to the hamburger.
  const menuBtnRef = useRef<HTMLButtonElement>(null)
  const wasOpen = useRef(sidebarOpen)
  useEffect(() => {
    if (wasOpen.current && !sidebarOpen) menuBtnRef.current?.focus()
    wasOpen.current = sidebarOpen
  }, [sidebarOpen])

  // Escape closes the drawer, like every other dialog in the app.
  useEffect(() => {
    if (!sidebarOpen) return
    const onKey = (e: globalThis.KeyboardEvent) => { if (e.key === 'Escape') setSidebarOpen(false) }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [sidebarOpen, setSidebarOpen])

  const logout = async () => {
    await signOut()
    nav('/login', { replace: true })
  }

  return (
    <div className="flex h-full overflow-hidden">
      {/* Desktop sidebar (document dir=rtl puts it on the right in Arabic with no extra class) */}
      <aside className="hidden w-64 shrink-0 overflow-hidden lg:block"><SidebarContent /></aside>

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
            <button ref={menuBtnRef} onClick={toggleSidebar} aria-label={t('nav:header.openMenu')} className="rounded-lg p-2 text-slate-600 hover:bg-slate-100"><Menu className="h-5 w-5" /></button>
            {/* Phase 11 FE-Q2 — the scanner one tap from anywhere on a phone, not buried in the drawer.
                Phase 19 FE-19A — the label is hidden under sm: at 390px seven header controls sat
                shoulder to shoulder and the Scan text was the widest of them. The icon keeps the
                one-tap promise; the words come back from 640px up. */}
            <NavLink to="/scan" aria-label={t('nav:header.scanCode')}
              className={({ isActive }) => cn('flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-sm font-medium transition sm:px-2.5',
                isActive ? 'bg-brand-50 text-brand-800' : 'text-slate-700 hover:bg-slate-100')}>
              <ScanBarcode className="h-5 w-5" /> <span className="hidden sm:inline">{t('nav:items.scan')}</span>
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
            {/* Phase 15 FE-W1 — the palette from a thumb: magnifier + "Search" on a desktop, the
                magnifier alone on a phone (the header is already crowded at 360 px). */}
            <button
              type="button"
              onClick={openSearch}
              aria-label={t('search:openLabel', { shortcut })}
              title={t('search:openLabel', { shortcut })}
              className="flex shrink-0 items-center gap-1.5 rounded-lg border border-slate-200 p-2 text-sm font-medium text-slate-600 transition hover:border-slate-300 hover:bg-slate-100 hover:text-slate-900 md:px-2.5 md:py-1.5"
            >
              <Search className="h-4 w-4" aria-hidden />
              <span className="hidden md:inline">{t('search:title')}</span>
              <kbd className="hidden rounded border border-slate-200 bg-slate-50 px-1 font-sans text-[10px] font-medium leading-4 text-slate-500 md:inline-block">{shortcut}</kbd>
            </button>
            <ThemeSwitcher />
            <LanguageSwitcher />
            <div className="hidden text-end leading-tight sm:block">
              <p className="text-sm font-medium text-slate-900">{user?.fullName}</p>
              <p className="text-xs text-slate-500">{user && t(`nav:roles.${user.role}`, { defaultValue: ROLE_LABEL[user.role] })}</p>
            </div>
            {/* Phase 19 FE-19A — the avatar is the user's initial only (the name/role block is
                already hidden below sm), so on a phone it was a 36px duplicate of the sign-out
                target; it stays from 640px up. */}
            <div className="hidden h-9 w-9 items-center justify-center rounded-full bg-brand-100 text-sm font-semibold text-brand-800 sm:flex">
              {user?.fullName?.slice(0, 1).toUpperCase()}
            </div>
            <button onClick={logout} aria-label={t('nav:header.signOut')} title={t('nav:header.signOut')} className="rounded-lg p-2 text-slate-500 hover:bg-slate-100 hover:text-slate-800"><LogOut className="h-4 w-4" /></button>
          </div>
        </header>
        {demo && <div className="bg-amber-100 px-4 py-1.5 text-center text-xs font-medium text-amber-900 dark:bg-amber-500/15 dark:text-amber-200 dark:bg-amber-500/20">{t('nav:demoBanner')}</div>}
        {/* The page column is the app's scroll container (the document never scrolls). `data-app-scroll`
            is what useScrollRestore looks for, so Back from a row lands on the same position
            (docs/PHASE_18_LIST_STATE.md, t_8feacf8f). Phase 19 FE-19A — the stable gutter keeps a
            long page from shifting 8px sideways when its scrollbar appears. */}
        <main data-app-scroll className="scrollbar-gutter-stable flex-1 overflow-y-auto">
          <div className="mx-auto w-full max-w-7xl px-4 py-6 sm:px-6 lg:px-8"><Outlet /></div>
        </main>
      </div>

      {/* Phase 15 FE-W1 — one palette for the whole app (Ctrl/⌘+K or the header button). */}
      <CommandPalette open={searchOpen} onOpen={openSearch} onClose={closeSearch} />
    </div>
  )
}
