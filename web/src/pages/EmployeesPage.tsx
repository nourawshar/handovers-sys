import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { AlertTriangle, ArrowRight, CheckCircle2, Eye, EyeOff, Pencil, Plus, Search, Trash2, X } from 'lucide-react'
import { useAssets, useBulkDeleteEmployees, useBulkSetEmployeeStatus, useDepartments, useRooms, useSaveEmployee } from '@/api/hooks'
import type { BulkEmployeeSkipped } from '@/api/types'
import type { EmployeeSavePayload } from '@/api/hooks'
import type { Employee } from '@/api/types'
import { Link, useLocation } from 'react-router-dom'
import { SortTh, sortParams, useSort } from '@/components/SortHeader'
import { fmtDate } from '@/lib/utils'
import { useAuthStore } from '@/store/auth'
import { hasCapability } from '@/lib/permissions'
import { useDebouncedValue, useListUrlState, useScrollRestore } from '@/hooks/listUrlState'
import { ApiError, api, errorText } from '@/api/client'
import { normEmployee, normList } from '@/api/normalize'
import { ApiErrorBanner } from '@/components/ApiErrorBanner'
import { Badge, Button, Dialog, EmptyState, ErrorState, Field, Input, PageHeader, Pagination, SearchableSelect, Select, Spinner, TableWrap, Textarea } from '@/components/ui'
import AssetDrawer from '@/pages/assets/AssetDrawer'

/** Tone per employee status — the label itself comes from `people:status.*`, never from the server value. */
const STATUS_TONE: Record<string, 'green' | 'amber' | 'slate'> = { ACTIVE: 'green', ON_LEAVE: 'amber', LEFT: 'slate' }

/** The three statuses a bulk change may set — the same enum `POST /employees/bulk/status` accepts. */
const BULK_STATUSES = ['ACTIVE', 'LEFT', 'ON_LEAVE'] as const
type BulkStatus = (typeof BULK_STATUSES)[number]

/**
 * The server's skip sentences (server/src/routes/employees.routes.js) → our keys. The API answers in English
 * on purpose ("the UI translates around them"); a reason we do not know is shown exactly as sent.
 */
const BULK_REASON_KEYS: Record<string, string> = {
  'not found': 'employees.bulk.reasonNotFound',
  unchanged: 'employees.bulk.reasonUnchanged',
  'holds active handovers — return them first': 'employees.bulk.reasonActiveHandovers',
  'still holds active handovers — return them first': 'employees.bulk.reasonStillHoldsActiveHandovers',
  'has handover history — set them to Left instead': 'employees.bulk.reasonHistory',
  'is the manager of a room — change the room manager first': 'employees.bulk.reasonRoomManager',
  'holds assets — return them first': 'employees.bulk.reasonHoldsAssets',
  'could not delete — still referenced': 'employees.bulk.reasonStillReferenced',
  'status change failed': 'employees.bulk.reasonFailed',
}

/** The two sentences that mean "they still hold a handover": both get a link to that employee's active handovers. */
const ACTIVE_HANDOVER_REASONS = new Set(['holds active handovers — return them first', 'still holds active handovers — return them first'])

/**
 * Phase 17 FE-17C — "Show employees who left".
 *
 * `GET /employees` has no status parameter (this card may not change the server), so the page loads the whole
 * directory for the current search / room / team / sort and narrows it by status here. `OPEN` — everyone who has
 * not left — is the default: a leaver's row stays out of the everyday list but is never deleted or rewritten, and
 * “Show N who left” brings it back on demand (and back again).
 */
type StatusView = 'OPEN' | 'ACTIVE' | 'ON_LEAVE' | 'LEFT' | 'ALL'
/** The statuses each view shows; `null` = every status. */
const VIEW_STATUSES: Record<StatusView, readonly string[] | null> = {
  OPEN: ['ACTIVE', 'ON_LEAVE'],
  ACTIVE: ['ACTIVE'],
  ON_LEAVE: ['ON_LEAVE'],
  LEFT: ['LEFT'],
  ALL: null,
}
const STATUS_VIEWS = Object.keys(VIEW_STATUSES) as StatusView[]
/** Does this view already include the people who left? */
const showsLeft = (v: StatusView) => v === 'LEFT' || v === 'ALL'

/** Rows per page on screen, and the biggest page `/employees` answers (the route caps `pageSize` at 500). */
const LIST_PAGE_SIZE = 25
const FETCH_PAGE_SIZE = 500

/**
 * The whole directory for the current filters, paged through in `FETCH_PAGE_SIZE` chunks so the status view and the
 * “N who left” count are exact even when the organisation has more employees than one response fits. The server
 * sorts, so concatenating the pages keeps the requested order.
 */
function useEmployeeDirectory(filters: { q?: string; roomId?: string; departmentTeamId?: string; sort: string; order: 'asc' | 'desc' }) {
  return useQuery({
    queryKey: ['employees', 'directory', filters],
    placeholderData: keepPreviousData,
    queryFn: async () => {
      const items: Employee[] = []
      let total = 0
      // `page <= 100` is a stop for a server that never reports a total (500 × 100 employees is far beyond any clinic).
      for (let page = 1; page <= 100; page++) {
        const res = normList(await api.get('/employees', { ...filters, page, pageSize: FETCH_PAGE_SIZE }), normEmployee)
        items.push(...res.items)
        total = res.total
        if (!res.items.length || items.length >= total) break
      }
      return { items, total }
    },
  })
}

/**
 * The 409 “return first, then Left” refusal (PATCH /employees/:id): the server names the handovers still in the way
 * in `details.assignmentCodes`. `null` = this was some other failure (a duplicate name, a 500, …) — the caller then
 * shows it like any other error.
 */
