import { useState } from 'react'
import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import {
  ChevronDown, DatabaseBackup, PackagePlus, Printer, QrCode, ScanBarcode, Smartphone, TriangleAlert, type LucideIcon,
} from 'lucide-react'
import {
  useDashboardSummary,
  type DashboardActivityEntry,
  type DashboardBackups,
  type DashboardCounts,
  type DashboardRoomRow,
} from '@/api/hooks'
import { useAuthStore } from '@/store/auth'
import type { Role } from '@/api/types'
import { can, type RouteKey } from '@/lib/permissions'
import { Button, EmptyState, PageHeader, TableWrap } from '@/components/ui'
import { cn, fmtDate, fmtNum, titleCase } from '@/lib/utils'
import AttentionPanel, { timeAgo } from '@/components/AttentionPanel'
import ScanPanel from '@/components/ScanPanel'
import i18n from '@/i18n'

/**
 * Phase 20 FE-20A (docs/PHASE_20_DASHBOARD.md §3) — the dashboard, rebuilt around the one question it is
 * opened to answer: *what do I have to do today?*
 *
 * Blocks, top to bottom:
 *   1. Action bar — the five things an IT operator starts from, gated exactly like their sidebar/route.
 *   2. Needs attention — five cards (AttentionPanel), each a count, the worst example and "See all N".
 *   3. WhatsApp backups — the worst-first table, with days-since in red ≥7 / amber 4–6.
 *   4. Inventory by room — plus the headline totals from `counts`.
 *   5. Recent activity — the last ten audit rows, relative time and a link to the target.
 *   6. The scanner, moved below the blocks and collapsed to one row on a phone.
 *
 * Two rules shape the code:
 *  - **Every number comes from `GET /dashboard/summary`** (`useDashboardSummary`). The page used to make
 *    five list requests (`pageSize: 1`) just to print totals and it made a sixth for the attention panel;
 *    now there is one request, and no number on this page is computed by counting a fetched list.
 *  - **One failed request costs one strip, never the page.** The action bar and the scanner need no data,
 *    so a bad minute at the API leaves them working.
 *
 * Codes (A-900001, TR1, phone numbers) keep `.code` (direction: ltr; unicode-bidi: isolate) so they read
 * left-to-right inside an Arabic page; counters use `tabular-nums` so a column of digits lines up.
 */

/** One entry of the action bar. `access`/`adminOnly` mirror the sidebar's own gates, not a new rule. */
interface ActionDef {
  to: string
  labelKey: string
  icon: LucideIcon
  /** A RouteKey from permissions.ts — the exact gate the sidebar uses for the same page. */
  access?: RouteKey
  /** No RouteKey exists for these (the pages enforce it themselves), so the bar declares the same gate. */
  adminOnly?: boolean
  /** The page's highest-value action: filled, the rest are outline. */
  primary?: boolean
}

const ACTIONS: ActionDef[] = [
  // /phones/assign and /assignments/new are both RequireRole access="assets.new" in App.tsx.
  { to: '/phones/assign', labelKey: 'actions.assignPhone', icon: Smartphone, access: 'assets.new', primary: true },
  { to: '/assignments/new', labelKey: 'actions.assignAsset', icon: PackagePlus, access: 'assets.new' },
  // The scanner is open to everyone signed in (sidebar: access "dashboard", server: inventory:read).
  { to: '/scan', labelKey: 'actions.scan', icon: ScanBarcode, access: 'dashboard' },
  // /assets/labels sits outside AppLayout and is not gated in the router either: everyone signed in.
  { to: '/assets/labels', labelKey: 'actions.printLabels', icon: Printer },
  // The backup file carries every record and the stored passwords: ADMIN only, like the sidebar item.
  { to: '/settings/backup', labelKey: 'actions.backup', icon: DatabaseBackup, adminOnly: true },
]

/* ───────────────────────────── shared pieces ───────────────────────────── */

