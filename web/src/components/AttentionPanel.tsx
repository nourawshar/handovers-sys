import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { CalendarClock, CircleCheck, CloudOff, ImageOff, PackageX, TriangleAlert, Wrench, type LucideIcon } from 'lucide-react'
import { useAttention, type AttentionGroup, type AttentionGroupKey } from '@/api/hooks'
import { Button } from '@/components/ui'
import { cn, fmtDate, fmtNum } from '@/lib/utils'

/**
 * Phase 15 FE-W2 (docs/PHASE_15_OPERATIONS.md §5) — the dashboard's **Needs attention** block.
 *
 * One request (`GET /attention`, see `useAttention`) returns five groups. Each group renders as a compact
 * card: icon, the whole count, and one line of "worst first" detail (the label of the first row plus the
 * fact that makes it urgent — a date, a condition, the holder). The whole card is the link to the list
 * that shows those rows, so it works with a thumb and without hunting for a small button.
 *
 * A zero group is *not* a card: it collapses into a quiet "all clear" line under the grid, and when every
 * group is zero the block is a single calm sentence instead of five empty cards. Loading shows the same
 * grid as skeletons; a failed request shows a small amber strip with a retry and leaves the rest of the
 * dashboard untouched (the counters and the scanner keep working).
 */

interface GroupDef {
  key: AttentionGroupKey
  icon: LucideIcon
  /** The list this card opens — the page whose rows these are. */
  to: string
  /** Icon chip colours: amber = act today, red = damaged, slate = bookkeeping. */
  chip: string
}

/** Spec §5 order: the date-driven groups first, then the paperwork ones. */
/* Phase 19 FE-19B — each chip keeps its hue in dark mode as a 15% wash + a 300-weight label, the
   same recipe the Badge component uses, so the attention cards read identically in both themes. */
const GROUPS: GroupDef[] = [
  { key: 'overdueReturns', icon: CalendarClock, to: '/assignments', chip: 'bg-amber-50 text-amber-700 dark:bg-amber-500/15 dark:text-amber-300' },
  { key: 'staleBackups', icon: CloudOff, to: '/assignments', chip: 'bg-amber-50 text-amber-700 dark:bg-amber-500/15 dark:text-amber-300' },
  { key: 'unreturnedOpen', icon: PackageX, to: '/assignments', chip: 'bg-sky-50 text-sky-700 dark:bg-sky-500/15 dark:text-sky-300' },
  { key: 'poorCondition', icon: Wrench, to: '/assets', chip: 'bg-red-50 text-red-700 dark:bg-red-500/15 dark:text-red-300' },
  { key: 'missingPhotos', icon: ImageOff, to: '/assets?status=ASSIGNED', chip: 'bg-slate-100 text-slate-600' },
]

/** A meta value as text, or '' when the server did not send it. */
const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '')