function leftRefusal(error: unknown): { codes: string[] } | null {
  if (!(error instanceof ApiError) || error.status !== 409) return null
  const envelope = (error.details as { error?: { key?: string; details?: { assignmentCodes?: unknown } } } | undefined)?.error
  const raw = envelope?.details?.assignmentCodes
  if (envelope?.key !== 'employeeHasActiveHandovers' && !Array.isArray(raw)) return null
  return { codes: Array.isArray(raw) ? raw.filter((c): c is string => typeof c === 'string') : [] }
}

/** Devices currently held by an employee, from GET /assets?holderId=… (loaded on demand). */
function Devices({ employeeId, onOpen }: { employeeId: string; onOpen: (id: string) => void }) {
  const { t } = useTranslation(['people', 'common'])
  const { data, isLoading, isError } = useAssets({ holderId: employeeId, pageSize: 20 })
  if (isLoading) return <span className="text-xs text-slate-400">{t('common:loading')}</span>
  if (isError) return <span className="text-xs text-red-600 dark:text-red-400">{t('employees.devicesError')}</span>
  if (!data?.items.length) return <span className="text-xs text-slate-400">{t('employees.devicesEmpty')}</span>
  return (
    <div className="flex flex-wrap gap-1.5">
      {data.items.map((d) => (
        <button key={d.id} type="button" onClick={() => onOpen(d.id)}
          className="rounded-md bg-brand-50 px-2 py-0.5 font-mono text-xs text-brand-800 hover:bg-brand-100" title={d.name}>
          <span dir="ltr">{d.code}</span>
        </button>
      ))}
    </div>
  )
}

/**
 * Phase 18 FE-18E — one active filter as a removable chip. The `×` clears exactly that filter, never the rest:
 * the card shows no chips at all when nothing is active, so an empty row can never sit under the controls.
 */
function FilterChip({ label, value, onClear, clearAria }: {
  label: string
  /** The picked value, not the filter's name — a room CODE stays left-to-right even inside Arabic. */
  value: ReactNode
  onClear: () => void
  clearAria: string
}) {
  return (
    <span className="inline-flex max-w-full items-center gap-1 rounded-full bg-slate-50 py-0.5 ps-2.5 pe-1 text-xs ring-1 ring-inset ring-slate-200" data-testid="employees-filter-chip">
      <span className="shrink-0 text-slate-500">{label}:</span>
      <span className="min-w-0 truncate font-medium text-slate-900">{value}</span>
      <button
        type="button"
        onClick={onClear}
        aria-label={clearAria}
        title={clearAria}
        className="shrink-0 rounded-full p-0.5 text-slate-400 transition hover:bg-slate-200 hover:text-slate-700 dark:hover:bg-slate-600"
        data-testid="employees-chip-clear"
      >
        <X className="h-3 w-3" />
      </button>
    </span>
  )
}

/**
 * Per-row delete. Phase 17: it opens the very same `BulkEmployeesDialog` as the selection bar, just with one id —
 * so a single row and a selection get the same confirm (handover history blocks deletion; that is why "Left"
 * exists) and the same result panel with the server's per-row reason. The old `window.confirm` copy, which
 * promised a soft-remove and blamed room management, is gone: `DELETE /employees/:id` cannot do that any more.
 */
function DeleteEmployeeRowButton({ employee, onDelete }: { employee: Employee; onDelete: () => void }) {
  const { t } = useTranslation('people')
  return (
    <Button size="sm" variant="ghost" className="text-red-600 hover:bg-red-50 dark:hover:bg-red-500/15 dark:text-red-400" onClick={onDelete} aria-label={t('employees.deleteAria', { name: employee.fullName })}>
      <Trash2 className="h-4 w-4" />
    </Button>
  )
}

