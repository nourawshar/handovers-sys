import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import {
  ArrowRight, CalendarClock, CircleCheck, CloudOff, ImageOff, PackageX, TriangleAlert, Wrench, type LucideIcon,
} from 'lucide-react'
import type { AttentionGroupKey, AttentionItem, DashboardAttention, DashboardAttentionGroup } from '@/api/hooks'
import { Button } from '@/components/ui'
import { activeLocale } from '@/i18n'
import { cn, fmtDate, fmtNum } from '@/lib/utils'

/**
 * Phase 20 FE-20A (docs/PHASE_20_DASHBOARD.md §3, block 2) — the dashboard's **Needs attention** block.
 *
 * It is the reason the dashboard exists: five things the operator has to act on, each one a count, the
 * worst example, and a way into the filtered list that holds them.
 *
 * What changed from Phase 15 (and why):
 *  - **All five cards are always drawn.** A group at zero used to collapse into a footnote, which made the
 *    page look broken on a quiet day; now it is a card that says "Nothing here" and links nowhere. The
 *    block reads the same on a fresh install as it does on a bad week.
 *  - **The card is not one big link any more.** It carries two kinds of destination — a row (that one
 *    record) and "See all N" (the filtered list) — and a link inside a link is not clickable. The row
 *    goes to `item.href`, the footer to `group.seeAllHref`; both are in-app paths out of the API.
 *  - **No `GET /attention` of its own.** The groups arrive inside `GET /dashboard/summary` with the rest
 *    of the page (props below), so the counts here are the same numbers the tables print — one request,
 *    no block that can disagree with another.
 *
 * Strings: the group titles and the POOR/DAMAGED condition words live in the `attention` namespace
 * (Phase 15, already translated); everything this card adds is in `dashboard`.
 */

interface GroupDef {
  key: AttentionGroupKey
  icon: LucideIcon
  /** Icon chip colours: amber = act today, red = damaged, slate = bookkeeping (Phase 19 dark twins). */
  chip: string
}

/** The five groups, in the order the dashboard reads them (the backend sends the same five keys). */
const GROUPS: GroupDef[] = [
  { key: 'overdueReturns', icon: CalendarClock, chip: 'bg-amber-50 text-amber-700 dark:bg-amber-500/15 dark:text-amber-300' },
  { key: 'staleBackups', icon: CloudOff, chip: 'bg-amber-50 text-amber-700 dark:bg-amber-500/15 dark:text-amber-300' },
  { key: 'unreturnedOpen', icon: PackageX, chip: 'bg-sky-50 text-sky-700 dark:bg-sky-500/15 dark:text-sky-300' },
  { key: 'poorCondition', icon: Wrench, chip: 'bg-red-50 text-red-700 dark:bg-red-500/15 dark:text-red-300' },
  { key: 'missingPhotos', icon: ImageOff, chip: 'bg-slate-100 text-slate-600 dark:bg-slate-500/15 dark:text-slate-300' },
]

/** An empty group — what a card reads before the first answer and for a group the server did not send. */
const EMPTY_GROUP: DashboardAttentionGroup = { count: 0, items: [], seeAllHref: '#' }

/** A meta value as text, or '' when the server did not send it. */
const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '')

type Translate = (key: string) => string

/** Cached per locale: `RelativeTimeFormat` construction is not free and this runs per row. */
let relCache: { locale: string; rtf: Intl.RelativeTimeFormat } | null = null

/**
 * "3 hours ago" / "209 days ago" / "yesterday" in the active language, with **Latin digits** in Arabic
 * (`activeLocale()` is `ar-u-nu-latn…`) — the same rule the dates and the counters follow (Phase 13).
 *
 * Days are used all the way to two years instead of jumping to months, because "last backup 209 days ago"
 * is the sentence that makes a stale phone obvious; a month count would round it into "6 months".
 * Anything unparseable falls back to the plain date rather than throwing on the dashboard.
 */
