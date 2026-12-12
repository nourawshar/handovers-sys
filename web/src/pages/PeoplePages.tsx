import { Link, useLocation } from 'react-router-dom'
import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AlertTriangle, CheckCircle2, Plus, RotateCcw, X } from 'lucide-react'
import { useAssignments, useBulkReturnAssignments, useDepartments, useEmployee, useEmployees, useRooms } from '@/api/hooks'
import type { BulkReturnResult } from '@/api/types'
import { CONDITIONS } from '@/api/types'
import { errorText } from '@/api/client'
import { useAuthStore } from '@/store/auth'
import { can } from '@/lib/permissions'
import { useDebouncedValue, useListUrlState, useScrollRestore } from '@/hooks/listUrlState'
import { fmtDate } from '@/lib/utils'
import { Badge, Button, Dialog, EmptyState, ErrorState, Field, Input, PageHeader, Pagination, SearchableSelect, Select, Spinner, TableWrap } from '@/components/ui'
import { AssignmentStatus, conditionLabel, statusLabel, typeLabel } from '@/components/AssignmentLabels'
import { SortTh, sortParams, useSort } from '@/components/SortHeader'

/**
 * People pages. Rooms and departments live in their own files since Phase 13 FE-I3
 * (`/pages/RoomsPage.tsx`, `/pages/DepartmentsPage.tsx`); they are re-exported here so the routes in
 * App.tsx keep importing from one place.
 */
export { RoomsPage } from './RoomsPage'
export { DepartmentsPage } from './DepartmentsPage'

const LIST_TYPES = ['PHONE', 'LAPTOP', 'PRINTER', 'SIM', 'COMPUTERS', 'MONITORS', 'MOUSE', 'KEYBOARDS', 'HEADPHONES', 'GENERAL'] as const
const LIST_STATUSES = ['DRAFT', 'ACTIVE', 'RETURNED', 'CLOSED'] as const

/** The three reasons `POST /assignments/bulk/return` names; any other value is a failure sentence, shown as sent. */
const SKIP_REASON_KEYS: Record<string, string> = {
  'not active': 'bulk.reasonNotActive',
  forbidden: 'bulk.reasonForbidden',
  'not found': 'bulk.reasonNotFound',
}

/** Only an ACTIVE handover can be returned — the server answers `not active` for every other status. */
const isReturnable = (status: string) => status === 'ACTIVE'

/**
 * Phase 16 follow-up — the cleanup screen's ACTIVE hint deep-links here (`/assignments?status=ACTIVE`, plus
 * `&departmentTeamId=…` / `&roomId=…` when the purge was scoped), so the list takes its first render's filters from
 * the URL. `GET /assignments` answers 400 for a status/type outside its enums and for a non-UUID id, so anything that
 * is not one of ours is dropped instead of sent: a typo'd link then lands on the plain list, never on an error.
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** Phase 20 FE-20B — the three "needs attention" flags the dashboard's cards link to. `1` is what the links send;
 *  `true` is the other spelling the API accepts. Anything else is off, so a typo'd link lands on the plain list. */
const FLAG_KEYS = ['overdue', 'waBackupStale', 'unreturned'] as const
const asFlag = (v: string) => (v === '1' || v === 'true' ? '1' : '')
/** The query keys read (and, on “Clear filters”, dropped) here. */
const URL_FILTER_PARAMS = ['status', 'type', 'employeeId', 'roomId', 'departmentTeamId', 'q', ...FLAG_KEYS] as const
/** Phase 18 FE-18B adds the date range, the sort and the page to the same contract (docs/PHASE_18_LIST_STATE.md). */
const URL_LIST_KEYS = [...URL_FILTER_PARAMS, 'assignedFrom', 'assignedTo', 'sort', 'order', 'page'] as const

const oneOf = (allowed: readonly string[], v: string) => (allowed.includes(v) ? v : '')
const asUuid = (v: string) => {
  const s = v.trim()
  return UUID_RE.test(s) ? s.toLowerCase() : ''
}

/** What the URL asks this page to filter on — every blank entry means “no such filter”. */
function filtersFromQuery(get: (key: string) => string) {
  return {
    status: oneOf(LIST_STATUSES, get('status')),
    type: oneOf(LIST_TYPES, get('type')),
    employeeId: asUuid(get('employeeId')),
    roomId: asUuid(get('roomId')),
    /** The purge hint names it `departmentTeamId` (the API's own name); the page's field is `departmentId`. */
    departmentId: asUuid(get('departmentTeamId')),
    q: get('q').trim().slice(0, 100), // the route caps `q` at 100 characters
    from: get('assignedFrom'),
    to: get('assignedTo'),
    /** Phase 20 FE-20B — `'1'` or `''`, so the panel's tick and the request agree on what is on. */
    overdue: asFlag(get('overdue')),
    waBackupStale: asFlag(get('waBackupStale')),
    unreturned: asFlag(get('unreturned')),
  }
}