/** Create/edit modal. `employee` null → create; otherwise edit. `status` only applies when editing. */
function EmployeeFormModal({ employee, onClose }: { employee: Employee | null; onClose: () => void }) {
  const { t } = useTranslation(['people', 'common'])
  const isEdit = !!employee
  const depts = useDepartments()
  const rooms = useRooms()

  const [roomId, setRoomId] = useState(employee?.roomId ?? '')
  const [departmentTeamId, setDept] = useState(employee?.departmentTeamId ?? '')

  const selectedDept = (depts.data ?? []).find((d) => d.id === departmentTeamId)
  // Filter rooms to match the chosen team type (Call-Center teams live in Call-Center rooms).
  const visibleRooms = (rooms.data ?? []).filter((r) => {
    if (!selectedDept) return r.id === roomId // keep the saved room selectable before a team is chosen
    const callCenter = selectedDept.type === 'CALLCENTER'
    const teamType = r.teamType ?? 'HOSPITAL'
    return callCenter ? teamType === 'CALLCENTER' : teamType !== 'CALLCENTER'
  })
  const effectiveRoomId = roomId === '' || visibleRooms.some((r) => r.id === roomId) ? roomId : ''
  useEffect(() => {
    if (roomId !== '' && !visibleRooms.some((r) => r.id === roomId)) setRoomId('')
  }, [departmentTeamId]) // eslint-disable-line react-hooks/exhaustive-deps

  const save = useSaveEmployee(employee?.id)
  const [fullName, setFullName] = useState(employee?.fullName ?? '')
  const [phoneContact, setPhone] = useState(employee?.phoneContact ?? '')
  const [internalEmail, setEmail] = useState(employee?.internalEmail ?? '')
  const [notes, setNotes] = useState(employee?.notes ?? '')
  const [status, setStatus] = useState<string>(employee?.status ?? 'ACTIVE')
  const [error, setError] = useState<unknown>(null)
  // Local validation and server `details` both land in the same `errors` map (no RHF on this form).
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({})
  /**
   * Phase 17 FE-17C — the server refused to mark them Left because they still hold handovers. Kept apart from
   * `error` so the form can state the order (return first, then Left), list the codes the server named and link to
   * that employee's active handovers — in the user's language, instead of the English server sentence.
   */
  const [leftBlock, setLeftBlock] = useState<{ codes: string[] } | null>(null)
  /** Saving this form is what turns them into a leaver: the confirm states the order once, before it happens. */
  const becomingLeft = isEdit && status === 'LEFT' && employee?.status !== 'LEFT'

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setError(null)
    setFieldErrors({})
    setLeftBlock(null)
    const name = fullName.trim()
    if (!name) { setFieldErrors({ fullName: t('employees.form.fullNameRequired') }); return }
    if (!departmentTeamId) { setFieldErrors({ departmentTeamId: t('employees.form.teamRequired') }); return }
    if (becomingLeft && !window.confirm(t('employees.form.leftConfirm', { name }))) return
    const payload: EmployeeSavePayload = {
      fullName: name,
      departmentTeamId,
      roomId: effectiveRoomId || null,
      phoneContact: phoneContact.trim() || null,
      internalEmail: internalEmail.trim() || null,
      notes: notes.trim() || null,
      ...(isEdit ? { status: status || 'ACTIVE' } : {}),
    }
    try {
      await save.mutateAsync(payload)
      onClose()
    } catch (err) {
      setError(err)
      if (err instanceof ApiError) setFieldErrors(err.fieldErrors)
      setLeftBlock(leftRefusal(err))
    }
  }

  return (
    <Dialog
      title={isEdit ? t('employees.form.titleEdit', { name: employee?.fullName }) : t('employees.form.titleNew')}
      onClose={onClose}
      onSubmit={submit}
      footer={<>
        {error instanceof Error && !leftBlock && (
          <ApiErrorBanner
            className="me-auto px-3 py-2 text-xs"
            error={error}
            onDismiss={() => { setError(null); setFieldErrors({}) }}
          />
        )}
        <Button type="button" variant="secondary" onClick={onClose}>{t('common:cancel')}</Button>
        <Button type="submit" variant="primary" loading={save.isPending}>{isEdit ? t('employees.form.save') : t('employees.form.create')}</Button>
      </>}
    >
        <div className="grid gap-4">
          <Field label={t('employees.form.fullName')} required error={fieldErrors.fullName}>
            <Input value={fullName} onChange={(e) => setFullName(e.target.value)} placeholder={t('employees.form.fullNamePlaceholder')} autoFocus invalid={!!fieldErrors.fullName} />
          </Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label={t('employees.form.team')} required error={fieldErrors.departmentTeamId}>
              <SearchableSelect ariaLabel={t('employees.form.team')} options={(depts.data ?? []).map((d) => ({ value: d.id, label: d.name }))} value={departmentTeamId} onChange={setDept} placeholder={t('employees.form.teamFilter')} selectPlaceholder={t('employees.form.teamPlaceholder')} notFound={t('common:notFound')} />
            </Field>
            <Field label={t('employees.form.room')} hint={!selectedDept ? t('employees.form.roomHintPick') : selectedDept.type === 'CALLCENTER' ? t('employees.form.roomHintCallCenter') : t('employees.form.roomHintHospital')} error={fieldErrors.roomId}>
              <SearchableSelect ariaLabel={t('employees.form.room')} options={visibleRooms.map((r) => ({ value: r.id, label: `${r.code}${r.teamType ? ` · ${t(`teamType.${r.teamType}`)}` : ''}` }))} value={effectiveRoomId} onChange={setRoomId} disabled={!selectedDept} placeholder={t('employees.form.roomFilter')} selectPlaceholder={t('employees.form.noRoom')} notFound={t('common:notFound')} />
            </Field>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label={t('employees.form.phone')} error={fieldErrors.phoneContact}>
              <Input value={phoneContact} onChange={(e) => setPhone(e.target.value)} placeholder="+90…" dir="ltr" invalid={!!fieldErrors.phoneContact} />
            </Field>
            <Field label={t('employees.form.email')} error={fieldErrors.internalEmail}>
              <Input value={internalEmail} onChange={(e) => setEmail(e.target.value)} placeholder="name@clinic…" dir="ltr" invalid={!!fieldErrors.internalEmail} />
            </Field>
          </div>
          <Field label={t('common:notes')} error={fieldErrors.notes}>
            <Textarea value={notes} onChange={(e) => setNotes(e.target.value)} placeholder={t('employees.form.notesPlaceholder')} invalid={!!fieldErrors.notes} />
          </Field>
          {isEdit && (
            <Field
              label={t('employees.form.status')}
              hint={becomingLeft ? t('employees.form.leftInline') : t('employees.form.statusHint')}
              error={fieldErrors.status}
            >
              <Select value={status} onChange={(e) => { setStatus(e.target.value); setLeftBlock(null) }} aria-label={t('employees.form.status')}>
                <option value="ACTIVE">{t('status.ACTIVE')}</option>
                <option value="ON_LEAVE">{t('status.ON_LEAVE')}</option>
                <option value="LEFT">{t('status.LEFT')}</option>
              </Select>
            </Field>
          )}
          {leftBlock && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 dark:border-amber-500/30 dark:bg-amber-500/15" data-testid="left-blocked" role="alert">
              <p className="flex items-start gap-2 text-sm font-medium text-amber-900 dark:text-amber-200">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                {t('employees.form.leftBlockedTitle')}
              </p>
              <p className="mt-1 text-xs text-amber-800 dark:text-amber-300">{t('employees.form.leftBlockedHint', { name: employee?.fullName ?? '' })}</p>
              {leftBlock.codes.length > 0 && (
                <ul className="mt-2 flex flex-wrap gap-1.5" data-testid="left-blocked-codes">
                  {leftBlock.codes.map((code) => (
                    <li key={code} className="rounded bg-white px-1.5 py-0.5 font-mono text-[11px] font-semibold text-amber-900 dark:text-amber-200" dir="ltr">{code}</li>
                  ))}
                </ul>
              )}
              <Link
                to={`/assignments?status=ACTIVE&employeeId=${employee?.id ?? ''}`}
                className="mt-2 inline-flex items-center gap-1 text-xs font-semibold text-brand-700 hover:underline"
                data-testid="left-blocked-link"
              >
                <ArrowRight className="h-3 w-3" /> {t('employees.form.leftBlockedLink')}
              </Link>
            </div>
          )}
        </div>
    </Dialog>
  )
}