export function timeAgo(at: string | null | undefined, t: Translate): string {
  if (!at) return '—'
  const ms = new Date(at).getTime()
  if (!Number.isFinite(ms)) return at
  const seconds = (Date.now() - ms) / 1000
  if (!Number.isFinite(seconds) || seconds < 45) return t('justNow')
  try {
    if (!relCache || relCache.locale !== activeLocale()) {
      relCache = { locale: activeLocale(), rtf: new Intl.RelativeTimeFormat(activeLocale(), { numeric: 'auto' }) }
    }
    const { rtf } = relCache
    if (seconds < 3600) return rtf.format(-Math.round(seconds / 60), 'minute')
    if (seconds < 86_400) return rtf.format(-Math.round(seconds / 3600), 'hour')
    const days = Math.round(seconds / 86_400)
    if (days < 730) return rtf.format(-days, 'day')
    return rtf.format(-Math.round(days / 365), 'year')
  } catch {
    return fmtDate(at)
  }
}

/**
 * The one line of "worst example" a card prints: the item's own `label` (the server composes
 * `CODE — name`) plus the fact that makes it urgent — how late, how old the backup, how bad the
 * condition. Dates stay dates and never get baked into a translated sentence on the server.
 */
function worstLine(t: Translate, key: AttentionGroupKey, item: AttentionItem): string {
  const meta = item.meta
  switch (key) {
    case 'overdueReturns': {
      const d = str(meta.expectedReturnAt)
      return d ? `${item.label} · ${t('attention.hint.expected').replace('{{date}}', fmtDate(d))}` : item.label
    }
    case 'staleBackups': {
      const when = str(meta.wa1BackupDate)
      const extra = when ? timeAgo(when, t) : t('attention.hint.neverBackedUp')
      return `${item.label} · ${t('attention.hint.lastBackup').replace('{{when}}', extra)}`
    }
    case 'unreturnedOpen': {
      const who = str(meta.employee)
      return who ? `${item.label} · ${who}` : item.label
    }
    case 'poorCondition': {
      const c = str(meta.condition)
      // Only POOR / DAMAGED reach this group; an unknown enum still prints as itself.
      return c ? `${item.label} · ${t(`attention:condition.${c}`)}` : item.label
    }
    case 'missingPhotos': {
      const extra = str(meta.holder) || str(meta.room)
      return extra ? `${item.label} · ${extra}` : item.label
    }
    default:
      return item.label
  }
}

export interface AttentionPanelProps {
  /** The five groups from `GET /dashboard/summary`; absent while the first answer is in flight. */
  data?: DashboardAttention
  /** The server's timestamp for that answer ("as of 20:40"), printed next to the heading. */
  asOf?: string | null
  isLoading: boolean
  isError: boolean
  /** A retry is in flight (the strip's button shows a spinner instead of double-firing). */
  isRetrying?: boolean
  onRetry: () => void
}