/** A card with a header row — the shape every block below shares. */
function Section({
  id, title, description, aside, bodyClassName, children,
}: {
  id: string
  title: string
  description?: React.ReactNode
  aside?: React.ReactNode
  bodyClassName?: string
  children: React.ReactNode
}) {
  return (
    <section className="card mb-6" aria-labelledby={id}>
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1 border-b border-slate-200 px-4 py-3 sm:px-5">
        <div className="min-w-0">
          <h2 id={id} className="text-sm font-semibold text-slate-900">{title}</h2>
          {description && <div className="mt-0.5 text-xs text-slate-500">{description}</div>}
        </div>
        {aside && <div className="shrink-0 text-xs text-slate-500">{aside}</div>}
      </div>
      <div className={bodyClassName}>{children}</div>
    </section>
  )
}

/** A block-level loading placeholder: the same card, the same row rhythm, so the page does not jump. */
function BlockSkeleton({ rows = 5, id, title }: { id: string; title: string; rows?: number }) {
  const { t } = useTranslation('dashboard')
  return (
    <Section id={id} title={title} bodyClassName="px-4 py-3 sm:px-5" >
      <div className="space-y-3" aria-busy="true" aria-label={t('loading')}>
        {Array.from({ length: rows }).map((_, i) => (
          <div key={i} className="flex items-center gap-3">
            <span className="h-3.5 w-1/4 animate-pulse rounded bg-slate-100" />
            <span className="h-3.5 w-1/5 animate-pulse rounded bg-slate-50" />
            <span className="ms-auto h-3.5 w-16 animate-pulse rounded bg-slate-100" />
          </div>
        ))}
      </div>
    </Section>
  )
}

/**
 * Audit codes are dotted (`assignment.create`) and their translated sentence already exists in the
 * `settings` namespace (Phase 14's audit log prints the very same list) — so it is read from there instead
 * of being copied into three more files. An unknown code falls back to itself, never to a blank cell.
 */
const ACTION_KEYS: Record<string, string> = {
  // `assignment.return` is a leaf in the file, so this one code needs its own name.
  'assignment.return.photo.upload': 'assignment.return_photo.upload',
}

function actionLabel(code: string): string {
  if (!code) return '—'
  const key = `settings:actions.${ACTION_KEYS[code] ?? code}`
  return i18n.exists(key) ? i18n.t(key) : titleCase(code.replace(/\./g, ' '))
}

/** `20` / `08` as a muted zero: a room nobody uses should not draw the eye like a busy one. */
const Num = ({ value, muted }: { value: number; muted?: boolean }) => (
  <span className={cn('tabular-nums', muted && 'text-slate-400')}>{fmtNum(value)}</span>
)

/* ───────────────────────────── 1. the action bar ───────────────────────────── */

function ActionBar({ role }: { role?: Role }) {
  const { t } = useTranslation('dashboard')
  const items = ACTIONS.filter((a) => (a.access ? can(role, a.access) : a.adminOnly ? role === 'ADMIN' : true))
  if (!items.length) return null
  return (
    <nav aria-label={t('actions.title')} className="mb-5">
      <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap">
        {items.map(({ to, labelKey, icon: Icon, primary }, i) => (
          <Link
            key={to}
            to={to}
            className={cn(
              'inline-flex items-center justify-center gap-2 rounded-xl px-3.5 py-2.5 text-sm font-medium transition sm:justify-start',
              // Five actions over two columns leave one orphan; it takes the whole row instead.
              i === items.length - 1 && items.length % 2 === 1 && 'col-span-2 sm:col-span-1',
              primary
                ? 'bg-brand-600 text-white shadow-sm hover:bg-brand-700'
                : 'border border-slate-200 bg-white text-slate-700 shadow-sm hover:border-brand-300 hover:bg-brand-50 hover:text-brand-800',
            )}
          >
            <Icon className={cn('h-4 w-4 shrink-0', !primary && 'text-brand-700')} aria-hidden />
            {t(labelKey)}
          </Link>
        ))}
      </div>
    </nav>
  )
}

/* ───────────────────────────── 3. WhatsApp backups ───────────────────────────── */

/**
 * Days since the last backup, in the colours the owner asked for: red from 7 days (stale — the same 7-day
 * line the server's `stale` count and `waBackupStale=1` filter use), amber 4–6 (about to go stale), plain
 * below that. A phone that was never backed up is red and says so in words, not only in colour.
 *
 * The two urgent states are chips, not bare coloured digits: a column of chips is scannable at a glance,
 * and the colour is the same wash-plus-300 recipe the Badge component uses, so it survives dark mode.
 */