export default function AttentionPanel() {
  const { t } = useTranslation(['attention', 'common'])
  const { data, isLoading, isError, isFetching, refetch } = useAttention()

  /** The fact that makes a row urgent — a date, the condition, the person holding it. */
  const hint = (key: AttentionGroupKey, meta: Record<string, unknown>): string => {
    switch (key) {
      case 'overdueReturns': {
        const d = str(meta.expectedReturnAt)
        return d ? t('hint.expected', { date: fmtDate(d) }) : ''
      }
      case 'staleBackups': {
        const d = str(meta.wa1BackupDate)
        return d ? t('hint.backedUp', { date: fmtDate(d) }) : t('hint.neverBackedUp')
      }
      case 'unreturnedOpen':
        return str(meta.employee)
      case 'poorCondition': {
        const c = str(meta.condition)
        // Only POOR / DAMAGED reach this group; `defaultValue` keeps an unknown enum readable.
        return c ? t(`condition.${c}`, { defaultValue: c }) : ''
      }
      case 'missingPhotos':
        return str(meta.holder) || str(meta.room)
      default:
        return ''
    }
  }

  /** The "worst first" lines of a group: the first one is what the card prints, all of them go in the tooltip. */
  const lines = (key: AttentionGroupKey, group: AttentionGroup): string[] =>
    group.items.map((item) => {
      const extra = hint(key, item.meta)
      return extra ? `${item.label} · ${extra}` : item.label
    })

  const groupOf = (key: AttentionGroupKey): AttentionGroup => data?.groups[key] ?? { count: 0, items: [] }
  const open = GROUPS.filter((g) => groupOf(g.key).count > 0)
  const clear = GROUPS.filter((g) => groupOf(g.key).count === 0)

  return (
    <section className="mb-6" aria-labelledby="attention-heading">
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h2 id="attention-heading" className="text-sm font-semibold text-slate-900">{t('title')}</h2>
        {data?.generatedAt && (
          <span className="text-xs text-slate-400">{t('asOf', { time: fmtDate(data.generatedAt, true) })}</span>
        )}
      </div>

      {isLoading && !data ? (
        // The same grid as the cards, so nothing jumps when the numbers arrive.
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-5" aria-busy="true" aria-label={t('loading')}>
          {GROUPS.map((g) => (
            <div key={g.key} className="card p-3 sm:p-4">
              <div className="mb-2 flex items-center justify-between gap-2">
                <span className="h-8 w-8 animate-pulse rounded-lg bg-slate-100" />
                <span className="h-5 w-7 animate-pulse rounded bg-slate-100" />
              </div>
              <span className="block h-3.5 w-24 animate-pulse rounded bg-slate-100" />
              <span className="mt-2 block h-3 w-32 animate-pulse rounded bg-slate-50" />
            </div>
          ))}
        </div>
      ) : isError || !data ? (
        // Never takes the dashboard down: a strip, not a page-level error. Without data we say so — an
        // empty panel must never be read as "all clear" when the numbers simply did not arrive.
        <div role="status" className="card flex flex-wrap items-center justify-between gap-3 border-amber-200 bg-amber-50 px-4 py-3 dark:border-amber-500/30 dark:bg-amber-500/15">
          <p className="flex items-center gap-2 text-sm text-amber-900 dark:text-amber-200">
            <TriangleAlert className="h-4 w-4 shrink-0" aria-hidden /> {t('error')}
          </p>
          <Button size="sm" variant="secondary" loading={isFetching} onClick={() => void refetch()}>
            {t('common:retry')}
          </Button>
        </div>
      ) : open.length === 0 ? (
        // Every group at zero: one calm line, not five empty cards.
        <div className="card flex items-center gap-2 px-4 py-3 text-sm text-slate-600">
          <CircleCheck className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden />
          <span>{t('allClearBody')}</span>
        </div>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-flow-col lg:grid-cols-none lg:auto-cols-fr">
            {open.map(({ key, icon: Icon, to, chip }) => {
              const group = groupOf(key)
              const rowLines = lines(key, group)
              return (
                <Link
                  key={key}
                  to={to}
                  // The tooltip carries the rest of the worst-first list — the card prints only one line.
                  title={rowLines.join('\n')}
                  className="card group flex flex-col gap-1.5 p-3 transition hover:border-brand-300 hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 sm:p-4"
                >
                  <div className="flex items-start justify-between gap-2">
                    <span className={cn('flex h-8 w-8 shrink-0 items-center justify-center rounded-lg', chip)}>
                      <Icon className="h-4 w-4" aria-hidden />
                    </span>
                    <span className="text-xl font-semibold leading-none tabular-nums text-slate-900">
                      {fmtNum(group.count)}
                    </span>
                  </div>
                  <p className="text-[13px] font-medium leading-tight text-slate-800">{t(`groups.${key}.title`)}</p>
                  {/* The label starts with a code: `bdi` + `dir="auto"` keeps it readable left-to-right inside an
                      Arabic card while the line itself stays aligned with the rest of the card. */}
                  <p className="truncate text-xs text-slate-500"><bdi dir="auto">{rowLines[0] ?? ''}</bdi></p>
                </Link>
              )
            })}
          </div>
          {clear.length > 0 && (
            <p className="mt-2 flex items-start gap-1.5 text-xs text-emerald-700 dark:text-emerald-400 dark:text-emerald-300">
              <CircleCheck className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
              <span>{t('allClearSome', { groups: clear.map((g) => t(`groups.${g.key}.title`)).join(' · ') })}</span>
            </p>
          )}
        </>
      )}
    </section>
  )
}
