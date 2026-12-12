import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { AlertTriangle, ArrowRight, CheckCircle2, Eye, Info, ShieldAlert, Trash2, X } from 'lucide-react'
import { useCategories, useDepartments, useEmployees, usePurgeApply, usePurgePreview, useRooms } from '@/api/hooks'
import type {
  PurgeAccountFilter, PurgeAccountKind, PurgeApplyResult, PurgeAssetStatus, PurgeAssignmentFilter,
  PurgeAssignmentStatus, PurgeEntity, PurgeFilter, PurgeKeepList, PurgePreview,
} from '@/api/types'
import { useAuthStore } from '@/store/auth'
import { Badge, Button, Field, Input, PageHeader, SearchableSelect, Select, Tabs } from '@/components/ui'
import { StatusLabel, useEnum } from '@/pages/assets/assetUi'
import { errorText as serverErrorText } from '@/api/client'

/**
 * Phase 15 FE-A — Settings → Clean up old data.
 * Phase 16 FE-16B — "keep only what I pick" (docs/PHASE_16_CLEANUP.md §5).
 *
 * The only place in the app that deletes rows for good. The screen is built around the server's two
 * endpoints and around three promises:
 *  - nothing is deleted blind: Preview always runs first, and the plan (count, sample, blocked rows
 *    with the server's reasons) is on screen before the button exists at all;
 *  - the button never appears without the typed word — it stays disabled until the box says exactly
 *    DELETE, and the word is cleared whenever a filter changes (a stale word is not consent for a
 *    different set of rows);
 *  - the backup warning is permanent, not a one-time modal: it sits above the filters with the link
 *    to Settings → Backup.
 *
 * Two modes, one gate. "Delete what matches the filters" is today's behaviour. "Keep only what I pick"
 * sends a `keep` block (departments / rooms / employees) with the same request: the server reports the
 * rows it protects in `kept[]` with its own reason, and both the preview and the apply carry the SAME
 * keep block — so the plan on screen and the rows that disappear are the same set. The typed DELETE
 * gate, the blocked list and the backup banner are identical in both modes.
 *
 * The blocked rows are computed by the server from the non-status filters on purpose, so an ACTIVE
 * handover inside the date range is reported here even though the status switch only offers
 * RETURNED / CLOSED — that is how a live row says "you cannot delete me". The `activeCandidates` hint
 * turns that into an action: return those live handovers first, then come back.
 *
 * Phase 22 FE-22B — the Accounts tab (docs/PHASE_22_ACCOUNTS_UI_PURGE.md §3). Same screen, same gate, one
 * entity more: a login that is free and that no handover ever used is a candidate; one an employee holds is
 * blocked with the holder's name, one a handover history names is blocked with "set it inactive instead".
 * Accounts have no status enum and no department/room/employee, so their filter is Kind · Active · Older than,
 * and the keep-list does not exist here at all — the server refuses ANY `keep` block for this entity (even
 * `{}`), so `keep` stays undefined for accounts and the mode switch is hidden, never a request the server 400s.
 */

const ASSIGNMENT_STATUSES: PurgeAssignmentStatus[] = ['RETURNED', 'CLOSED']
const ASSET_STATUSES: PurgeAssetStatus[] = ['AVAILABLE', 'DISPOSED']

/** Every kind the accounts tab can narrow to, in the order the select lists them (one value, like the list). */
const ACCOUNT_KINDS: PurgeAccountKind[] = ['GMAIL', 'WHATSAPP', 'BITRIX', 'OTHER']

/** The Active switch, as the three states the server's `isActive` boolean can take (`''` = no filter). */
type AccountActiveFilter = '' | 'true' | 'false'

/** The employee picker asks for the server's cap for a picker (500 is the route's max, 200 is plenty). */
const EMPLOYEE_PICKER_SIZE = 200

type PurgeMode = 'delete' | 'keep'

