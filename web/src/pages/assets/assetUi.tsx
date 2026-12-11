import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { AlertCircle, ChevronLeft, ChevronRight } from 'lucide-react'
import i18n from '@/i18n'
import { errorText } from '@/api/client'
import { Badge, Button } from '@/components/ui'
import { titleCase } from '@/lib/utils'

/**
 * Phase 13 FE-I1 — the bits of the assets surface that print a *server enum* or a *count*.
 *
 * `components/ui` owns `StatusBadge`, `ConditionBadge`, `Pagination` and `ErrorState`, and each of
 * them still prints English ("Available", "12 results · page 1 of 2", "Try again"). That file belongs
 * to no Phase 13 card — FE-I0 flagged it as a hotspot so four cards don't collide in it — so the
 * assets screens carry their own translated versions here instead of editing a shared file.
 *
 * Enum values themselves are data (`GOOD`, `IN_REPAIR`): they are only ever used as a key. A value
 * with no key falls back to Title Case, so a new server enum never renders a raw ⟦key⟧.
 */

export type EnumGroup = 'condition' | 'status' | 'photoType' | 'eventType' | 'role' | 'type' | 'source' | 'change'

/** `GOOD` → "İyi" / "جيد": the enum's label in the active language. */
export function enumLabel(t: TFunction, group: EnumGroup, value?: string | null): string {
  if (!value) return '—'
  const key = `${group}.${value}`
  return i18n.exists(`assets:${key}`) ? t(key) : titleCase(value)
}

/** The same thing where a component only holds an enum, not a `t`. */
export function useEnum() {
  const { t } = useTranslation('assets')
  return (group: EnumGroup, value?: string | null) => enumLabel(t, group, value)
}

const conditionTone: Record<string, 'green' | 'amber' | 'red' | 'slate'> = {
  NEW: 'green', GOOD: 'green', FAIR: 'amber', POOR: 'amber', DAMAGED: 'red', DISPOSED: 'slate',
}
const statusTone: Record<string, 'green' | 'blue' | 'violet' | 'amber' | 'slate'> = {
  AVAILABLE: 'green', ASSIGNED: 'blue', RETURNED: 'violet', DISPOSED: 'slate', IN_REPAIR: 'amber',
  ACTIVE: 'green', DRAFT: 'slate', CLOSED: 'slate',
}

export function ConditionLabel({ value }: { value?: string | null }) {
  const enumText = useEnum()
  if (!value) return null
  return <Badge tone={conditionTone[value] ?? 'slate'}>{enumText('condition', value)}</Badge>
}

export function StatusLabel({ value }: { value?: string | null }) {
  const enumText = useEnum()
  if (!value) return null
  return <Badge tone={statusTone[value] ?? 'slate'}>{enumText('status', value)}</Badge>
}

/**
 * The list/timeline footer: "12 results · page 1 of 2". Uses `common.results` (which already carries
 * the Arabic plural set) and `common.pageOf`, so the sentence is translated twice, never stitched
 * from English pieces.
 */
export function Pager({ page, pageSize, total, onChange }: { page: number; pageSize: number; total: number; onChange: (p: number) => void }) {
  const { t } = useTranslation(['assets', 'common'])
  const pages = Math.max(1, Math.ceil(total / Math.max(1, pageSize)))
  if (total <= pageSize) {
    return <div className="px-4 py-2 text-xs text-slate-500">{t('common:results', { count: total })}</div>
  }
  return (
    <div className="flex items-center justify-between border-t border-slate-200 px-4 py-2.5">
      <span className="text-xs text-slate-500">
        {t('common:results', { count: total })} · {t('common:pageOf', { page, pages })}
      </span>
      <div className="flex gap-1">
        <Button variant="secondary" size="sm" disabled={page <= 1} onClick={() => onChange(page - 1)} aria-label={t('common:previous')}>
          <ChevronLeft className="h-4 w-4 rtl:rotate-180" />
        </Button>
        <Button variant="secondary" size="sm" disabled={page >= pages} onClick={() => onChange(page + 1)} aria-label={t('common:next')}>
          <ChevronRight className="h-4 w-4 rtl:rotate-180" />
        </Button>
      </div>
    </div>
  )
}

/** `ErrorState` wins for a whole page, but its button reads "Try again" in every language. */
export function AssetError({ error, onRetry, bare }: { error: unknown; onRetry?: () => void; bare?: boolean }) {
  const { t } = useTranslation(['assets', 'common'])
  const msg = errorText(error, t)
  // Phase 19 FE-19A — same box as the shared ErrorState (12rem minimum, one rhythm); `bare` for a
  // caller that is already inside a `.card`.
  return (
    <div className={`flex min-h-[12rem] flex-col items-center justify-center gap-3 px-6 py-10 text-center${bare ? '' : ' card'}`}>
      <AlertCircle className="h-8 w-8 text-red-500" />
      <p className="text-sm text-slate-700">{msg}</p>
      {onRetry && <Button variant="secondary" size="sm" onClick={onRetry}>{t('common:retry')}</Button>}
    </div>
  )
}