/**
 * Phase 17 FE-17A — one dialog for both bulk actions (docs/PHASE_17_SAFETY.md §3).
 *
 * It says exactly what the action does before anything is sent: a status change touches the status column only
 * (handovers stay open, no asset is freed), and a delete is refused for anyone the handover history names —
 * which is why "Left" exists. After the call it stays open on the outcome: the names that changed and every row
 * the server skipped, with its reason. The page clears the selection and reloads the list underneath (the spec's
 * "after either action"), while this panel keeps the evidence of what happened.
 */
function BulkEmployeesDialog({ ids, names, status, onClose, onApplied }: {
  ids: string[]
  names: string[]
  /** null → delete; otherwise the status to set. */
  status: BulkStatus | null
  onClose: () => void
  /** The server answered: drop the selection and reload the list (called once). */
  onApplied: () => void
}) {
  const { t } = useTranslation(['people', 'common'])
  const setStatus = useBulkSetEmployeeStatus()
  const del = useBulkDeleteEmployees()
  const pending = setStatus.isPending || del.isPending
  const [result, setResult] = useState<{ done: string[]; skipped: BulkEmployeeSkipped[] } | null>(null)
  const [error, setError] = useState<string | null>(null)

  // Escape closes — but never mid-flight (that would hide the outcome the operator is waiting for).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !pending) onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose, pending])

  const submit = async () => {
    setError(null)
    try {
      if (status) {
        const res = await setStatus.mutateAsync({ ids, status })
        setResult({ done: res.updated, skipped: res.skipped })
      } else {
        const res = await del.mutateAsync({ ids })
        setResult({ done: res.deleted, skipped: res.skipped })
      }
      onApplied()
    } catch (err) {
      setError(errorText(err, t))
    }
  }

  const reasonText = (reason: string) => {
    const key = BULK_REASON_KEYS[reason]
    return key ? t(key) : reason
  }

  return (
    <Dialog
      title={status
        ? t('employees.bulk.statusTitle', { status: t(`status.${status}`) })
        : t('employees.bulk.deleteTitle', { count: ids.length })}
      subtitle={ids.length > 1 ? t('employees.bulk.selected', { count: ids.length }) : undefined}
      onClose={() => { if (!pending) onClose() }}
      width="max-w-xl"
      footer={result ? (
        <Button variant="secondary" onClick={onClose}>{t('common:close')}</Button>
      ) : (
        <>
          <Button variant="secondary" onClick={onClose} disabled={pending}>{t('common:cancel')}</Button>
          <Button variant={status ? 'primary' : 'danger'} onClick={submit} loading={pending}>
            {status ? t('employees.bulk.statusConfirm') : t('employees.bulk.deleteConfirm')}
          </Button>
        </>
      )}
    >
        {result ? (
          <div className="space-y-4">
            {result.done.length > 0 && (
              <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2.5 dark:border-emerald-500/30 dark:bg-emerald-500/15" data-testid="bulk-done">
                <p className="flex items-start gap-2 text-sm font-medium text-emerald-900 dark:text-emerald-200">
                  <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                  {status
                    ? t('employees.bulk.statusDone', { count: result.done.length })
                    : t('employees.bulk.deletedDone', { count: result.done.length })}
                </p>
                {status && <p className="mt-0.5 text-xs text-emerald-800 dark:text-emerald-300">{t('employees.bulk.statusDoneHint')}</p>}
                <ul className="mt-2 flex flex-wrap gap-1.5" data-testid="bulk-done-names">
                  {result.done.map((name) => (
                    <li key={name} className="rounded bg-white px-1.5 py-0.5 text-[11px] font-semibold text-emerald-800 dark:text-emerald-300">{name}</li>
                  ))}
                </ul>
              </div>
            )}

            {result.skipped.length > 0 && (
              <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 dark:border-amber-500/30 dark:bg-amber-500/15" data-testid="bulk-skipped">
                <p className="flex items-center gap-2 text-sm font-medium text-amber-900 dark:text-amber-200">
                  <AlertTriangle className="h-4 w-4 shrink-0" /> {t('employees.bulk.skippedTitle', { count: result.skipped.length })}
                </p>
                <p className="mt-1 text-xs text-amber-800 dark:text-amber-300">{t('employees.bulk.skippedHint')}</p>
                <ul className="mt-2 space-y-2">
                  {result.skipped.map((row) => (
                    <li key={row.id} className="text-xs">
                      <span className="font-semibold text-amber-900 dark:text-amber-200">{row.fullName ?? row.id}</span>
                      <span className="mt-0.5 block text-amber-800 dark:text-amber-300" data-testid="bulk-skip-reason">{reasonText(row.reason)}</span>
                      {status === 'LEFT' && ACTIVE_HANDOVER_REASONS.has(row.reason) && (
                        <Link
                          to={`/assignments?status=ACTIVE&employeeId=${row.id}`}
                          className="mt-1 inline-flex items-center gap-1 text-xs font-semibold text-brand-700 hover:underline"
                          data-testid="bulk-skip-return-link"
                        >
                          <ArrowRight className="h-3 w-3" /> {t('employees.bulk.returnFirstLink')}
                        </Link>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        ) : (
          <div className="space-y-4">
            <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5">
              <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">{t('employees.bulk.listLabel', { count: ids.length })}</p>
              <ul className="mt-1 max-h-32 space-y-0.5 overflow-y-auto text-sm text-slate-800" data-testid="bulk-targets">
                {names.map((name) => <li key={name}>{name}</li>)}
              </ul>
            </div>

            {status === 'LEFT' ? (
              <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 dark:border-amber-500/30 dark:bg-amber-500/15" data-testid="bulk-left-explain">
                <p className="text-sm font-medium text-amber-900 dark:text-amber-200">{t('employees.bulk.leftExplain')}</p>
                <p className="mt-1 text-xs text-amber-800 dark:text-amber-300">{t('employees.bulk.leftKeep')}</p>
              </div>
            ) : status ? (
              <p className="rounded-lg border border-brand-200 bg-brand-50 px-3 py-2.5 text-sm text-brand-900" data-testid="bulk-status-explain">
                {t('employees.bulk.statusExplain')}
              </p>
            ) : (
              <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 dark:border-red-500/30 dark:bg-red-500/15" data-testid="bulk-delete-explain">
                <p className="text-sm text-red-900 dark:text-red-200">{t('employees.bulk.deleteExplain')}</p>
                <p className="mt-1 text-xs font-semibold text-red-800 dark:text-red-300">{t('employees.bulk.deleteWarn')}</p>
              </div>
            )}

            {error && (
              <p className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800 dark:border-red-500/30 dark:bg-red-500/15 dark:text-red-300" data-testid="bulk-error">{error}</p>
            )}
          </div>
        )}
    </Dialog>
  )
}

export default function EmployeesPage() {
  const { t } = useTranslation(['people', 'common'])
  const loc = useLocation()
  // Back from a row returns to the same scroll position in the same filtered list.
  useScrollRestore(loc.pathname)
  const user = useAuthStore((s) => s.user)
  /**
   * Phase 28 — the New / Edit / Delete controls follow `people:write` (ADMIN + IT_HELPDESK), the same
   * capability the server's employee routes require, instead of a bare ADMIN comparison.
   */
  const admin = hasCapability(user?.role, 'people:write')
  /**
   * Phase 17 FE-17A — both bulk routes take an explicit ADMIN/MANAGER role list on the server, so the checkbox
   * column and the selection bar exist only for them (a team leader would get a 403; the help desk's
   * `people:write` does not reach the bulk endpoint either).
   */
  const canBulk = user?.role === 'ADMIN' || user?.role === 'MANAGER'
  const rooms = useRooms()
  const depts = useDepartments()
  /**
   * Phase 18 FE-18B — the URL is the only copy of every filter (docs/PHASE_18_LIST_STATE.md): opening an
   * employee and pressing Back lands on the same room / team / status / sort / page, not on a clean list.
   * No filter keeps a second `useState` here.
   */
  const f = useListUrlState(['q', 'roomId', 'departmentTeamId', 'status', 'sort', 'order', 'page'])
  const urlQ = f.get('q')
  const roomId = f.get('roomId')
  const departmentTeamId = f.get('departmentTeamId')
  const page = Math.max(1, Number(f.get('page')) || 1)
  const setPage = (p: number) => f.set({ page: p > 1 ? p : '' })
  /**
   * The status view (Phase 17 FE-17C) is a filter too. `OPEN` is the default, so it is never written to the URL:
   * the everyday list opens with a clean link and “Clear” has nothing to remove.
   */
  const rawStatus = f.get('status')
  const statusView: StatusView = (STATUS_VIEWS as readonly string[]).includes(rawStatus) ? (rawStatus as StatusView) : 'OPEN'
  /** The view the operator was in before “Show who left”, so “Hide” returns them to it. */
  const prevView = useRef<StatusView>('OPEN')
  const { sort, order, toggle } = useSort('fullName', 'asc')
  const [open, setOpen] = useState<Set<string>>(new Set())
  const [openAsset, setOpenAsset] = useState<string | null>(null)
  const [form, setForm] = useState<{ open: boolean; editing: Employee | null }>({ open: false, editing: null })
  /** The search box keeps the operator's characters (the caret never jumps); only the settled value is written. */
  const [q, setQ] = useState(urlQ)
  const dq = useDebouncedValue(q)
  // Input → URL (debounced), and a filter change puts the list back on page 1 in the same set().
  useEffect(() => { if (dq !== urlQ) f.set({ q: dq, page: '' }) }, [dq]) // eslint-disable-line react-hooks/exhaustive-deps
  // URL → input, for Back / a deep link / a cleared filter (never mid-word: `dq` is still behind then).
  useEffect(() => { if (urlQ !== dq) setQ(urlQ) }, [urlQ]) // eslint-disable-line react-hooks/exhaustive-deps
  const setRoomId = (v: string) => f.set({ roomId: v, page: '' })
  const setDept = (v: string) => f.set({ departmentTeamId: v, page: '' })

  // Team leaders are scoped server-side (their room only); we hide the room filter for them.
  const leader = user?.role === 'TEAM_LEADER'
  // Phase 17 FE-17C — the server's `/employees` has no status filter, so the page holds the whole (search / room /
  // team / sort) result and narrows it by status here; see `useEmployeeDirectory`.
  const list = useEmployeeDirectory({ q: dq || undefined, roomId: (!leader && roomId) || undefined, departmentTeamId: departmentTeamId || undefined, ...sortParams(sort, order) })
  const sortTitle = (label: string) => t('sortBy', { label })

  /* ---------- Phase 17 FE-17C: the status view — Active + On leave by default ---------- */
  // A leaver keeps their row, their handovers and their timeline; the default view only leaves them out of the
  // everyday list. “Show N who left” flips to the whole directory and back to the view the operator came from.
  const allRows = list.data?.items ?? []
  const allowedStatuses = VIEW_STATUSES[statusView]
  const visibleRows = allowedStatuses ? allRows.filter((e) => allowedStatuses.includes(e.status)) : allRows
  const leftCount = allRows.reduce((n, e) => (e.status === 'LEFT' ? n + 1 : n), 0)
  const leaversVisible = showsLeft(statusView)
  const pageCount = Math.max(1, Math.ceil(visibleRows.length / LIST_PAGE_SIZE))
  /** `?page=` can outlive a filter change — never show an empty page while matching rows exist. */
  const currentPage = Math.min(Math.max(1, page), pageCount)
  const items = visibleRows.slice((currentPage - 1) * LIST_PAGE_SIZE, currentPage * LIST_PAGE_SIZE)
  const toggleLeavers = () => {
    if (leaversVisible) { f.set({ status: prevView.current === 'OPEN' ? '' : prevView.current, page: '' }); return }
    prevView.current = statusView
    f.set({ status: 'ALL', page: '' })
  }
  const pickStatusView = (next: StatusView) => {
    if (next === statusView) return
    f.set({ status: next === 'OPEN' ? '' : next, page: '' })
  }

  /* ---------- Phase 18 FE-18E: the filter card ---------- */
  // A filter counts when it is not the default: a search word, a room, a team, and a status view other than OPEN.
  // The room is not a filter at all for a team leader (the server already scopes them to it), so it never counts.
  const activeFilters = [urlQ, leader ? '' : roomId, departmentTeamId, statusView === 'OPEN' ? '' : statusView].filter(Boolean).length
  // The chips name what was picked: the room CODE, the team NAME. Until the option lists answer, the raw id is better
  // than an empty chip — it is still what the URL says.
  const roomChip = (rooms.data ?? []).find((r) => r.id === roomId)?.code ?? roomId
  const teamChip = (depts.data ?? []).find((d) => d.id === departmentTeamId)?.name ?? departmentTeamId
  // “Clear all” empties the filters themselves in one write — sort, order and the page survive it.
  const clearFilters = () => { setQ(''); f.set({ q: '', roomId: '', departmentTeamId: '', status: '', page: '' }) }

  /* ---------- Phase 17: row selection → bulk status / bulk delete ---------- */
  // Same pattern as the assignment list: a page-scoped select-all, and a selection that belongs to the rows it
  // was made on — any filter, sort or page change drops it so a hidden row can never be changed by accident.
  const pageIds = items.map((e) => e.id)
  const [selected, setSelected] = useState<string[]>([])
  const allOnPageSelected = pageIds.length > 0 && pageIds.every((id) => selected.includes(id))
  const someOnPageSelected = pageIds.some((id) => selected.includes(id))
  const headBox = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (headBox.current) headBox.current.indeterminate = someOnPageSelected && !allOnPageSelected
  }, [someOnPageSelected, allOnPageSelected])
  useEffect(() => { setSelected([]) }, [dq, roomId, departmentTeamId, statusView, sort, order, page])

  const toggleRow = (id: string) =>
    setSelected((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]))
  const togglePage = () =>
    setSelected((cur) =>
      allOnPageSelected ? cur.filter((id) => !pageIds.includes(id)) : [...cur, ...pageIds.filter((id) => !cur.includes(id))],
    )

  /**
   * The dialog holds its own SNAPSHOT of the ids and names: the spec wants the selection cleared and the list
   * reloaded as soon as the server answers, but the result panel must still be able to name the rows it changed.
   */
  const [action, setAction] = useState<{ ids: string[]; names: string[]; status: BulkStatus | null } | null>(null)
  const openBulk = (next: BulkStatus | null) => {
    const rows = items.filter((e) => selected.includes(e.id))
    if (!rows.length) return
    setAction({ ids: rows.map((e) => e.id), names: rows.map((e) => e.fullName), status: next })
  }
  const afterBulk = () => {
    setSelected([])
    void list.refetch()
  }

  return (
    <>
      <PageHeader
        title={t('employees.title')}
        subtitle={leader && user?.room ? t('employees.subtitleRoom', { code: user.room.code }) : t('employees.subtitle')}
        actions={admin ? <Button variant="primary" onClick={() => setForm({ open: true, editing: null })}><Plus className="h-4 w-4" />{t('employees.new')}</Button> : undefined}
      />
      {/*
        Phase 18 FE-18E — one filter card instead of a four-column grid of loose controls.
        Before this the search box, the Room select and the Team select were bare (placeholder only) while Status sat
        inside a <Field>, so Status started one label-row lower and the whole row looked broken. Now every control in
        a row carries the same <Field> label, so all four start on the same pixel line.
      */}
      <div className="card mb-4 overflow-hidden" data-testid="employees-filters">
        {/* Header strip: what the card is, and — only when something is on — how many filters and a way out. */}
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-slate-100 px-4 py-2.5 dark:border-slate-700">
          <h2 className="text-xs font-semibold uppercase tracking-wide text-slate-500">{t('employees.filters.title')}</h2>
          {activeFilters > 0 && (
            <div className="flex items-center gap-3">
              <span className="text-xs text-slate-500" aria-live="polite" data-testid="employees-active-filters">
                {t('employees.filters.active', { count: activeFilters })}
              </span>
              <button
                type="button"
                onClick={clearFilters}
                className="rounded text-xs font-semibold text-brand-700 underline-offset-2 hover:underline"
                data-testid="employees-clear-filters"
              >
                {t('employees.filters.clearAll')}
              </button>
            </div>
          )}
        </div>

        {/* Who and Status view share one band: both group headings sit on the same line, so all four controls
            start on the same pixel line. From xl the status view is a narrow column after the three Who columns;
            below that the group drops under them at full width — never a half row and never a squeezed column. */}
        <div className="px-4 py-3 xl:flex xl:items-start xl:gap-6">
          <section className="min-w-0 flex-1">
            <p className="mb-2 h-4 text-[11px] font-semibold uppercase leading-4 tracking-wider text-slate-400">{t('employees.filters.groupWho')}</p>
            <div className={`grid gap-3 sm:grid-cols-2 ${leader ? '' : 'lg:grid-cols-3'}`}>
              <Field label={t('common:search')}>
                <div className="relative">
                  <Search className="pointer-events-none absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                  <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('employees.searchPlaceholder')} className="ps-9" maxLength={100} aria-label={t('employees.searchAria')} />
                </div>
              </Field>
              {!leader && (
                <Field label={t('employees.form.room')}>
                  <SearchableSelect ariaLabel={t('employees.form.room')} options={(rooms.data ?? []).map((r) => ({ value: r.id, label: r.code }))} value={roomId} onChange={setRoomId} placeholder={t('employees.filterRoomsPlaceholder')} selectPlaceholder={t('employees.allRooms')} notFound={t('common:notFound')} />
                </Field>
              )}
              <Field label={t('employees.form.team')}>
                <SearchableSelect ariaLabel={t('employees.form.team')} options={(depts.data ?? []).map((d) => ({ value: d.id, label: d.name }))} value={departmentTeamId} onChange={setDept} placeholder={t('employees.filterTeamsPlaceholder')} selectPlaceholder={t('employees.allTeams')} notFound={t('common:notFound')} />
              </Field>
            </div>
          </section>

          {/* Status view — the tested select, now labelled like everything above it. */}
          <section className="mt-3 min-w-0 border-t border-slate-100 pt-3 sm:mt-4 xl:mt-0 xl:w-64 xl:shrink-0 xl:border-0 xl:pt-0 dark:border-slate-700">
            <p className="mb-2 h-4 text-[11px] font-semibold uppercase leading-4 tracking-wider text-slate-400">{t('employees.filters.groupStatus')}</p>
            <Field label={t('employees.statusFilter')}>
              <Select
                value={statusView}
                onChange={(e) => pickStatusView(e.target.value as StatusView)}
                aria-label={t('employees.statusFilterAria')}
                /* A <select> lays out 2px shorter than an <input> in Chrome; pinning the height keeps the row level. */
                className="h-[38px]"
                data-testid="employees-status-filter"
              >
                {STATUS_VIEWS.map((v) => (
                  <option key={v} value={v}>{t(`employees.statusView.${v}`)}</option>
                ))}
              </Select>
            </Field>
          </section>
        </div>

        {/* Active filters, each removable on its own — the row does not exist when nothing is filtered. */}
        {activeFilters > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 border-t border-slate-100 px-4 py-2.5 dark:border-slate-700" data-testid="employees-filter-chips">
            {urlQ && (
              <FilterChip
                label={t('common:search')}
                value={urlQ}
                clearAria={t('employees.filters.chipClear', { label: t('common:search') })}
                onClear={() => { setQ(''); f.set({ q: '', page: '' }) }}
              />
            )}
            {!leader && roomId && (
              <FilterChip
                label={t('employees.form.room')}
                value={<span dir="ltr">{roomChip}</span>}
                clearAria={t('employees.filters.chipClear', { label: t('employees.form.room') })}
                onClear={() => setRoomId('')}
              />
            )}
            {departmentTeamId && (
              <FilterChip
                label={t('employees.form.team')}
                value={teamChip}
                clearAria={t('employees.filters.chipClear', { label: t('employees.form.team') })}
                onClear={() => setDept('')}
              />
            )}
            {statusView !== 'OPEN' && (
              <FilterChip
                label={t('employees.statusFilter')}
                value={t(`employees.statusView.${statusView}`)}
                clearAria={t('employees.filters.chipClear', { label: t('employees.statusFilter') })}
                onClear={() => pickStatusView('OPEN')}
              />
            )}
          </div>
        )}

        {/* Footer strip — a test reads both of these testids, so they stay exactly where they were. */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 px-4 py-2.5 dark:border-slate-700" data-testid="employees-status-bar">
          <p className="text-xs text-slate-500" aria-live="polite" data-testid="employees-visible-count">
            {t('employees.summary', { count: visibleRows.length })}
          </p>
          {leftCount > 0 && statusView !== 'LEFT' && (
            <Button
              variant="secondary"
              size="sm"
              onClick={toggleLeavers}
              aria-pressed={leaversVisible}
              data-testid="employees-toggle-left"
            >
              {leaversVisible ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              {leaversVisible ? t('employees.hideLeft', { count: leftCount }) : t('employees.showLeft', { count: leftCount })}
            </Button>
          )}
        </div>
      </div>
      {canBulk && selected.length > 0 && (
        <div className="mb-4 flex flex-wrap items-center gap-3 rounded-xl border border-brand-200 bg-brand-50 px-4 py-2.5" data-testid="employee-selection-bar">
          <span className="text-sm font-semibold text-brand-900" aria-live="polite" data-testid="employee-selection-count">
            {t('employees.bulk.selected', { count: selected.length })}
          </span>
          <div className="w-44">
            <Select
              value=""
              aria-label={t('employees.bulk.statusMenuAria')}
              data-testid="employee-bulk-status"
              onChange={(e) => {
                const v = e.target.value as BulkStatus | ''
                // The empty option is the placeholder — choosing it must never fall through to a delete.
                if (v) openBulk(v)
              }}
            >
              <option value="">{t('employees.bulk.setStatus')}</option>
              {BULK_STATUSES.map((s) => <option key={s} value={s}>{t(`status.${s}`)}</option>)}
            </Select>
          </div>
          <Button size="sm" variant="danger" onClick={() => openBulk(null)} aria-label={t('employees.bulk.deleteAria')} data-testid="employee-bulk-delete">
            <Trash2 className="h-4 w-4" /> {t('employees.bulk.delete')}
          </Button>
          <button type="button" onClick={() => setSelected([])} className="text-xs font-medium text-brand-800 underline-offset-2 hover:underline">
            {t('common:clear')}
          </button>
        </div>
      )}
      <div className="card overflow-hidden">
        {list.isLoading ? <Spinner label={t('common:loading')} /> : list.isError ? <div className="p-4"><ErrorState bare error={list.error} onRetry={() => list.refetch()} /></div> : !allRows.length ? (
          <EmptyState title={t('employees.empty')} action={admin ? <Button variant="secondary" size="sm" onClick={() => setForm({ open: true, editing: null })}><Plus className="h-4 w-4" />{t('employees.new')}</Button> : undefined} />
        ) : !visibleRows.length ? (
          <EmptyState
            title={leftCount > 0 && !leaversVisible ? t('employees.emptyHiddenTitle') : t('employees.emptyViewTitle')}
            hint={leftCount > 0 && !leaversVisible ? t('employees.emptyHiddenHint') : t('employees.emptyViewHint')}
            action={leftCount > 0 && !leaversVisible
              ? <Button variant="secondary" size="sm" onClick={toggleLeavers}><Eye className="h-4 w-4" />{t('employees.showLeft', { count: leftCount })}</Button>
              : undefined}
          />
        ) : (
          <>
            <TableWrap>
              <thead className="bg-slate-50"><tr>
                {canBulk && (
                  <th className="th w-10">
                    <input
                      ref={headBox}
                      type="checkbox"
                      className="h-4 w-4 rounded border-slate-300 accent-brand-600"
                      checked={allOnPageSelected}
                      onChange={togglePage}
                      disabled={pageIds.length === 0}
                      aria-label={allOnPageSelected ? t('employees.bulk.clearPageSelectionAria') : t('employees.bulk.selectAllAria')}
                      title={t('employees.bulk.selectAllTitle')}
                      data-testid="employees-select-all"
                    />
                  </th>
                )}
                <SortTh label={t('employees.colName')} title={sortTitle(t('employees.colName'))} sortKey="fullName" sort={sort} order={order} onSort={toggle} />
                <SortTh label={t('employees.colTeam')} title={sortTitle(t('employees.colTeam'))} sortKey="department" sort={sort} order={order} onSort={toggle} />
                <SortTh label={t('employees.colRoom')} title={sortTitle(t('employees.colRoom'))} sortKey="room" sort={sort} order={order} onSort={toggle} />
                <th className="th">{t('employees.colContact')}</th><th className="th">{t('employees.colStatus')}</th>
                <SortTh label={t('employees.colCreated')} title={sortTitle(t('employees.colCreated'))} sortKey="createdAt" sort={sort} order={order} onSort={toggle} />
                <th className="th">{t('employees.colDevices')}</th>
                {admin && <th className="th">{t('employees.colActions')}</th>}
              </tr></thead>
              <tbody className="divide-y divide-slate-100">
                {items.map((e) => (
                  <tr key={e.id} className={`align-top hover:bg-slate-50 ${selected.includes(e.id) ? 'bg-brand-50/60' : ''}`}>
                    {canBulk && (
                      <td className="td">
                        <input
                          type="checkbox"
                          className="h-4 w-4 rounded border-slate-300 accent-brand-600"
                          checked={selected.includes(e.id)}
                          onChange={() => toggleRow(e.id)}
                          aria-label={t('employees.bulk.selectRowAria', { name: e.fullName })}
                          data-testid="employee-row-check"
                        />
                      </td>
                    )}
                    <td className="td">
                      <Link to={`/employees/${e.id}`} className="font-medium text-slate-900 hover:text-brand-700">{e.fullName}</Link>
                    </td>
                    <td className="td">{e.departmentTeam?.name ?? '—'}</td>
                    <td className="td">{e.room?.code ? <span dir="ltr">{e.room.code}</span> : '—'}</td>
                    <td className="td text-xs">{e.internalEmail || e.phoneContact ? <span dir="ltr">{e.internalEmail ?? e.phoneContact}</span> : '—'}</td>
                    <td className="td"><Badge tone={STATUS_TONE[e.status] ?? 'slate'}>{t(`status.${e.status}`, { defaultValue: e.status })}</Badge></td>
                    <td className="td whitespace-nowrap text-xs">{e.createdAt ? fmtDate(e.createdAt) : '—'}</td>
                    <td className="td">
                      {open.has(e.id)
                        ? <Devices employeeId={e.id} onOpen={setOpenAsset} />
                        : <Button size="sm" variant="ghost" onClick={() => setOpen((s) => new Set(s).add(e.id))}>{t('employees.viewDevices')}</Button>}
                    </td>
                    {admin && (
                      <td className="td">
                        <div className="flex gap-1">
                          <Button size="sm" variant="ghost" onClick={() => setForm({ open: true, editing: e })} aria-label={t('employees.editAria', { name: e.fullName })}><Pencil className="h-4 w-4" /></Button>
                          <DeleteEmployeeRowButton employee={e} onDelete={() => setAction({ ids: [e.id], names: [e.fullName], status: null })} />
                        </div>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </TableWrap>
            <Pagination page={currentPage} pageSize={LIST_PAGE_SIZE} total={visibleRows.length} onChange={setPage} />
          </>
        )}
      </div>
      {form.open && <EmployeeFormModal employee={form.editing} onClose={() => setForm({ open: false, editing: null })} />}
      {action && (
        <BulkEmployeesDialog
          // A fresh instance per action: a dialog must never show the previous action's result panel over a new
          // confirmation (that made a delete look as if it had already deleted the last batch).
          key={`${action.status ?? 'DELETE'}:${action.ids.join(',')}`}
          ids={action.ids}
          names={action.names}
          status={action.status}
          onClose={() => setAction(null)}
          onApplied={afterBulk}
        />
      )}
      {openAsset && <AssetDrawer assetId={openAsset} onClose={() => setOpenAsset(null)} />}
    </>
  )
}