/** `YYYY-MM-DD` for "N months before today", in the browser's own calendar (never UTC-shifted). */
function monthsAgo(months: number): string {
  const d = new Date()
  d.setMonth(d.getMonth() - months)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** The date input's `YYYY-MM-DD` → the ISO instant the server parses (midnight UTC of that day). */
const asIso = (day: string) => (/^\d{4}-\d{2}-\d{2}$/.test(day) ? `${day}T00:00:00.000Z` : day)

/** Any thrown value → its sentence in the user's language (Phase 15), else the page's own fallback. */
const errorText = (err: unknown, fallback: string) => (err ? serverErrorText(err) : fallback)

/** One translated checkbox group (used for the two status filters). */
function CheckGroup({ label, options, values, onChange, disabled }: {
  label: string
  options: { value: string; label: string }[]
  values: string[]
  onChange: (values: string[]) => void
  disabled?: boolean
}) {
  return (
    <div>
      <p className="label">{label}</p>
      <div className="flex flex-wrap gap-x-5 gap-y-2">
        {options.map((o) => (
          <label key={o.value} className="flex items-center gap-2 text-sm text-slate-700">
            <input
              type="checkbox"
              className="h-4 w-4 rounded border-slate-300 accent-brand-600"
              checked={values.includes(o.value)}
              disabled={disabled}
              onChange={(e) =>
                onChange(e.target.checked ? [...values, o.value] : values.filter((v) => v !== o.value))}
            />
            {o.label}
          </label>
        ))}
      </div>
    </div>
  )
}

/**
 * The mode switch: two buttons, a radio group for screen readers, no dialog. It is the first thing
 * under the tabs because it changes what the whole screen means, not one field.
 */
function ModeSwitch({ label, hint, value, options, onChange, disabled }: {
  label: string
  hint: string
  value: PurgeMode
  options: { id: PurgeMode; label: string }[]
  onChange: (mode: PurgeMode) => void
  disabled?: boolean
}) {
  return (
    <div className="mb-4">
      <p className="label">{label}</p>
      <div role="radiogroup" aria-label={label} className="inline-flex flex-wrap gap-1 rounded-xl bg-slate-100 p-1">
        {options.map((o) => {
          const active = value === o.id
          return (
            <button
              key={o.id}
              type="button"
              role="radio"
              aria-checked={active}
              disabled={disabled}
              data-testid={`purge-mode-${o.id}`}
              onClick={() => onChange(o.id)}
              className={
                'rounded-lg px-3 py-1.5 text-sm font-medium transition ' +
                (active ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900') +
                (disabled ? ' cursor-not-allowed opacity-60' : '')
              }
            >
              {o.label}
            </button>
          )
        })}
      </div>
      <p className="mt-1.5 text-xs text-slate-500">{hint}</p>
    </div>
  )
}

/**
 * A keep-list picker: one searchable select to add, chips of what is already chosen (each with its own
 * ×). Values are ids only — the labels here come from the same lists the server loads, and the chips
 * exist so "what I pick" is visible without opening anything.
 */
function KeepPicker({ label, addPlaceholder, selectPlaceholder, notFound, emptyLabel, options, values, onChange, disabled, removeLabel }: {
  label: string
  addPlaceholder: string
  selectPlaceholder: string
  notFound: string
  emptyLabel: string
  options: { value: string; label: string }[]
  values: string[]
  onChange: (values: string[]) => void
  disabled?: boolean
  removeLabel: (name: string) => string
}) {
  const [pick, setPick] = useState('')
  const remaining = useMemo(() => options.filter((o) => !values.includes(o.value)), [options, values])
  const chosen = values
    .map((v) => options.find((o) => o.value === v) ?? { value: v, label: v })
  return (
    <div>
      <p className="label">{label}</p>
      <SearchableSelect
        options={remaining}
        value={pick}
        onChange={(v) => {
          if (!v) return
          if (!values.includes(v)) onChange([...values, v])
          setPick('')
        }}
        placeholder={addPlaceholder}
        selectPlaceholder={selectPlaceholder}
        notFound={notFound}
        disabled={disabled}
        ariaLabel={label}
      />
      {chosen.length > 0 ? (
        <ul className="mt-2 flex flex-wrap gap-1.5">
          {chosen.map((o) => (
            <li
              key={o.value}
              className="inline-flex max-w-full items-center gap-1 rounded-full bg-brand-50 px-2 py-0.5 text-xs text-brand-800 ring-1 ring-brand-200"
            >
              <span className="truncate" dir="auto">{o.label}</span>
              <button
                type="button"
                disabled={disabled}
                aria-label={removeLabel(o.label)}
                onClick={() => onChange(values.filter((v) => v !== o.value))}
                className="rounded-full p-0.5 text-brand-600 hover:bg-brand-100 hover:text-brand-900 disabled:opacity-50"
              >
                <X className="h-3 w-3" />
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-1 text-xs text-slate-500">{emptyLabel}</p>
      )}
    </div>
  )
}

/**
 * The account-kind badge on a blocked row. Accounts have no status enum, so the server sends the KIND in the
 * shared `status` slot; this prints it in the bulk namespace's own kind labels instead of the raw enum.
 */
function AccountKindBadge({ kind }: { kind?: string }) {
  const { t } = useTranslation('bulk')
  if (!kind) return null
  return (
    <Badge tone={kind === 'WHATSAPP' ? 'green' : 'blue'}>
      {t(`purge.kinds.${kind}`, { defaultValue: kind })}
    </Badge>
  )
}

function PurgeScreen() {
  const { t } = useTranslation(['bulk', 'common'])
  const enumText = useEnum()
  const rooms = useRooms()
  const departments = useDepartments()
  const categories = useCategories()
  const previewMut = usePurgePreview()
  const applyMut = usePurgeApply()

  const [entity, setEntity] = useState<PurgeEntity>('assignments')
  const [mode, setMode] = useState<PurgeMode>('delete')
  const [olderThan, setOlderThan] = useState(() => monthsAgo(6))
  const [assignmentStatus, setAssignmentStatus] = useState<string[]>([...ASSIGNMENT_STATUSES])
  const [assetStatus, setAssetStatus] = useState<string[]>([...ASSET_STATUSES])
  const [roomId, setRoomId] = useState('')
  const [departmentId, setDepartmentId] = useState('')
  const [categoryId, setCategoryId] = useState('')
  const [neverAssigned, setNeverAssigned] = useState(false)
  // Phase 22: the accounts filters — one kind, one active state, plus the shared "older than" date.
  const [accountKind, setAccountKind] = useState<'' | PurgeAccountKind>('')
  const [accountActive, setAccountActive] = useState<AccountActiveFilter>('')

  // The keep-list (Phase 16). Assignments only: departments, rooms and employees name people.
  const [keepDepartments, setKeepDepartments] = useState<string[]>([])
  const [keepRooms, setKeepRooms] = useState<string[]>([])
  const [keepEmployees, setKeepEmployees] = useState<string[]>([])

  const [preview, setPreview] = useState<PurgePreview | null>(null)
  const [typed, setTyped] = useState('')
  const [done, setDone] = useState<PurgeApplyResult | null>(null)
  const [doneMode, setDoneMode] = useState<PurgeMode>('delete')
  const [error, setError] = useState<string | null>(null)

  const keepActive = entity === 'assignments' && mode === 'keep'

  // The picker only exists in keep mode: one row until then, the server's picker page once it does.
  const employees = useEmployees({ pageSize: keepActive ? EMPLOYEE_PICKER_SIZE : 1, sort: 'fullName', order: 'asc' })

  const filter = useMemo<PurgeFilter>(() => {
    const older = olderThan ? { olderThan: asIso(olderThan) } : {}
    if (entity === 'assignments') {
      return {
        ...(assignmentStatus.length ? { status: assignmentStatus as PurgeAssignmentStatus[] } : {}),
        ...older,
        ...(roomId ? { roomId } : {}),
        ...(departmentId ? { departmentTeamId: departmentId } : {}),
      }
    }
    if (entity === 'accounts') {
      // `kind` is ONE value and `isActive` a real boolean: the server's strict union 400s an array or a string.
      const accounts: PurgeAccountFilter = {
        ...(accountKind ? { kind: accountKind } : {}),
        ...(accountActive ? { isActive: accountActive === 'true' } : {}),
        ...older,
      }
      return accounts
    }
    return {
      ...(assetStatus.length ? { status: assetStatus as PurgeAssetStatus[] } : {}),
      ...older,
      ...(categoryId ? { categoryId } : {}),
      ...(neverAssigned ? { neverAssigned: true } : {}),
    }
  }, [entity, assignmentStatus, assetStatus, olderThan, roomId, departmentId, categoryId, neverAssigned, accountKind, accountActive])

  // The keep block travels with BOTH requests, exactly as picked. An empty picker sends nothing, which
  // the server reads the same as no keep-list at all.
  const keep = useMemo<PurgeKeepList | undefined>(() => {
    if (!keepActive) return undefined
    const block: PurgeKeepList = {}
    if (keepDepartments.length) block.departmentTeamIds = keepDepartments
    if (keepRooms.length) block.roomIds = keepRooms
    if (keepEmployees.length) block.employeeIds = keepEmployees
    return Object.keys(block).length ? block : undefined
  }, [keepActive, keepDepartments, keepRooms, keepEmployees])

  // Any change to what would be deleted drops the old plan AND the typed word: the previous
  // confirmation must never unlock a different (wider) set of rows — and switching mode or touching
  // the keep-list changes that set just as much as a filter does.
  const signature = JSON.stringify({ filter, keep: keep ?? null, mode })
  useEffect(() => {
    setPreview(null)
    setDone(null)
    setTyped('')
    setError(null)
  }, [signature])

  const busy = previewMut.isPending || applyMut.isPending

  const runPreview = async () => {
    setError(null)
    setDone(null)
    setTyped('')
    try {
      setPreview(await previewMut.mutateAsync({ entity, filter, keep }))
    } catch (err) {
      setPreview(null)
      setError(errorText(err, t('purge.preview.failed')))
    }
  }

  const runApply = async () => {
    setError(null)
    try {
      const result = await applyMut.mutateAsync({ entity, filter, keep, confirm: typed })
      setPreview(null)
      setDone(result)
      setDoneMode(mode)
      setTyped('')
    } catch (err) {
      setError(errorText(err, t('purge.confirm.failed')))
    }
  }

  const assignmentStatusOptions = ASSIGNMENT_STATUSES.map((s) => ({ value: s, label: enumText('status', s) }))
  const assetStatusOptions = ASSET_STATUSES.map((s) => ({ value: s, label: enumText('status', s) }))
  const willDelete = preview?.willDelete ?? 0
  const keptTotal = preview?.keptTotal ?? 0
  const canApply = !!preview && willDelete > 0 && typed === 'DELETE' && !busy
  const mismatch = typed.length > 0 && typed !== 'DELETE'
  const nothingPicked = keepActive && !keep

  /** Reasons grouped: `12 kept by department "HR"` reads better than twelve identical lines. */
  const keptGroups = useMemo(() => {
    const map = new Map<string, number>()
    for (const row of preview?.kept ?? []) map.set(row.reason, (map.get(row.reason) ?? 0) + 1)
    return [...map.entries()]
      .map(([reason, count]) => ({ reason, count }))
      .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason))
  }, [preview])

  /**
   * The ACTIVE hint's destination. `activeCandidates` counts the ACTIVE rows the purge filters cover, so
   * the link carries the same scope: the filter's own department/room, else the single keep-list
   * department/room that was picked (the operator's obvious "these people" scope).
   */
  const activeHint = useMemo(() => {
    if (entity !== 'assignments') return null
    const f = filter as PurgeAssignmentFilter
    const deptId = f.departmentTeamId ?? (keepDepartments.length === 1 ? keepDepartments[0] : '')
    const roomIdForLink = f.roomId ?? (keepRooms.length === 1 ? keepRooms[0] : '')
    const params = new URLSearchParams({ status: 'ACTIVE' })
    if (deptId) params.set('departmentTeamId', deptId)
    if (roomIdForLink) params.set('roomId', roomIdForLink)
    const scope = [
      deptId ? departments.data?.find((d) => d.id === deptId)?.name : null,
      roomIdForLink ? rooms.data?.find((r) => r.id === roomIdForLink)?.code : null,
    ].filter(Boolean).join(' · ')
    return { to: `/assignments?${params.toString()}`, scope }
  }, [entity, filter, keepDepartments, keepRooms, departments.data, rooms.data])

  const hintCount = preview?.activeHint?.params?.count ?? preview?.activeCandidates ?? 0
  const hintKey = preview?.activeHint?.key ? `bulk:${preview.activeHint.key}` : 'purge.activeHint'

  /** The two column cards need the same frame; only the delete card has a count in its own sentence. */
  const previewColumns = preview && (
    <div className={keepActive ? 'grid gap-4 lg:grid-cols-2' : 'space-y-4'}>
      <div>
        {keepActive && (
          <p className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-red-700 dark:text-red-300" data-testid="purge-column-willDelete">
            {t('purge.columns.willDelete')}
          </p>
        )}
        {/* The plan. Red, because this is the number of rows that stop existing. */}
        <div className="h-full rounded-xl border-2 border-red-300 bg-red-50 px-4 py-3 dark:border-red-500/40 dark:bg-red-500/15">
          <p className="text-sm font-semibold text-red-900 dark:text-red-200" data-testid="purge-will-delete">
            {entity === 'accounts' ? (
              // The spec's one line for this tab: "N accounts can be deleted · N blocked".
              <>
                {preview.willDelete > 0
                  ? t('purge.preview.accountsCanDelete', { count: preview.willDelete })
                  : t('purge.preview.nothingAccounts')}
                <span className="mx-1.5 font-normal" aria-hidden>
                  {' · '}
                </span>
                <span data-testid="purge-accounts-blocked">
                  {t('purge.preview.accountsBlockedSuffix', { count: preview.blockedTotal })}
                </span>
              </>
            ) : preview.willDelete > 0 ? (
              t(entity === 'assignments' ? 'purge.preview.deletesAssignments' : 'purge.preview.deletesAssets', {
                count: preview.willDelete,
              })
            ) : (
              t(entity === 'assignments' ? 'purge.preview.nothingAssignments' : 'purge.preview.nothingAssets')
            )}
          </p>
          {preview.sample.length > 0 && (
            <>
              <p className="mt-2 text-[11px] font-semibold uppercase tracking-wide text-red-800 dark:text-red-300">
                {t('purge.preview.sampleTitle')}
              </p>
              <ul className="mt-1 flex flex-wrap gap-1.5">
                {preview.sample.map((label) => (
                  <li key={label} className="rounded bg-white px-1.5 py-0.5 font-mono text-xs text-red-900 ring-1 ring-red-200 dark:text-red-200 dark:ring-red-500/30" dir="auto">
                    {label}
                  </li>
                ))}
              </ul>
            </>
          )}
          <p className="mt-2 text-xs text-red-800 dark:text-red-300">{t('purge.preview.staleNote')}</p>
        </div>
      </div>

      {/* What the keep-list protects, with the server's own reason (Phase 16). */}
      {keepActive && (
        <div className="overflow-hidden rounded-xl border border-emerald-200 bg-emerald-50 dark:border-emerald-500/30 dark:bg-emerald-500/15">
          <div className="border-b border-emerald-200 px-4 py-2.5 dark:border-emerald-500/30">
            <p className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-emerald-700 dark:text-emerald-300" data-testid="purge-column-kept">
              {t('purge.columns.kept')}
            </p>
            <p className="text-sm font-semibold text-emerald-900 dark:text-emerald-200" data-testid="purge-kept-total">
              {keptTotal > 0 ? t('purge.kept.title', { count: keptTotal }) : t('purge.kept.noneTitle')}
            </p>
            <p className="text-xs text-emerald-800 dark:text-emerald-300">
              {keptTotal > 0 ? t('purge.kept.hint') : t('purge.kept.none')}
            </p>
          </div>
          {keptTotal > 0 && (
            <>
              {keptGroups.length > 0 && (
                <ul className="space-y-1 border-b border-emerald-200 px-4 py-2.5 dark:border-emerald-500/30">
                  <li className="text-[11px] font-semibold uppercase tracking-wide text-emerald-700 dark:text-emerald-300">
                    {t('purge.kept.reasonsTitle')}
                  </li>
                  {keptGroups.map((g) => (
                    <li key={g.reason} className="flex items-start gap-2 text-xs text-emerald-900 dark:text-emerald-200">
                      <span className="rounded bg-white px-1.5 font-mono font-semibold ring-1 ring-emerald-200 dark:ring-emerald-500/30">{g.count}</span>
                      <span dir="auto">{g.reason}</span>
                    </li>
                  ))}
                </ul>
              )}
              <ul className="divide-y divide-emerald-200">
                {preview.kept.map((row) => (
                  <li key={row.id} className="px-4 py-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-xs font-semibold text-emerald-950" dir="auto">{row.label}</span>
                      <StatusLabel value={row.status} />
                    </div>
                    <p className="mt-0.5 text-xs text-emerald-800 dark:text-emerald-300" dir="auto">{row.reason}</p>
                  </li>
                ))}
              </ul>
              {keptTotal > preview.kept.length && (
                <p className="border-t border-emerald-200 px-4 py-2 text-xs text-emerald-800 dark:border-emerald-500/30 dark:text-emerald-300">
                  {t('purge.kept.moreRows', { shown: preview.kept.length, total: keptTotal })}
                </p>
              )}
            </>
          )}
        </div>
      )}
    </div>
  )

  return (
    <>
      <PageHeader title={t('purge.title')} subtitle={t('purge.subtitle')} />

      {/* Permanent, always above the controls: the same sentence whether or not a preview exists. */}
      <div className="mb-4 flex flex-wrap items-center gap-2 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-500/40 dark:bg-amber-500/15 dark:text-amber-200">
        <ShieldAlert className="h-4 w-4 shrink-0" />
        <span>{t('purge.banner.text')}</span>
        <Link to="/settings/backup" className="font-semibold underline underline-offset-2 hover:text-amber-950">
          {t('purge.banner.link')}
        </Link>
      </div>

      <Tabs<PurgeEntity>
        tabs={[
          { id: 'assignments', label: t('purge.tabs.assignments') },
          { id: 'assets', label: t('purge.tabs.assets') },
          { id: 'accounts', label: t('purge.tabs.accounts') },
        ]}
        value={entity}
        onChange={(next) => {
          setEntity(next)
          // The keep-list names people; assets and accounts have none. Leaving keep mode on when the tab changes
          // would silently send a keep block the server refuses for both of those entities.
          if (next !== 'assignments') setMode('delete')
        }}
      />

      {entity === 'assignments' && (
        <ModeSwitch
          label={t('purge.mode.label')}
          hint={mode === 'keep' ? t('purge.mode.keepHint') : t('purge.mode.deleteHint')}
          value={mode}
          onChange={setMode}
          disabled={busy}
          options={[
            { id: 'delete', label: t('purge.mode.delete') },
            { id: 'keep', label: t('purge.mode.keep') },
          ]}
        />
      )}

      <section className="card mb-4 p-4">
        <p className="mb-3 text-[11px] font-semibold uppercase tracking-wide text-slate-500">{t('purge.filters.title')}</p>
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          <Field label={t('purge.filters.olderThan')} hint={t('purge.filters.olderThanHint')}>
            <Input
              type="date"
              value={olderThan}
              onChange={(e) => setOlderThan(e.target.value)}
              disabled={busy}
              aria-label={t('purge.filters.olderThan')}
            />
          </Field>

          <div className="sm:col-span-2 lg:col-span-1">
            {entity === 'assignments' ? (
              <CheckGroup
                label={t('purge.filters.status')}
                options={assignmentStatusOptions}
                values={assignmentStatus}
                onChange={setAssignmentStatus}
                disabled={busy}
              />
            ) : entity === 'accounts' ? (
              // Accounts carry no status enum: the kind is a single select (never a checkbox group — sending an
              // array is a 400), and it lives beside the active switch instead of under a "Status" label.
              <Field label={t('purge.filters.kind')}>
                <Select
                  value={accountKind}
                  onChange={(e) => setAccountKind(e.target.value as '' | PurgeAccountKind)}
                  disabled={busy}
                  aria-label={t('purge.filters.kind')}
                >
                  <option value="">{t('purge.filters.anyKind')}</option>
                  {ACCOUNT_KINDS.map((k) => (
                    <option key={k} value={k}>
                      {t(`purge.kinds.${k}`)}
                    </option>
                  ))}
                </Select>
              </Field>
            ) : (
              <CheckGroup
                label={t('purge.filters.status')}
                options={assetStatusOptions}
                values={assetStatus}
                onChange={setAssetStatus}
                disabled={busy}
              />
            )}
            <p className="mt-1 text-xs text-slate-500">
              {t(entity === 'accounts' ? 'purge.filters.kindHint' : 'purge.filters.statusHint')}
            </p>
          </div>

          {entity === 'assignments' && (
            <>
              <Field label={t('purge.filters.room')}>
                <SearchableSelect
                  options={(rooms.data ?? []).map((r) => ({ value: r.id, label: r.code }))}
                  value={roomId}
                  onChange={setRoomId}
                  placeholder={t('common:searchPlaceholder')}
                  selectPlaceholder={t('purge.filters.anyRoom')}
                  notFound={t('common:notFound')}
                  disabled={busy}
                />
              </Field>
              <Field label={t('purge.filters.department')}>
                <SearchableSelect
                  options={(departments.data ?? []).map((d) => ({ value: d.id, label: d.name }))}
                  value={departmentId}
                  onChange={setDepartmentId}
                  placeholder={t('common:searchPlaceholder')}
                  selectPlaceholder={t('purge.filters.anyDepartment')}
                  notFound={t('common:notFound')}
                  disabled={busy}
                />
              </Field>
            </>
          )}

          {entity === 'accounts' && (
            // Active/Inactive is the server's boolean `isActive`. A select keeps the three states ("any",
            // "active only", "inactive only") explicit and sends nothing when it is on "any".
            <Field label={t('purge.filters.active')} hint={t('purge.filters.activeHint')}>
              <Select
                value={accountActive}
                onChange={(e) => setAccountActive(e.target.value as AccountActiveFilter)}
                disabled={busy}
                aria-label={t('purge.filters.active')}
              >
                <option value="">{t('purge.filters.activeAny')}</option>
                <option value="true">{t('purge.filters.activeOnly')}</option>
                <option value="false">{t('purge.filters.inactiveOnly')}</option>
              </Select>
            </Field>
          )}

          {entity === 'assets' && (
            <>
              <Field label={t('purge.filters.category')}>
                <SearchableSelect
                  options={(categories.data ?? []).map((c) => ({
                    value: c.id,
                    label: `${c.parentId ? '— ' : ''}${c.name}`,
                  }))}
                  value={categoryId}
                  onChange={setCategoryId}
                  placeholder={t('common:searchPlaceholder')}
                  selectPlaceholder={t('purge.filters.anyCategory')}
                  notFound={t('common:notFound')}
                  disabled={busy}
                />
              </Field>
              <div className="flex items-end pb-2">
                <label className="flex items-center gap-2 text-sm text-slate-700">
                  <input
                    type="checkbox"
                    className="h-4 w-4 rounded border-slate-300 accent-brand-600"
                    checked={neverAssigned}
                    disabled={busy}
                    onChange={(e) => setNeverAssigned(e.target.checked)}
                  />
                  {t('purge.filters.neverAssigned')}
                </label>
              </div>
            </>
          )}
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-3">
          <Button onClick={runPreview} loading={previewMut.isPending} disabled={applyMut.isPending}>
            <Eye className="h-4 w-4" /> {t('purge.filters.preview')}
          </Button>
          <Link
            to={entity === 'assignments' ? '/assignments' : entity === 'accounts' ? '/accounts' : '/assets'}
            className="text-xs font-medium text-slate-500 underline-offset-2 hover:underline"
          >
            {t('purge.filters.openList')}
          </Link>
        </div>
      </section>

      {keepActive && (
        <section className="card mb-4 p-4">
          <p className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-slate-500">{t('purge.keep.title')}</p>
          <p className="mb-1 text-sm text-slate-700">{t('purge.keep.sentence')}</p>
          <p className="mb-3 text-xs text-slate-500">{t('purge.keep.note')}</p>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            <KeepPicker
              label={t('purge.keep.departments')}
              addPlaceholder={t('common:searchPlaceholder')}
              selectPlaceholder={t('purge.keep.addDepartment')}
              notFound={t('common:notFound')}
              emptyLabel={t('purge.keep.noDepartments')}
              options={(departments.data ?? []).map((d) => ({ value: d.id, label: d.name }))}
              values={keepDepartments}
              onChange={setKeepDepartments}
              disabled={busy}
              removeLabel={(name) => t('purge.keep.remove', { name })}
            />
            <KeepPicker
              label={t('purge.keep.rooms')}
              addPlaceholder={t('common:searchPlaceholder')}
              selectPlaceholder={t('purge.keep.addRoom')}
              notFound={t('common:notFound')}
              emptyLabel={t('purge.keep.noRooms')}
              options={(rooms.data ?? []).map((r) => ({ value: r.id, label: r.code }))}
              values={keepRooms}
              onChange={setKeepRooms}
              disabled={busy}
              removeLabel={(name) => t('purge.keep.remove', { name })}
            />
            <KeepPicker
              label={t('purge.keep.employees')}
              addPlaceholder={t('common:searchPlaceholder')}
              selectPlaceholder={t('purge.keep.addEmployee')}
              notFound={t('common:notFound')}
              emptyLabel={t('purge.keep.noEmployees')}
              options={(employees.data?.items ?? []).map((e) => ({
                value: e.id,
                label: e.departmentTeam ? `${e.fullName} — ${e.departmentTeam.name}` : e.fullName,
              }))}
              values={keepEmployees}
              onChange={setKeepEmployees}
              disabled={busy}
              removeLabel={(name) => t('purge.keep.remove', { name })}
            />
          </div>
          {nothingPicked && (
            <p className="mt-3 flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-500/40 dark:bg-amber-500/15 dark:text-amber-200">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>{t('purge.keep.warnEmpty')}</span>
            </p>
          )}
        </section>
      )}

      {error && (
        <div className="mb-4 flex items-start gap-2 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-500/30 dark:bg-red-500/15 dark:text-red-300">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {done && (
        <section className="card mb-4 border-emerald-200 p-4 dark:border-emerald-500/30">
          <div className="flex items-start gap-3">
            <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-emerald-600 dark:text-emerald-400" />
            <div className="space-y-1 text-sm text-slate-800">
              <p className="font-semibold text-slate-900">{t('purge.done.title')}</p>
              <p data-testid="purge-done-deleted">
                {t(done.entity === 'accounts' ? 'purge.done.deletedAccounts' : 'purge.done.deleted', {
                  count: done.deleted,
                })}
              </p>
              <p data-testid="purge-done-blocked">
                {t(done.entity === 'accounts' ? 'purge.done.blockedAccounts' : 'purge.done.blocked', {
                  count: done.blocked,
                })}
              </p>
              {doneMode === 'keep' && (
                <p data-testid="purge-done-kept">{t('purge.done.kept', { count: done.kept })}</p>
              )}
              <p className="text-xs text-slate-500">{t('purge.done.refreshNote')}</p>
            </div>
          </div>
        </section>
      )}

      {preview && (
        <section className="space-y-4">
          {/* ACTIVE handovers are never deleted here — return them first, from the list filtered to ACTIVE. */}
          {preview.activeCandidates > 0 && activeHint && (
            <div className="flex flex-wrap items-center gap-2 rounded-xl border border-sky-200 bg-sky-50 px-4 py-3 text-sm text-sky-900 dark:border-sky-500/30 dark:bg-sky-500/15 dark:text-sky-200">
              <Info className="h-4 w-4 shrink-0" />
              <span data-testid="purge-active-hint">{t(hintKey, { count: hintCount })}</span>
              <Link
                to={activeHint.to}
                data-testid="purge-active-link"
                className="inline-flex items-center gap-1 font-semibold underline underline-offset-2 hover:text-sky-950"
              >
                {activeHint.scope ? t('purge.activeHintLinkScoped', { scope: activeHint.scope }) : t('purge.activeHintLink')}
                <ArrowRight className="h-3.5 w-3.5 rtl:rotate-180" />
              </Link>
            </div>
          )}

          {previewColumns}

          {/* What the guardrails keep, with the server's own reason. */}
          <div className="overflow-hidden rounded-xl border border-amber-200 bg-amber-50 dark:border-amber-500/30 dark:bg-amber-500/15">
            <div className="border-b border-amber-200 px-4 py-2.5 dark:border-amber-500/30">
              <p className="text-sm font-semibold text-amber-900 dark:text-amber-200">
                {t(entity === 'accounts' ? 'purge.blocked.accountsTitle' : 'purge.blocked.title', {
                  count: preview.blockedTotal,
                })}
              </p>
              <p className="text-xs text-amber-800 dark:text-amber-300">
                {preview.blockedTotal > 0
                  ? t(entity === 'accounts' ? 'purge.blocked.accountsHint' : 'purge.blocked.hint')
                  : t(entity === 'accounts' ? 'purge.blocked.accountsNone' : 'purge.blocked.none')}
              </p>
            </div>
            {preview.blocked.length > 0 && (
              <ul className="divide-y divide-amber-200">
                {preview.blocked.map((row) => (
                  <li key={row.id} className="px-4 py-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-xs font-semibold text-amber-950" dir="auto">{row.label}</span>
                      {entity === 'accounts' ? (
                        <AccountKindBadge kind={row.kind ?? row.status} />
                      ) : (
                        <StatusLabel value={row.status} />
                      )}
                    </div>
                    <p className="mt-0.5 text-xs text-amber-800 dark:text-amber-300">{row.reason}</p>
                  </li>
                ))}
              </ul>
            )}
            {preview.blockedTotal > preview.blocked.length && (
              <p className="border-t border-amber-200 px-4 py-2 text-xs text-amber-800 dark:border-amber-500/30 dark:text-amber-300">
                {t('purge.blocked.moreRows', { shown: preview.blocked.length, total: preview.blockedTotal })}
              </p>
            )}
          </div>

          {/* The confirmation: a typed word, not a dialog someone clicks through. Same gate in both modes. */}
          <div className="card p-4">
            <Field label={t('purge.confirm.label')} hint={t('purge.confirm.hint')}>
              <Input
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
                placeholder={t('purge.confirm.placeholder')}
                disabled={busy || willDelete === 0}
                className="max-w-xs font-mono"
                dir="ltr"
                autoComplete="off"
                spellCheck={false}
                invalid={mismatch}
                aria-label={t('purge.confirm.label')}
              />
            </Field>
            {mismatch && <p className="mt-2 text-xs text-red-600 dark:text-red-400">{t('purge.confirm.typedWrong')}</p>}
            <div className="mt-3 flex flex-wrap items-center gap-3">
              <Button
                variant="danger"
                onClick={runApply}
                loading={applyMut.isPending}
                disabled={!canApply}
                data-testid="purge-delete"
              >
                <Trash2 className="h-4 w-4" /> {t('purge.confirm.deleteButton')}
              </Button>
              {willDelete === 0 && (
                <span className="text-xs text-slate-500">
                  {keepActive && keptTotal > 0 ? t('purge.confirm.nothingKept') : t('purge.confirm.nothing')}
                </span>
              )}
            </div>
          </div>
        </section>
      )}
    </>
  )
}

export default function PurgePage() {
  const { t } = useTranslation(['bulk', 'common'])
  const user = useAuthStore((s) => s.user)

  // A purge is strictly ADMIN (the server says 403 FORBIDDEN too) — the page explains it instead of
  // redirecting, exactly like Settings → Backup and Settings → Import.
  if (user?.role !== 'ADMIN') {
    return (
      <>
        <PageHeader title={t('purge.title')} subtitle={t('purge.subtitle')} />
        <div className="card flex items-start gap-3 px-5 py-6">
          <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-amber-600 dark:text-amber-400" />
          <div>
            <p className="text-sm font-semibold text-slate-900">{t('purge.adminOnlyTitle')}</p>
            <p className="mt-1 text-sm text-slate-600">{t('purge.adminOnlyBody')}</p>
          </div>
        </div>
      </>
    )
  }

  return <PurgeScreen />
}