function DaysSince({ days }: { days: number | null }) {
  const { t } = useTranslation('dashboard')
  if (days === null) {
    return (
      <span className="inline-flex items-center rounded-full bg-red-50 px-2 py-0.5 text-xs font-semibold text-red-700 ring-1 ring-inset ring-red-600/20 dark:bg-red-500/15 dark:text-red-300 dark:ring-red-400/25">
        <span className="sr-only">{t('backups.needsBackup')}: </span>{t('backups.never')}
      </span>
    )
  }
  if (days >= 4) {
    const stale = days >= 7
    return (
      <span className={cn(
        'inline-flex items-center rounded-full px-2 py-0.5 text-xs font-semibold tabular-nums ring-1 ring-inset',
        stale
          ? 'bg-red-50 text-red-700 ring-red-600/20 dark:bg-red-500/15 dark:text-red-300 dark:ring-red-400/25'
          : 'bg-amber-50 text-amber-800 ring-amber-600/20 dark:bg-amber-500/15 dark:text-amber-300 dark:ring-amber-400/25',
      )}>
        {stale && <span className="sr-only">{t('backups.needsBackup')}: </span>}
        {fmtNum(days)}
      </span>
    )
  }
  return <span className="tabular-nums text-slate-600">{fmtNum(days)}</span>
}

function BackupsBlock({ data, isLoading }: { data?: DashboardBackups; isLoading: boolean }) {
  const { t } = useTranslation('dashboard')
  const id = 'backups-heading'
  if (isLoading && !data) return <BlockSkeleton id={id} title={t('backups.title')} rows={3} />
  if (!data) return null
  const ok = Math.max(0, data.total - data.stale)
  return (
    <Section
      id={id}
      title={t('backups.title')}
      // The caption answers "is this a problem?" before the reader finds Sofia's 209: N of M are fine. On a
      // fresh install there is nothing to ratio yet — the empty state below says it better than "0 of 0".
      description={data.total > 0 ? t('backups.caption', { ok: fmtNum(ok), total: fmtNum(data.total) }) : undefined}
    >
      {data.rows.length === 0 ? (
        <EmptyState title={t('backups.empty')} />
      ) : (
        <TableWrap>
          <thead>
            <tr>
              <th className="th">{t('backups.colEmployee')}</th>
              <th className="th hidden sm:table-cell">{t('backups.colRoom')}</th>
              <th className="th hidden sm:table-cell">{t('backups.colNumber')}</th>
              <th className="th hidden md:table-cell">{t('backups.colLastBackup')}</th>
              <th className="th text-end">{t('backups.colDays')}</th>
              <th className="th hidden text-end sm:table-cell">{t('backups.colStorage')}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {data.rows.map((row) => (
              <tr key={row.assignmentId} className="transition hover:bg-slate-50">
                <td className="td">
                  {/* The row's destination is the assignment it belongs to. */}
                  {row.href
                    ? <Link to={row.href} className="font-medium text-brand-700 hover:underline">{row.employee}</Link>
                    : <span className="font-medium text-slate-800">{row.employee}</span>}
                  <span className="mt-0.5 block text-xs text-slate-500">
                    <span className="code">{row.assignmentCode}</span>
                    {/* Below sm the number column is dropped; the number rides along here instead, so a phone
                        still shows the three things it needs (who, which phone, how stale) without a side-scroll. */}
                    {row.phoneNumber && <span className="code ms-2 sm:hidden">{row.phoneNumber}</span>}
                  </span>
                </td>
                <td className="td hidden sm:table-cell">{row.room ? <span className="code">{row.room}</span> : '—'}</td>
                <td className="td hidden sm:table-cell">{row.phoneNumber ? <span className="code">{row.phoneNumber}</span> : '—'}</td>
                <td className="td hidden whitespace-nowrap md:table-cell">{fmtDate(row.lastBackupAt)}</td>
                <td className="td text-end"><DaysSince days={row.daysSince} /></td>
                <td className="td hidden whitespace-nowrap text-end tabular-nums sm:table-cell">
                  {row.gbUsed === null || row.gbTotal === null
                    ? t('backups.dash')
                    : t('backups.storage', { used: fmtNum(row.gbUsed), total: fmtNum(row.gbTotal) })}
                </td>
              </tr>
            ))}
          </tbody>
        </TableWrap>
      )}
    </Section>
  )
}