/**
 * Phase 16 FE-16A — "Return N assignments" (docs/PHASE_16_CLEANUP.md §4).
 *
 * An ACTIVE handover is never deleted in place: returning it closes the handover, puts its assets back in
 * inventory and keeps the record. The dialog says exactly that in one plain sentence before anything is
 * sent, and the condition select defaults to "keep the current condition" — an untouched select is left
 * out of the request entirely, so no condition is ever written back by accident.
 *
 * After the call it stays open on the outcome — the codes that were closed and every row the server
 * refused with its reason — because a bulk action with a silent partial failure is worse than no action.
 */
interface ReturnAssignmentsDialogProps {
  /** A snapshot of the selected ids — the page clears its selection as soon as the return succeeds. */
  ids: string[]
  onClose: () => void
  /** Called once, after the server answered: the caller drops the selection and lets the lists refresh. */
  onReturned: (result: BulkReturnResult) => void
  /** Re-runs the list behind the dialog and closes it. */
  onRefresh: () => void
}

function ReturnAssignmentsDialog({ ids, onClose, onReturned, onRefresh }: ReturnAssignmentsDialogProps) {
  const { t } = useTranslation(['assignments', 'common'])
  const bulk = useBulkReturnAssignments()
  /** `''` = keep every asset's current condition (sent as no `returnCondition` at all). */
  const [condition, setCondition] = useState('')
  const [result, setResult] = useState<BulkReturnResult | null>(null)
  const [error, setError] = useState<string | null>(null)

  // Escape closes — but never while the return is in flight (that would hide its outcome).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !bulk.isPending) onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose, bulk.isPending])

  const submit = async () => {
    setError(null)
    try {
      const res = await bulk.mutateAsync({ ids, returnCondition: condition || null })
      setResult(res)
      onReturned(res)
    } catch (err) {
      setError(errorText(err, t))
    }
  }

  const reasonText = (reason: string) => {
    const key = SKIP_REASON_KEYS[reason]
    return key ? t(key) : reason
  }

  return (
    <Dialog
      title={t('bulk.dialogTitle', { count: ids.length })}
      subtitle={t('bulk.dialogSubtitle')}
      onClose={() => { if (!bulk.isPending) onClose() }}
      width="max-w-xl"
      footer={result ? (
        <>
          <Button variant="secondary" onClick={onClose}>{t('common:close')}</Button>
          <Button onClick={onRefresh}>
            <RotateCcw className="h-4 w-4" /> {t('bulk.refresh')}
          </Button>
        </>
      ) : (
        <>
          <Button variant="secondary" onClick={onClose} disabled={bulk.isPending}>{t('common:cancel')}</Button>
          <Button onClick={submit} loading={bulk.isPending}>
            <RotateCcw className="h-4 w-4" /> {t('bulk.confirm', { count: ids.length })}
          </Button>
        </>
      )}
    >
        {result ? (
          <div className="space-y-4">
            <div className="flex items-start gap-3 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2.5 dark:border-emerald-500/30 dark:bg-emerald-500/15">
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
              <div className="min-w-0 text-sm text-emerald-900 dark:text-emerald-200">
                <p className="font-medium">{t('bulk.done', { count: result.returned.length })}</p>
                <p className="mt-0.5 text-xs">{t('bulk.doneHint')}</p>
                {result.returned.length > 0 && (
                  <ul className="mt-2 flex flex-wrap gap-1.5" data-testid="returned-codes">
                    {result.returned.map((code) => (
                      <li key={code} className="rounded bg-white px-1.5 py-0.5 font-mono text-[11px] font-semibold text-emerald-800 dark:text-emerald-300" dir="ltr">
                        {code}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>

            {result.skipped.length > 0 && (
              <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 dark:border-amber-500/30 dark:bg-amber-500/15" data-testid="skipped-rows">
                <p className="flex items-center gap-2 text-sm font-medium text-amber-900 dark:text-amber-200">
                  <AlertTriangle className="h-4 w-4 shrink-0" /> {t('bulk.skippedTitle', { count: result.skipped.length })}
                </p>
                <p className="mt-1 text-xs text-amber-800 dark:text-amber-300">{t('bulk.skippedHint')}</p>
                <ul className="mt-2 space-y-2">
                  {result.skipped.map((row) => (
                    <li key={row.id} className="text-xs text-amber-900 dark:text-amber-200">
                      <span className="font-mono font-semibold" dir="ltr">{row.code ?? row.id}</span>
                      <span className="mt-0.5 block text-amber-800 dark:text-amber-300">{reasonText(row.reason)}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={onClose}>{t('common:close')}</Button>
              <Button onClick={onRefresh}>
                <RotateCcw className="h-4 w-4" /> {t('bulk.refresh')}
              </Button>
            </div>
          </div>
        ) : (
          <div className="space-y-4 px-5 py-4">
            <p className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5 text-sm text-slate-700">
              {t('bulk.explain', { count: ids.length })}
            </p>

            <Field label={t('bulk.conditionLabel')} hint={t('bulk.conditionHint')}>
              <Select
                value={condition}
                onChange={(e) => setCondition(e.target.value)}
                disabled={bulk.isPending}
                aria-label={t('bulk.conditionLabel')}
              >
                <option value="">{t('bulk.keepCondition')}</option>
                {CONDITIONS.map((c) => (
                  <option key={c} value={c}>{conditionLabel(t, c)}</option>
                ))}
              </Select>
            </Field>

            {error && (
              <p className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800 dark:border-red-500/30 dark:bg-red-500/15 dark:text-red-300">{error}</p>
            )}
          </div>
        )}
    </Dialog>
  )
}

export function AssignmentsPage() {
  const { t } = useTranslation(['assignments', 'common'])
  const loc = useLocation()
  // Back from a handover lands on the same filtered page, at the same scroll position.
  useScrollRestore(loc.pathname)
  /**
   * Phase 18 FE-18B — every filter, the sort and the page live in the URL (docs/PHASE_18_LIST_STATE.md).
   * Before this the page copied the URL into state once on mount, so Back from a handover (and F5) came back
   * to an unfiltered list. `filtersFromQuery` still validates, because `GET /assignments` answers 400 for an
   * unknown status/type and for a non-UUID id — a typo'd link lands on the plain list, never on an error.
   */
  const f = useListUrlState(URL_LIST_KEYS)
  const filters = filtersFromQuery(f.get)
  const status = filters.status
  const type = filters.type
  const employeeId = filters.employeeId
  const roomId = filters.roomId
  const departmentId = filters.departmentId
  const from = filters.from
  const to = filters.to
  const q = filters.q
  const overdue = filters.overdue
  const waBackupStale = filters.waBackupStale
  const unreturned = filters.unreturned
  const page = Math.max(1, Number(f.get('page')) || 1)
  const setPage = (p: number) => f.set({ page: p > 1 ? p : '' })
  const { sort, order, toggle } = useSort('assignedAt', 'desc')
  const user = useAuthStore((s) => s.user)
  // `/employees` caps pageSize at 100 — asking for 200 was a 400, which left the Employee filter with
  // zero options. Typing searches the server via `q`, so 100 rows per request is plenty.
  const [employeeQ, setEmployeeQ] = useState('')
  const employees = useEmployees({ q: employeeQ || undefined, pageSize: 100, sort: 'fullName', order: 'asc' })
  /** The picked employee's NAME is not a filter: it keeps the picker readable while `/employees/:id` names it. */
  const [pickedEmployee, setPickedEmployee] = useState<{ value: string; label: string } | null>(null)
  // Phase 16 — the two new filters come from the same option lists every other screen uses.
  const rooms = useRooms()
  const departments = useDepartments()
  const employeeOpts = useMemo(() => {
    const opts = (employees.data?.items ?? []).map((e) => ({ value: e.id, label: e.fullName }))
    // Keep the current selection visible even when a later server search does not return it.
    if (pickedEmployee && !opts.some((o) => o.value === pickedEmployee.value)) opts.unshift(pickedEmployee)
    return opts
  }, [employees.data, pickedEmployee])
  /**
   * A deep-linked employee id arrives without a name. `/employees/:id` names it, so the picker reads as a person
   * instead of an empty box while the list is already narrowed to them. Only asked when it is needed.
   */
  const deepEmployee = useEmployee(employeeId && !pickedEmployee ? employeeId : undefined)
  useEffect(() => {
    const e = deepEmployee.data?.employee
    if (e) setPickedEmployee({ value: e.id, label: e.fullName })
  }, [deepEmployee.data])
  /** A direct pick keeps its label; a URL change from anywhere else (Back, Clear, a deep link) drops it. */
  useEffect(() => {
    setPickedEmployee((cur) => (cur && cur.value === employeeId ? cur : null))
  }, [employeeId])
  /** The search box keeps the operator's characters; the URL gets the settled value (and page goes back to 1). */
  const [search, setSearch] = useState(q)
  const debouncedSearch = useDebouncedValue(search)
  useEffect(() => {
    const settled = debouncedSearch.trim()
    if (settled !== filters.q) f.set({ q: settled, page: '' })
  }, [debouncedSearch]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (filters.q !== debouncedSearch.trim()) setSearch(filters.q) }, [filters.q]) // eslint-disable-line react-hooks/exhaustive-deps
  const [showReturns, setShowReturns] = useState(true)
  /**
   * Phase 20 FE-20B — `overdue` / `waBackupStale` / `unreturned` are BE-20B query keys that `useAssignments`'s
   * parameter type does not carry yet (`web/src/api/hooks.ts` is FE-20A's file this phase). `api.get` forwards
   * whatever it is handed, so they ride along in a spread: visible here, and no cast hiding a typo.
   */
  const attentionParams: Record<string, string> = {}
  if (overdue) attentionParams.overdue = '1'
  if (waBackupStale) attentionParams.waBackupStale = '1'
  if (unreturned) attentionParams.unreturned = '1'
  const list = useAssignments({
    status: status || undefined,
    type: type || undefined,
    q: q || undefined,
    employeeId: employeeId || undefined,
    roomId: roomId || undefined,
    departmentTeamId: departmentId || undefined,
    assignedFrom: from || undefined,
    assignedTo: to || undefined,
    ...sortParams(sort, order),
    ...attentionParams,
    page,
    pageSize: 25,
  })
  // `useSort` already drops `page` when the sort changes, so the list goes back to page 1 with it.
  const sortProps = { sort, order, onSort: toggle }
  /** `SortTh` builds its tooltip in English by default — hand it ours. */
  const sortTitle = (label: string) => t('list.sortBy', { label })

  /* ---------- Phase 18 FE-18D: one chip per active filter ---------- */
  // The header count IS `chips.length`, so the badge can never disagree with the row under the groups.
  // `showReturns` is a display toggle, not a server filter, so it is not a chip.
  const roomName = rooms.data?.find((r) => r.id === roomId)?.code
  const departmentName = departments.data?.find((d) => d.id === departmentId)?.name
  const employeeName = pickedEmployee?.label ?? deepEmployee.data?.employee.fullName
  const chips: { key: string; label: string; value?: string; remove: () => void }[] = []
  if (q) chips.push({ key: 'q', label: t('common:search'), value: q, remove: () => { setSearch(''); f.set({ q: '', page: '' }) } })
  if (type) chips.push({ key: 'type', label: t('list.type'), value: typeLabel(t, type), remove: () => f.set({ type: '', page: '' }) })
  if (status) chips.push({ key: 'status', label: t('common:status'), value: statusLabel(t, status), remove: () => f.set({ status: '', page: '' }) })
  if (employeeId) chips.push({
    key: 'employeeId',
    label: t('common:employee'),
    value: employeeName ?? '—',
    remove: () => { setPickedEmployee(null); setEmployeeQ(''); f.set({ employeeId: '', page: '' }) },
  })
  if (roomId) chips.push({ key: 'roomId', label: t('common:room'), value: roomName ?? '—', remove: () => f.set({ roomId: '', page: '' }) })
  if (departmentId) chips.push({ key: 'departmentId', label: t('common:department'), value: departmentName ?? '—', remove: () => f.set({ departmentTeamId: '', page: '' }) })
  if (from) chips.push({ key: 'assignedFrom', label: t('list.assignedFrom'), value: fmtDate(from), remove: () => f.set({ assignedFrom: '', page: '' }) })
  if (to) chips.push({ key: 'assignedTo', label: t('list.assignedTo'), value: fmtDate(to), remove: () => f.set({ assignedTo: '', page: '' }) })
  // Phase 20 FE-20B — a flag chip carries no value: the label IS the sentence ("Overdue returns ✕").
  if (overdue) chips.push({ key: 'overdue', label: t('list.attention.overdueReturns'), remove: () => f.set({ overdue: '', page: '' }) })
  if (waBackupStale) chips.push({ key: 'waBackupStale', label: t('list.attention.waBackupOverdue'), remove: () => f.set({ waBackupStale: '', page: '' }) })
  if (unreturned) chips.push({ key: 'unreturned', label: t('list.attention.unreturnedItems'), remove: () => f.set({ unreturned: '', page: '' }) })
  const activeFilters = chips.length

  /**
   * “Clear filters” empties the URL itself (`f.clear()`), so a Back or a refresh cannot bring the filters the
   * operator just cleared back — and sort/order/page return to their defaults in the same move.
   */
  const clearFilters = () => {
    setSearch(''); setEmployeeQ(''); setPickedEmployee(null); setShowReturns(true)
    f.clear()
  }

  /* ---------- Phase 16: row selection → bulk return ---------- */
  // Only ACTIVE rows can be returned; a RETURNED/CLOSED/DRAFT row keeps a disabled box with the hint.
  const items = list.data?.items ?? []
  const selectableIds = items.filter((a) => isReturnable(a.status)).map((a) => a.id)
  const [selected, setSelected] = useState<string[]>([])
  const allOnPageSelected = selectableIds.length > 0 && selectableIds.every((id) => selected.includes(id))
  const someOnPageSelected = selectableIds.some((id) => selected.includes(id))
  const headBox = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (headBox.current) headBox.current.indeterminate = someOnPageSelected && !allOnPageSelected
  }, [someOnPageSelected, allOnPageSelected])

  // A selection belongs to the rows it was made on: any filter, sort or page change drops it, so a
  // hidden row can never be returned by accident.
  useEffect(() => {
    setSelected([])
  }, [q, type, status, employeeId, roomId, departmentId, from, to, overdue, waBackupStale, unreturned, showReturns, sort, order, page])

  const toggleRow = (id: string) =>
    setSelected((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]))
  const togglePage = () =>
    setSelected((cur) =>
      allOnPageSelected ? cur.filter((id) => !selectableIds.includes(id)) : [...cur, ...selectableIds.filter((id) => !cur.includes(id))],
    )

  // A SNAPSHOT of the ids: a successful return clears the selection, and the dialog then shows its own
  // result instead of "Return 0 assignments".
  const [returnIds, setReturnIds] = useState<string[] | null>(null)
  const onReturned = () => setSelected([])
  const refreshAfterReturn = () => {
    setReturnIds(null)
    void list.refetch()
  }

  return (
    <>
      <PageHeader
        title={t('title')}
        subtitle={t('subtitle')}
        actions={can(user?.role, 'assets.new') && (
          <>
            <Link to="/phones/assign"><Button><Plus className="h-4 w-4" /> {t('assignPhone')}</Button></Link>
            <Link to="/assignments/new"><Button variant="secondary"><Plus className="h-4 w-4" /> {t('assignOther')}</Button></Link>
          </>
        )}
      />
      {/* Phase 18 FE-18D — the filter card: a header strip, three labelled groups, then the chips
          row. Every control keeps its own <Field> label, so baselines line up inside a group. */}
      <div className="card mb-4 p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <h2 className="text-xs font-semibold uppercase tracking-wide text-slate-500">{t('list.groups.heading')}</h2>
          {activeFilters === 0 ? (
            <span className="text-xs text-slate-400" data-testid="active-filters" aria-live="polite">
              {t('list.noActiveFilters')}
            </span>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <span
                className="inline-flex items-center rounded-full bg-brand-50 px-2 py-0.5 text-xs font-medium text-brand-700 ring-1 ring-inset ring-brand-600/20"
                data-testid="active-filters"
                aria-live="polite"
              >
                {t('list.activeFilters', { count: activeFilters })}
              </span>
              <button
                type="button"
                onClick={clearFilters}
                className="text-xs font-medium text-slate-600 underline-offset-2 hover:text-brand-700 hover:underline"
              >
                {t('list.clearAll')}
              </button>
            </div>
          )}
        </div>

        <div className="space-y-4">
          {/* What — Search takes half the row on lg, Type and Status one column each. */}
          <section aria-labelledby="assignments-group-what">
            <h3 id="assignments-group-what" className="mb-2 flex items-center gap-2 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
              <span>{t('list.groups.what')}</span>
              <span aria-hidden="true" className="h-px flex-1 bg-slate-100" />
            </h3>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <Field label={t('common:search')} className="sm:col-span-2">
                <Input
                  className="h-[38px]"
                  value={search}
                  placeholder={t('list.searchPlaceholder')}
                  maxLength={100}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </Field>
              <Field label={t('list.type')}>
                <Select className="h-[38px]" value={type} onChange={(e) => f.set({ type: e.target.value, page: ''})} aria-label={t('list.type')}>
                  <option value="">{t('list.anyType')}</option>
                  {LIST_TYPES.map((value) => <option key={value} value={value}>{typeLabel(t, value)}</option>)}
                </Select>
              </Field>
              <Field label={t('common:status')}>
                <Select className="h-[38px]" value={status} onChange={(e) => f.set({ status: e.target.value, page: ''})} aria-label={t('common:status')}>
                  <option value="">{t('list.anyStatus')}</option>
                  {LIST_STATUSES.map((value) => <option key={value} value={value}>{statusLabel(t, value)}</option>)}
                </Select>
              </Field>
            </div>
            {/* Phase 20 FE-20B — the dashboard's three "needs attention" cards land here. Each is a tick, and each is
                also a chip below, so the control and the list can never disagree; the flag narrows on top of
                whatever else is set (status/room/…), it does not replace it. */}
            <div className="mt-3 flex flex-wrap items-center gap-x-5 gap-y-2 rounded-lg border border-slate-200 bg-slate-50/60 px-3 py-2 dark:border-slate-700 dark:bg-slate-800/40">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">{t('list.attention.heading')}</span>
              <label className="flex items-center gap-2 text-sm text-slate-700 dark:text-slate-300">
                <input
                  type="checkbox"
                  className="h-4 w-4 rounded border-slate-300 accent-brand-600 dark:border-slate-600"
                  checked={overdue === '1'}
                  onChange={(e) => f.set({ overdue: e.target.checked ? '1' : '', page: '' })}
                />
                {t('list.attention.overdueReturns')}
              </label>
              <label className="flex items-center gap-2 text-sm text-slate-700 dark:text-slate-300">
                <input
                  type="checkbox"
                  className="h-4 w-4 rounded border-slate-300 accent-brand-600 dark:border-slate-600"
                  checked={waBackupStale === '1'}
                  onChange={(e) => f.set({ waBackupStale: e.target.checked ? '1' : '', page: '' })}
                />
                {t('list.attention.waBackupOverdue')}
              </label>
              <label className="flex items-center gap-2 text-sm text-slate-700 dark:text-slate-300">
                <input
                  type="checkbox"
                  className="h-4 w-4 rounded border-slate-300 accent-brand-600 dark:border-slate-600"
                  checked={unreturned === '1'}
                  onChange={(e) => f.set({ unreturned: e.target.checked ? '1' : '', page: '' })}
                />
                {t('list.attention.unreturnedItems')}
              </label>
            </div>
          </section>

          {/* Who and where — three equal columns on lg, two on sm, one on mobile. */}
          <section aria-labelledby="assignments-group-who-where">
            <h3 id="assignments-group-who-where" className="mb-2 flex items-center gap-2 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
              <span>{t('list.groups.whoWhere')}</span>
              <span aria-hidden="true" className="h-px flex-1 bg-slate-100" />
            </h3>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              <Field label={t('common:employee')}>
                <SearchableSelect
                  ariaLabel={t('common:employee')}
                  options={employeeOpts}
                  value={employeeId}
                  onChange={(v) => {
                    setPickedEmployee(employeeOpts.find((o) => o.value === v) ?? null)
                    f.set({ employeeId: v, page: '' })
                  }}
                  onSearch={setEmployeeQ}
                  placeholder={t('list.employeeSearch')}
                  selectPlaceholder={employees.isLoading ? t('list.loadingEmployees') : t('list.anyEmployee')}
                  notFound={employees.isError ? t('list.employeesError') : t('list.noEmployees')}
                />
              </Field>
              <Field label={t('common:room')}>
                <Select
                  className="h-[38px]"
                  value={roomId}
                  onChange={(e) => f.set({ roomId: e.target.value, page: '' })}
                  aria-label={t('common:room')}
                  disabled={rooms.isError}
                >
                  <option value="">{t('list.anyRoom')}</option>
                  {(rooms.data ?? []).map((r) => <option key={r.id} value={r.id}>{r.code}</option>)}
                </Select>
              </Field>
              <Field label={t('common:department')}>
                <Select
                  className="h-[38px]"
                  value={departmentId}
                  onChange={(e) => f.set({ departmentTeamId: e.target.value, page: '' })}
                  aria-label={t('common:department')}
                  disabled={departments.isError}
                >
                  <option value="">{t('list.anyDepartment')}</option>
                  {(departments.data ?? []).map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
                </Select>
              </Field>
            </div>
          </section>

          {/* When — a date pair: side by side, each capped at 12rem so it does not read as a search box. */}
          <section aria-labelledby="assignments-group-when">
            <h3 id="assignments-group-when" className="mb-2 flex items-center gap-2 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
              <span>{t('list.groups.when')}</span>
              <span aria-hidden="true" className="h-px flex-1 bg-slate-100" />
            </h3>
            <div className="grid grid-cols-[repeat(2,minmax(0,12rem))] gap-3">
              <Field label={t('list.assignedFrom')}>
                <Input className="h-[38px]" type="date" value={from} max={to || undefined} onChange={(e) => f.set({ assignedFrom: e.target.value, page: ''})} aria-label={t('list.assignedFrom')} />
              </Field>
              <Field label={t('list.assignedTo')}>
                <Input className="h-[38px]" type="date" value={to} min={from || undefined} onChange={(e) => f.set({ assignedTo: e.target.value, page: ''})} aria-label={t('list.assignedTo')} />
              </Field>
            </div>
          </section>
        </div>

        {/* A display toggle, not a filter: its own line, never inside a control grid. */}
        <label className="mt-4 flex w-fit items-center gap-2 text-sm text-slate-700">
          <input
            type="checkbox"
            checked={showReturns}
            onChange={(e) => setShowReturns(e.target.checked)}
            className="h-4 w-4 rounded border-slate-300 accent-brand-600"
          />
          {t('list.showReturnRows')}
        </label>

        {chips.length > 0 && (
          <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-slate-100 pt-3 dark:border-slate-700" data-testid="filter-chips">
            {chips.map((chip) => (
              <span
                key={chip.key}
                className="inline-flex max-w-full items-center gap-1 rounded-full border border-slate-200 bg-slate-50 py-0.5 pe-0.5 ps-2.5 text-xs"
              >
                <span className="font-medium text-slate-500">{chip.label}</span>
                {chip.value && (
                  <>
                    <span aria-hidden="true" className="text-slate-300">:</span>
                    <bdi className="inline-block max-w-[12rem] truncate align-middle font-medium text-slate-800">{chip.value}</bdi>
                  </>
                )}
                <button
                  type="button"
                  onClick={chip.remove}
                  aria-label={t('list.chips.remove', { label: chip.label })}
                  title={t('list.chips.remove', { label: chip.label })}
                  className="ms-0.5 rounded-full p-0.5 text-slate-400 transition hover:bg-slate-200 hover:text-slate-700 dark:hover:bg-slate-600"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}
          </div>
        )}
      </div>

      {selected.length > 0 && (
        <div className="mb-4 flex flex-wrap items-center gap-3 rounded-xl border border-brand-200 bg-brand-50 px-4 py-2.5" data-testid="selection-bar">
          <span className="text-sm font-semibold text-brand-900" aria-live="polite">
            {t('bulk.selected', { count: selected.length })}
          </span>
          <Button size="sm" onClick={() => setReturnIds([...selected])}>
            <RotateCcw className="h-4 w-4" /> {t('bulk.returnAction', { count: selected.length })}
          </Button>
          <button type="button" onClick={() => setSelected([])} className="text-xs font-medium text-brand-800 underline-offset-2 hover:underline">
            {t('common:clear')}
          </button>
        </div>
      )}

      {returnIds && (
        <ReturnAssignmentsDialog
          ids={returnIds}
          onClose={() => setReturnIds(null)}
          onReturned={onReturned}
          onRefresh={refreshAfterReturn}
        />
      )}

      <div className="card overflow-hidden">
        {list.isLoading ? <Spinner label={t('common:loading')} /> : list.isError && (list.error as { status?: number }).status === 404 ? (
          <EmptyState title={t('list.unavailable')} hint={t('list.unavailableHint')} />
        ) : list.isError ? <div className="p-4"><ErrorState bare error={list.error} onRetry={() => list.refetch()} /></div> : !list.data?.items.length ? <EmptyState title={t('list.empty')} hint={t('list.emptyHint')} /> : (
          <>
            <TableWrap>
              <thead className="bg-slate-50"><tr>
                <th className="th w-10">
                  <input
                    ref={headBox}
                    type="checkbox"
                    className="h-4 w-4 rounded border-slate-300 accent-brand-600"
                    checked={allOnPageSelected}
                    onChange={togglePage}
                    disabled={selectableIds.length === 0}
                    aria-label={allOnPageSelected ? t('list.clearPageSelectionAria') : t('list.selectAllAria')}
                    title={selectableIds.length === 0 ? t('list.notSelectable') : t('list.selectAllTitle')}
                  />
                </th>
                <SortTh label={t('common:code')} sortKey="assignmentCode" title={sortTitle(t('common:code'))} {...sortProps} />
                <SortTh label={t('list.type')} sortKey="type" title={sortTitle(t('list.type'))} {...sortProps} />
                <SortTh label={t('common:employee')} sortKey="employee" title={sortTitle(t('common:employee'))} {...sortProps} />
                <th className="th">{t('list.identity')}</th><th className="th">{t('list.assetModel')}</th>
                <SortTh label={t('common:assigned')} sortKey="assignedAt" title={sortTitle(t('common:assigned'))} {...sortProps} />
                <SortTh label={t('common:status')} sortKey="status" title={sortTitle(t('common:status'))} {...sortProps} />
                <th className="th">{t('list.view')}</th>
              </tr></thead>
              <tbody className="divide-y divide-slate-100">
                {items.map((a) => (
                  <Fragment key={a.id}>
                  <tr className={`hover:bg-slate-50 ${selected.includes(a.id) ? 'bg-brand-50/60' : ''}`}>
                    <td className="td">
                      <input
                        type="checkbox"
                        className="h-4 w-4 rounded border-slate-300 accent-brand-600 disabled:cursor-not-allowed disabled:opacity-40"
                        checked={selected.includes(a.id)}
                        onChange={() => toggleRow(a.id)}
                        disabled={!isReturnable(a.status)}
                        aria-label={isReturnable(a.status)
                          ? t('list.selectRowAria', { code: a.assignmentCode })
                          : t('list.notSelectableAria', { code: a.assignmentCode, status: statusLabel(t, a.status) })}
                        title={isReturnable(a.status) ? t('list.selectRowAria', { code: a.assignmentCode }) : t('list.notSelectable')}
                      />
                    </td>
                    <td className="td font-mono text-xs font-semibold"><Link to={`/assignments/${a.id}`} className="text-brand-700 hover:underline" dir="ltr">{a.assignmentCode}</Link></td>
                    <td className="td">{typeLabel(t, a.type)}</td>
                    <td className="td">
                      <span className="block">{a.employee?.fullName ?? '—'}</span>
                      {a.employee?.department?.name && <span className="block text-xs text-slate-500">{a.employee.department.name}</span>}
                    </td>
                    <td className="td">{a.workIdentity?.name ?? '—'}</td>
                    <td className="td">
                      {a.asset ? (
                        <Link to={`/assets/${a.asset.id}`} className="text-brand-700 hover:underline">
                          {[a.asset.phone?.make, a.asset.phone?.model].filter(Boolean).join(' ') || a.asset.name || '—'}
                          <span className="font-mono text-xs text-slate-500"> · <span dir="ltr">{a.asset.code}</span></span>
                        </Link>
                      ) : '—'}
                      {(a.itemCount ?? 0) > 1 && <span className="ms-1 text-xs text-slate-500">{t('list.moreItems', { count: (a.itemCount ?? 1) - 1 })}</span>}
                    </td>
                    <td className="td">{fmtDate(a.assignedAt)}</td>
                    <td className="td"><AssignmentStatus value={a.status} /></td>
                    <td className="td"><Link to={`/assignments/${a.id}`}><Button size="sm" variant="secondary">{t('list.view')}</Button></Link></td>
                  </tr>
                  {showReturns && a.returnRecord && (
                    <tr className="bg-slate-50/60 hover:bg-slate-100/60 dark:bg-slate-500/10" data-testid="return-row">
                      {/* The checkbox cell of the pair, so the summary row keeps the same column count. */}
                      <td className="td" />
                      <td className="td ps-8 font-mono text-xs text-slate-500"><span aria-hidden="true" className="me-1 text-slate-400">↳</span><span dir="ltr">{a.assignmentCode}</span></td>
                      <td className="td"><Badge tone="violet">{t('list.returnRow')}</Badge></td>
                      <td className="td">{a.employee?.fullName ?? '—'}</td>
                      <td className="td" colSpan={2}>
                        <div className="flex flex-wrap items-center gap-1.5">
                          {a.returnRecord.hasDiscrepancies ? <Badge tone="red">{t('list.discrepancies')}</Badge> : <Badge tone="green">{t('list.noDiscrepancies')}</Badge>}
                          {a.returnRecord.unreturnedOpen > 0 && <Badge tone="amber">{t('list.unreturned', { count: a.returnRecord.unreturnedOpen })}</Badge>}
                        </div>
                      </td>
                      <td className="td">{fmtDate(a.returnRecord.returnedAt ?? a.returnedAt)}</td>
                      <td className="td"><Badge tone="slate">{t('common:returned')}</Badge></td>
                      <td className="td"><Link to={`/assignments/${a.id}/return-record`}><Button size="sm" variant="secondary">{t('list.view')}</Button></Link></td>
                    </tr>
                  )}
                  </Fragment>
                ))}
              </tbody>
            </TableWrap>
            <Pagination page={list.data.page} pageSize={list.data.pageSize} total={list.data.total} onChange={setPage} />
          </>
        )}
      </div>
    </>
  )
}
