import { useTranslation } from 'react-i18next'
import { AlertCircle, ChevronLeft, ChevronRight } from 'lucide-react'
import i18n from '@/i18n'
import { errorText } from '@/api/client'
import { Badge, Button } from '@/components/ui'
import { titleCase } from '@/lib/utils'

/**
 * Phase 13 FE-I4 — the settings & reports screens' own translated widgets.
 *
 * `components/ui` owns `StatusBadge`, `ConditionBadge`, `Pagination` and `ErrorState`, and each still
 * prints English ("Available", "12 results · page 1 of 2", "Try again"). That file belongs to no
 * Phase 13 card — FE-I0 flagged it as a hotspot so the four i18n cards do not collide in it — so the
 * settings screens render their own translated versions here instead of editing a shared file.
 * (Same approach as `pages/assets/assetUi.tsx` and `components/AssignmentLabels.tsx`.)
 *
 * Enum values themselves are data (`POOR`, `IN_REPAIR`): they are used as a key only, and a value we
 * have not translated yet falls back to Title Case, so a new server enum never renders a ⟦key⟧.
 */

/** Enough of a translator for the helpers below; both `useTranslation()`'s `t` and `i18n.t` fit. */
export type TFn = (key: string, options?: any) => string

const ENUM_GROUP = {
  status: 'enums.statuses',
  condition: 'enums.conditions',
  assignmentType: 'reports.assignmentTypes',
} as const

export type EnumGroup = keyof typeof ENUM_GROUP

/** `POOR` → "İyi" / "سيئ": the enum's label in the active language. */
export function enumLabel(t: TFn, group: EnumGroup, value?: string | null): string {
  if (!value) return '—'
  const key = `${ENUM_GROUP[group]}.${value}`
  return i18n.exists(`settings:${key}`) ? t(key) : titleCase(String(value))
}

/** The same thing where a component only holds an enum, not a `t`. */
export function useEnum() {
  const { t } = useTranslation('settings')
  return (group: EnumGroup, value?: string | null) => enumLabel(t, group, value)
}

/* Same tones as the shared ui badges, translated text. */
const conditionTone: Record<string, 'green' | 'amber' | 'red' | 'slate'> = {
  NEW: 'green', GOOD: 'green', FAIR: 'amber', POOR: 'amber', DAMAGED: 'red', DISPOSED: 'slate',
}
const statusTone: Record<string, 'green' | 'blue' | 'violet' | 'amber' | 'slate'> = {
  AVAILABLE: 'green', ACTIVE: 'green', ASSIGNED: 'blue', RETURNED: 'violet', DISPOSED: 'slate',
  IN_REPAIR: 'amber', ON_LEAVE: 'amber', LEFT: 'slate', DRAFT: 'slate', CLOSED: 'slate',
}

export function ConditionPill({ value }: { value?: string | null }) {
  const enumText = useEnum()
  if (!value) return null
  return <Badge tone={conditionTone[String(value).toUpperCase()] ?? 'slate'}>{enumText('condition', value)}</Badge>
}

export function StatusPill({ value }: { value?: string | null }) {
  const enumText = useEnum()
  if (!value) return null
  return <Badge tone={statusTone[String(value).toUpperCase()] ?? 'slate'}>{enumText('status', value)}</Badge>
}

/**
 * The list footer: "12 results · page 1 of 2". Uses `common.results` (which already carries the
 * Arabic plural set) and `common.pageOf`, so each half is translated on its own, never stitched
 * from English pieces.
 */
export function Pager({ page, pageSize, total, onChange }: { page: number; pageSize: number; total: number; onChange: (p: number) => void }) {
  const { t } = useTranslation(['settings', 'common'])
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

/** `ErrorState` wins for a whole page, but its button reads "Try again" in every language.
 *  Phase 19 FE-19A — same box as `ErrorState` (12rem minimum, one rhythm); `bare` for a caller
 *  that is already inside a `.card`. */
export function FailState({ error, onRetry, bare }: { error: unknown; onRetry?: () => void; bare?: boolean }) {
  const { t } = useTranslation(['settings', 'common'])
  const msg = errorText(error, t)
  return (
    <div className={`flex min-h-[12rem] flex-col items-center justify-center gap-3 px-6 py-10 text-center${bare ? '' : ' card'}`}>
      <AlertCircle className="h-8 w-8 text-red-500" />
      <p className="text-sm text-slate-700">{msg}</p>
      {onRetry && <Button variant="secondary" size="sm" onClick={onRetry}>{t('common:retry')}</Button>}
    </div>
  )
}

/** Tooltip of a sortable header; `SortTh` itself only knows the English fallback. */
export const sortTitle = (t: TFn, label: string) => t('sortBy', { label })

const ROLE_CODES: readonly string[] = ['ADMIN', 'MANAGER', 'TEAM_LEADER', 'CALL_CENTER_MANAGER', 'IT_HELPDESK']

/** Roles are shared with the sidebar, so their labels live in `nav:roles.*` — never duplicated. */
export function roleLabel(t: TFn, role?: string | null): string {
  if (!role) return '—'
  const key = `nav:roles.${role}`
  return ROLE_CODES.includes(role) && i18n.exists(key) ? t(key) : titleCase(String(role))
}

/**
 * Phase 28 — one badge colour per role, so a mixed users list is scannable: the IT help desk gets its own
 * (green) instead of sharing the one blue badge every role used to wear.
 */
const ROLE_TONE: Record<string, 'green' | 'blue' | 'violet' | 'amber' | 'red'> = {
  ADMIN: 'red', MANAGER: 'blue', TEAM_LEADER: 'violet', CALL_CENTER_MANAGER: 'amber', IT_HELPDESK: 'green',
}

export function roleTone(role?: string | null): 'green' | 'blue' | 'violet' | 'amber' | 'red' | 'slate' {
  return ROLE_TONE[role ?? ''] ?? 'slate'
}

/**
 * Audit-log codes are dotted (`asset.condition.update`, `assignment.return.photo.upload`); the
 * translated sentence lives at the matching dotted path. One code collides with a parent object in
 * the file (`assignment.return`), so it is mapped to its own leaf instead.
 */
const ACTION_KEYS: Record<string, string> = {
  'assignment.return.photo.upload': 'assignment.return_photo.upload',
}

export function actionLabel(t: TFn, code: string): string {
  if (!code) return '—'
  const key = `actions.${ACTION_KEYS[code] ?? code}`
  return i18n.exists(`settings:${key}`) ? t(key) : code
}

/** `AssetCategoryField` → "Custom column"; the raw value stays the fallback. */
export function targetLabel(t: TFn, type?: string | null): string {
  if (!type) return '—'
  const key = `targets.${type}`
  return i18n.exists(`settings:${key}`) ? t(key) : titleCase(String(type))
}

/** Flag names on a custom column (`required` / `searchable` / `identifier`). */
export function flagLabel(t: TFn, flag: 'required' | 'searchable' | 'identifier'): string {
  return t(`categories.flag${flag.charAt(0).toUpperCase()}${flag.slice(1)}`)
}