/* ───────────────────────────── 4. inventory by room ───────────────────────────── */

/** The headline totals, printed once, above the per-room breakdown they add up to. */
function countsLine(t: (k: string, o?: Record<string, unknown>) => string, counts: DashboardCounts, writtenOff: number): string {
  const pairs: [string, number][] = [
    ['counts.assets', counts.assets],
    ['counts.available', counts.available],
    ['counts.assigned', counts.assigned],
    ['counts.phones', counts.phones],
    ['counts.employees', counts.employees],
  ]
  const parts = pairs.map(([key, value]) => `${t(key)} ${fmtNum(value)}`)
  if (writtenOff > 0) parts.push(t('counts.writtenOff', { n: fmtNum(writtenOff) }))
  return parts.join(' · ')
}

function RoomsBlock({ rows, counts, writtenOff, isLoading }: {
  rows?: DashboardRoomRow[]
  counts?: DashboardCounts
  writtenOff: number
  isLoading: boolean
}) {
  const { t } = useTranslation('dashboard')
  const id = 'rooms-heading'
  if (isLoading && !rows) return <BlockSkeleton id={id} title={t('rooms.title')} rows={5} />
  if (!rows) return null
  // Counts and rows are two halves of one answer: the numbers are the totals, the table is where they sit.
  const description = counts ? countsLine(t, counts, writtenOff) : undefined
  return (
    <Section id={id} title={t('rooms.title')} description={description}>
      {rows.length === 0 ? (
        <EmptyState title={t('rooms.empty')} />
      ) : (
        <TableWrap>
          <thead>
            <tr>
              <th className="th">{t('rooms.colRoom')}</th>
              <th className="th text-end">{t('rooms.colEmployees')}</th>
              <th className="th text-end">{t('rooms.colAssets')}</th>
              <th className="th text-end">{t('rooms.colAssigned')}</th>
              <th className="th text-end">{t('rooms.colPhones')}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {rows.map((room) => (
              // Zero-count rooms are listed on purpose: "TR4 has no assets" is an answer, not a gap.
              <tr key={room.roomId} className="transition hover:bg-slate-50">
                <td className="td font-medium"><span className="code">{room.code}</span></td>
                <td className="td text-end"><Num value={room.employees} muted={room.employees === 0} /></td>
                <td className="td text-end"><Num value={room.assets} muted={room.assets === 0} /></td>
                <td className="td text-end"><Num value={room.assigned} muted={room.assigned === 0} /></td>
                <td className="td text-end"><Num value={room.phones} muted={room.phones === 0} /></td>
              </tr>
            ))}
          </tbody>
        </TableWrap>
      )}
    </Section>
  )
}

/* ───────────────────────────── 5. recent activity ───────────────────────────── */

function ActivityBlock({ entries, isLoading, canViewAll }: { entries?: DashboardActivityEntry[]; isLoading: boolean; canViewAll: boolean }) {
  const { t } = useTranslation('dashboard')
  const id = 'activity-heading'
  if (isLoading && !entries) return <BlockSkeleton id={id} title={t('activity.title')} rows={5} />
  if (!entries) return null
  return (
    <Section
      id={id}
      title={t('activity.title')}
      aside={canViewAll ? <Link to="/settings/logs" className="font-medium text-brand-700 hover:underline">{t('activity.viewAll')}</Link> : undefined}
    >
      {entries.length === 0 ? (
        <EmptyState title={t('activity.empty')} />
      ) : (
        <ul className="divide-y divide-slate-100">
          {entries.map((entry) => (
            <li key={entry.id} className="flex items-center justify-between gap-3 px-4 py-2.5 sm:px-5">
              <div className="min-w-0">
                <p className="truncate text-sm text-slate-800">
                  <span className="font-medium">{actionLabel(entry.action)}</span>
                  {entry.summary && (
                    <>
                      <span className="px-1.5 text-slate-300" aria-hidden>·</span>
                      {/* The target names the record; the link is where that record lives. */}
                      {entry.href
                        ? <Link to={entry.href} className="code text-brand-700 hover:underline">{entry.summary}</Link>
                        : <span className="code text-slate-600">{entry.summary}</span>}
                    </>
                  )}
                </p>
                <p className="mt-0.5 truncate text-xs text-slate-500">{entry.actor ?? '—'}</p>
              </div>
              <time dateTime={entry.at ?? undefined} className="shrink-0 whitespace-nowrap text-xs text-slate-400">
                {timeAgo(entry.at, t)}
              </time>
            </li>
          ))}
        </ul>
      )}
    </Section>
  )
}