export default function AttentionPanel({ data, asOf, isLoading, isError, isRetrying, onRetry }: AttentionPanelProps) {
  const { t } = useTranslation(['dashboard', 'attention', 'common'])

  const groupOf = (key: AttentionGroupKey): DashboardAttentionGroup => data?.[key] ?? EMPTY_GROUP
  const total = GROUPS.reduce((n, g) => n + groupOf(g.key).count, 0)

  return (
    <section className="mb-6" aria-labelledby="attention-heading">
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h2 id="attention-heading" className="text-sm font-semibold text-slate-900">{t('attention.title')}</h2>
        {asOf && <span className="text-xs text-slate-400">{t('asOf', { time: fmtDate(asOf, true) })}</span>}
      </div>

      {isLoading && !data ? (
        // The same grid, the same card height as the real thing: nothing jumps when the numbers land.
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 md:grid-cols-3 xl:grid-cols-5" aria-busy="true" aria-label={t('attention.loading')}>
          {GROUPS.map((g) => (
            <div key={g.key} className="card min-h-[10rem] p-3.5 sm:p-4">
              <div className="mb-2.5 flex items-center justify-between gap-2">
                <span className="h-8 w-8 animate-pulse rounded-lg bg-slate-100" />
                <span className="h-6 w-7 animate-pulse rounded bg-slate-100" />
              </div>
              <span className="block h-3.5 w-24 animate-pulse rounded bg-slate-100" />
              <span className="mt-2.5 block h-3 w-full animate-pulse rounded bg-slate-50" />
              <span className="mt-1.5 block h-3 w-2/3 animate-pulse rounded bg-slate-50" />
              <span className="mt-auto block h-3 w-16 animate-pulse rounded bg-slate-50" />
            </div>
          ))}
        </div>
      ) : isError && !data ? (
        // A strip, never a page-level error: the counters, the tables and the scanner are unaffected.
        <div role="status" className="card flex flex-wrap items-center justify-between gap-3 border-amber-200 bg-amber-50 px-4 py-3 dark:border-amber-500/30 dark:bg-amber-500/15">
          <p className="flex items-center gap-2 text-sm text-amber-900 dark:text-amber-200">
            <TriangleAlert className="h-4 w-4 shrink-0" aria-hidden /> {t('attention.error')}
          </p>
          <Button size="sm" variant="secondary" loading={isRetrying} onClick={onRetry}>
            {t('common:retry')}
          </Button>
        </div>
      ) : (
        <>
          {/* One card per row on a phone: at 169px the worst example had to be cut with an ellipsis, and that
              line is the whole point of the card ("last backup 209 days ago"). Two-up from 640px. */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 md:grid-cols-3 xl:grid-cols-5">
            {GROUPS.map(({ key, icon: Icon, chip }) => {
              const group = groupOf(key)
              const title = t(`attention:groups.${key}.title`)
              const worst = group.items[0]
              const line = worst ? worstLine(t, key, worst) : ''
              // Every row of the group is in the tooltip: the card prints one line, hovering reveals the rest.
              const allLines = group.items.map((item) => worstLine(t, key, item))
              return (
                <article
                  key={key}
                  // `min-h` is shared with the loading skeleton: a card is at least as tall as its placeholder,
                  // so the block does not jump when the numbers land (measured 160px in both states).
                  className={cn(
                    'card flex min-h-[10rem] flex-col gap-2.5 p-3.5 sm:p-4',
                    group.count > 0 && 'transition hover:border-brand-300 hover:shadow-md',
                  )}
                >
                  <div className="flex items-start justify-between gap-2">
                    <span className={cn('flex h-8 w-8 shrink-0 items-center justify-center rounded-lg', chip)}>
                      <Icon className="h-4 w-4" aria-hidden />
                    </span>
                    <span className="text-2xl font-semibold leading-none tabular-nums text-slate-900">{fmtNum(group.count)}</span>
                  </div>
                  <h3 className="text-[13px] font-semibold leading-tight text-slate-800">{title}</h3>
                  {group.count === 0 ? (
                    <p className="mt-auto text-xs text-slate-400">{t('attention.nothingHere')}</p>
                  ) : (
                    <>
                      {worst && (
                        // The row the operator scans for, and the link into that one record. Two lines, so the
                        // whole example fits in a 230px card instead of ending in an ellipsis; `bdi` keeps the
                        // code ("A-900001") left-to-right inside an Arabic card.
                        <Link
                          to={worst.href}
                          title={allLines.join('\n')}
                          className="block min-w-0 rounded text-xs leading-snug text-slate-500 transition hover:text-brand-700 hover:underline"
                        >
                          <span className="line-clamp-2 break-words"><bdi dir="auto">{line}</bdi></span>
                        </Link>
                      )}
                      <Link
                        to={group.seeAllHref}
                        aria-label={t('attention.seeAllAria', { n: fmtNum(group.count), title })}
                        className="mt-auto inline-flex items-center gap-1 self-start text-xs font-semibold text-brand-700 hover:underline"
                      >
                        {t('attention.seeAll', { n: fmtNum(group.count) })}
                        <ArrowRight className="h-3.5 w-3.5 rtl:-scale-x-100" aria-hidden />
                      </Link>
                    </>
                  )}
                </article>
              )
            })}
          </div>
          {total === 0 && (
            <p className="mt-2 flex items-start gap-1.5 text-xs text-emerald-700 dark:text-emerald-300">
              <CircleCheck className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
              <span>{t('attention.allClear')}</span>
            </p>
          )}
        </>
      )}
    </section>
  )
}