/* ───────────────────────────── 6. the scanner ───────────────────────────── */

/** Open on a desktop, one collapsed row on a phone (the owner's "compact on mobile"). */
const defaultScannerOpen = () => (typeof window === 'undefined' ? true : window.matchMedia('(min-width: 640px)').matches)

function ScannerCard() {
  const { t } = useTranslation('dashboard')
  const [open, setOpen] = useState(defaultScannerOpen)
  return (
    <section className="card mb-6" aria-labelledby="scan-heading">
      <div className="flex items-center gap-2 px-4 py-2.5 sm:px-5">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          aria-controls="scan-body"
          aria-label={t('scanToggle')}
          className="flex min-w-0 flex-1 items-center gap-2 rounded-lg text-start text-sm font-semibold text-slate-900 hover:text-brand-800"
        >
          <QrCode className="h-4 w-4 shrink-0 text-brand-600" aria-hidden />
          <span id="scan-heading" className="truncate">{t('scanSticker')}</span>
          <ChevronDown className={cn('h-4 w-4 shrink-0 text-slate-400 transition', open && 'rotate-180')} aria-hidden />
        </button>
        <Link to="/scan" className="shrink-0 text-xs font-medium text-brand-700 hover:underline">{t('openScanner')}</Link>
      </div>
      {open && (
        <div id="scan-body" className="border-t border-slate-200 px-3 py-3 sm:px-5 sm:py-4">
          <ScanPanel heading={false} autoFocus={false} className="max-w-none" />
        </div>
      )}
    </section>
  )
}

/* ───────────────────────────── the page ───────────────────────────── */

export default function DashboardPage() {
  const { t } = useTranslation(['dashboard', 'common'])
  const user = useAuthStore((s) => s.user)
  const role = user?.role
  const summary = useDashboardSummary()
  const data = summary.data

  return (
    <>
      <PageHeader
        title={t('welcome', { name: user?.fullName?.split(' ')[0] ?? '' })}
        subtitle={role === 'TEAM_LEADER' && user?.room ? t('scopedSubtitle', { room: user.room.code }) : t('subtitle')}
      />

      <ScannerCard />

      <ActionBar role={role} />

      {/* A refresh that failed while we still hold numbers: keep the numbers, say they are old, offer retry. */}
      {summary.isError && data && (
        <div role="status" className="card mb-5 flex flex-wrap items-center justify-between gap-3 border-amber-200 bg-amber-50 px-4 py-3 dark:border-amber-500/30 dark:bg-amber-500/15">
          <p className="flex items-center gap-2 text-sm text-amber-900 dark:text-amber-200">
            <TriangleAlert className="h-4 w-4 shrink-0" aria-hidden /> {t('error')}
          </p>
          <Button size="sm" variant="secondary" loading={summary.isFetching} onClick={() => void summary.refetch()}>
            {t('common:retry')}
          </Button>
        </div>
      )}

      <AttentionPanel
        data={data?.attention}
        asOf={data?.asOf}
        isLoading={summary.isLoading}
        isError={summary.isError}
        isRetrying={summary.isFetching}
        onRetry={() => void summary.refetch()}
      />

      <BackupsBlock data={data?.backups} isLoading={summary.isLoading} />
      <RoomsBlock rows={data?.byRoom} counts={data?.counts} writtenOff={data?.health.disposed ?? 0} isLoading={summary.isLoading} />
      <ActivityBlock entries={data?.activity} isLoading={summary.isLoading} canViewAll={can(role, 'settings.logs')} />
    </>
  )
}
