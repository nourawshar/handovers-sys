import { Link, useSearchParams } from 'react-router-dom'
import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AlertTriangle, CheckCircle2, Plus, RotateCcw, X } from 'lucide-react'
import { useAssignments, useBulkReturnAssignments, useDepartments, useEmployee, useEmployees, useRooms } from '@/api/hooks'
import type { BulkReturnResult } from '@/api/types'
import { CONDITIONS } from '@/api/types'
import { errorText } from '@/api/client'
import { useAuthStore } from '@/store/auth'
import { can } from '@/lib/permissions'
import { fmtDate } from '@/lib/utils'
import { Badge, Button, EmptyState, ErrorState, Field, Input, PageHeader, Pagination, SearchableSelect, Select, Spinner, TableWrap } from '@/components/ui'
import { AssignmentStatus, conditionLabel, statusLabel, typeLabel } from '@/components/AssignmentLabels'
import { SortTh, sortParams, useSort, type SortOrder } from '@/components/SortHeader'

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
/** The query keys read (and, on “Clear filters”, dropped) here. */
const URL_FILTER_PARAMS = ['status', 'type', 'employeeId', 'roomId', 'departmentTeamId', 'q'] as const

const oneOf = (allowed: readonly string[], v: string | null) => (v && allowed.includes(v) ? v : '')
const asUuid = (v: string | null) => {
  const s = v?.trim() ?? ''
  return UUID_RE.test(s) ? s.toLowerCase() : ''
}

/** What the URL asks this page to filter on — every blank entry means “no such filter”. */
function filtersFromQuery(sp: URLSearchParams) {
  return {
    status: oneOf(LIST_STATUSES, sp.get('status')),
    type: oneOf(LIST_TYPES, sp.get('type')),
    employeeId: asUuid(sp.get('employeeId')),
    roomId: asUuid(sp.get('roomId')),
    /** The purge hint names it `departmentTeamId` (the API's own name); the page's field is `departmentId`. */
    departmentId: asUuid(sp.get('departmentTeamId')),
    q: (sp.get('q') ?? '').trim().slice(0, 100), // the route caps `q` at 100 characters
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
    <div
      className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-slate-900/50 p-4 sm:p-8"
      role="dialog"
      aria-modal="true"
      aria-labelledby="return-assignments-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && !bulk.isPending) onClose()
      }}
    >
      <div className="card w-full max-w-xl">
        <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-5 py-4">
          <div>
            <h2 id="return-assignments-title" className="text-base font-semibold text-slate-900">
              {t('bulk.dialogTitle', { count: ids.length })}
            </h2>
            <p className="mt-0.5 text-xs text-slate-500">{t('bulk.dialogSubtitle')}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={bulk.isPending}
            aria-label={t('common:close')}
            className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 disabled:opacity-50"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {result ? (
          <div className="space-y-4 px-5 py-4">
            <div className="flex items-start gap-3 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2.5">
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
              <div className="min-w-0 text-sm text-emerald-900">
                <p className="font-medium">{t('bulk.done', { count: result.returned.length })}</p>
                <p className="mt-0.5 text-xs">{t('bulk.doneHint')}</p>
                {result.returned.length > 0 && (
                  <ul className="mt-2 flex flex-wrap gap-1.5" data-testid="returned-codes">
                    {result.returned.map((code) => (
                      <li key={code} className="rounded bg-white px-1.5 py-0.5 font-mono text-[11px] font-semibold text-emerald-800" dir="ltr">
                        {code}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>

            {result.skipped.length > 0 && (
              <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5" data-testid="skipped-rows">
                <p className="flex items-center gap-2 text-sm font-medium text-amber-900">
                  <AlertTriangle className="h-4 w-4 shrink-0" /> {t('bulk.skippedTitle', { count: result.skipped.length })}
                </p>
                <p className="mt-1 text-xs text-amber-800">{t('bulk.skippedHint')}</p>
                <ul className="mt-2 space-y-2">
                  {result.skipped.map((row) => (
                    <li key={row.id} className="text-xs text-amber-900">
                      <span className="font-mono font-semibold" dir="ltr">{row.code ?? row.id}</span>
                      <span className="mt-0.5 block text-amber-800">{reasonText(row.reason)}</span>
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
              <p className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800">{error}</p>
            )}

            <div className="flex justify-end gap-2 pt-1">
              <Button variant="secondary" onClick={onClose} disabled={bulk.isPending}>{t('common:cancel')}</Button>
              <Button onClick={submit} loading={bulk.isPending}>
                <RotateCcw className="h-4 w-4" /> {t('bulk.confirm', { count: ids.length })}
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

export function AssignmentsPage() {
  const { t } = useTranslation(['assignments', 'common'])
  const [sp, setSp] = useSearchParams()
  /**
   * Read once, as the state's initial value: a deep link from the cleanup screen (`?status=ACTIVE&departmentTeamId=…`)
   * opens the list already filtered, and later typing is owner of the state from then on.
   */
  const [initial] = useState(() => filtersFromQuery(sp))
  const [status, setStatus] = useState(initial.status)
  const [type, setType] = useState(initial.type)
  const [employeeId, setEmployeeId] = useState(initial.employeeId)
  const [employeeQ, setEmployeeQ] = useState('')
  const [pickedEmployee, setPickedEmployee] = useState<{ value: string; label: string } | null>(null)
  const [roomId, setRoomId] = useState(initial.roomId)
  const [departmentId, setDepartmentId] = useState(initial.departmentId)
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [showReturns, setShowReturns] = useState(true)
  const [q, setQ] = useState(initial.q)
  const [search, setSearch] = useState(initial.q)
  const [page, setPage] = useState(1)
  const { sort, order, toggle } = useSort('assignedAt', 'desc')
  const user = useAuthStore((s) => s.user)
  // `/employees` caps pageSize at 100 — asking for 200 was a 400, which left the Employee filter with
  // zero options. Typing searches the server via `q`, so 100 rows per request is plenty.
  const employees = useEmployees({ q: employeeQ || undefined, pageSize: 100, sort: 'fullName', order: 'asc' })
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
  const list = useAssignments({
    status: status || undefined,
    type: type || undefined,
    q: search || undefined,
    employeeId: employeeId || undefined,
    roomId: roomId || undefined,
    departmentTeamId: departmentId || undefined,
    assignedFrom: from || undefined,
    assignedTo: to || undefined,
    ...sortParams(sort, order),
    page,
    pageSize: 25,
  })
  const sortProps = { sort, order, onSort: (k: string, n?: SortOrder) => { toggle(k, n); setPage(1) } }
  /** `SortTh` builds its tooltip in English by default — hand it ours. */
  const sortTitle = (label: string) => t('list.sortBy', { label })

  /* ---------- Phase 16: how many filters are narrowing the list ---------- */
  // `showReturns` is a display toggle, not a server filter, so it is not counted here.
  const activeFilters = [search, type, status, employeeId, roomId, departmentId, from, to].filter(Boolean).length

  const clearFilters = () => {
    setQ(''); setSearch(''); setStatus(''); setType(''); setEmployeeId(''); setEmployeeQ(''); setPickedEmployee(null)
    setRoomId(''); setDepartmentId(''); setFrom(''); setTo(''); setShowReturns(true); setPage(1)
    // Drop the deep link's params too, or a refresh brings the filters the operator just cleared back.
    if (URL_FILTER_PARAMS.some((k) => sp.has(k))) {
      setSp((prev) => {
        const next = new URLSearchParams(prev)
        for (const k of URL_FILTER_PARAMS) next.delete(k)
        return next
      }, { replace: true })
    }
  }

  /**
   * A deep link can also arrive while this page is already open (the same link from another screen, or from the
   * command palette). The URL is the only source here — nothing is written back on a filter change — so a query
   * that actually changed is adopted once, and `replace` in `clearFilters` keeps history free of filter states.
   */
  const lastQuery = useRef(sp.toString())
  useEffect(() => {
    const now = sp.toString()
    if (now === lastQuery.current) return
    lastQuery.current = now
    const f = filtersFromQuery(new URLSearchParams(now))
    setStatus(f.status); setType(f.type); setEmployeeId(f.employeeId); setPickedEmployee(null)
    setEmployeeQ(''); setRoomId(f.roomId); setDepartmentId(f.departmentId)
    setQ(f.q); setSearch(f.q); setPage(1)
  }, [sp])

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
  }, [search, type, status, employeeId, roomId, departmentId, from, to, showReturns, sort, order, page])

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
      <div className="card mb-4 grid gap-3 p-4 sm:grid-cols-2 lg:grid-cols-4">
        <Field label={t('common:search')}>
          <Input
            value={q}
            placeholder={t('list.searchPlaceholder')}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') { setSearch(q.trim()); setPage(1) } }}
          />
        </Field>
        <Field label={t('list.type')}>
          <Select value={type} onChange={(e) => { setType(e.target.value); setPage(1) }} aria-label={t('list.type')}>
            <option value="">{t('list.anyType')}</option>
            {LIST_TYPES.map((value) => <option key={value} value={value}>{typeLabel(t, value)}</option>)}
          </Select>
        </Field>
        <Field label={t('common:status')}>
          <Select value={status} onChange={(e) => { setStatus(e.target.value); setPage(1) }} aria-label={t('common:status')}>
            <option value="">{t('list.anyStatus')}</option>
            {LIST_STATUSES.map((value) => <option key={value} value={value}>{statusLabel(t, value)}</option>)}
          </Select>
        </Field>
        <Field label={t('common:employee')}>
          <SearchableSelect
            ariaLabel={t('common:employee')}
            options={employeeOpts}
            value={employeeId}
            onChange={(v) => {
              setPickedEmployee(employeeOpts.find((o) => o.value === v) ?? null)
              setEmployeeId(v)
              setPage(1)
            }}
            onSearch={setEmployeeQ}
            placeholder={t('list.employeeSearch')}
            selectPlaceholder={employees.isLoading ? t('list.loadingEmployees') : t('list.anyEmployee')}
            notFound={employees.isError ? t('list.employeesError') : t('list.noEmployees')}
          />
        </Field>
        <Field label={t('common:room')}>
          <Select
            value={roomId}
            onChange={(e) => { setRoomId(e.target.value); setPage(1) }}
            aria-label={t('common:room')}
            disabled={rooms.isError}
          >
            <option value="">{t('list.anyRoom')}</option>
            {(rooms.data ?? []).map((r) => <option key={r.id} value={r.id}>{r.code}</option>)}
          </Select>
        </Field>
        <Field label={t('common:department')}>
          <Select
            value={departmentId}
            onChange={(e) => { setDepartmentId(e.target.value); setPage(1) }}
            aria-label={t('common:department')}
            disabled={departments.isError}
          >
            <option value="">{t('list.anyDepartment')}</option>
            {(departments.data ?? []).map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
          </Select>
        </Field>
        <Field label={t('list.assignedFrom')}>
          <Input type="date" value={from} max={to || undefined} onChange={(e) => { setFrom(e.target.value); setPage(1) }} aria-label={t('list.assignedFrom')} />
        </Field>
        <Field label={t('list.assignedTo')}>
          <Input type="date" value={to} min={from || undefined} onChange={(e) => { setTo(e.target.value); setPage(1) }} aria-label={t('list.assignedTo')} />
        </Field>
        <label className="flex items-end gap-2 pb-2 text-sm text-slate-700">
          <input type="checkbox" checked={showReturns} onChange={(e) => setShowReturns(e.target.checked)} className="h-4 w-4 rounded border-slate-300" />
          {t('list.showReturnRows')}
        </label>
        <div className="flex flex-col justify-end gap-1">
          <Button variant="secondary" className="w-full" onClick={clearFilters}>{t('list.clearFilters')}</Button>
          <p className="text-center text-xs text-slate-500" data-testid="active-filters" aria-live="polite">
            {activeFilters === 0 ? t('list.noActiveFilters') : t('list.activeFilters', { count: activeFilters })}
          </p>
        </div>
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
        ) : list.isError ? <div className="p-4"><ErrorState error={list.error} onRetry={() => list.refetch()} /></div> : !list.data?.items.length ? <EmptyState title={t('list.empty')} hint={t('list.emptyHint')} /> : (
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
                    <tr className="bg-slate-50/60 hover:bg-slate-100/60" data-testid="return-row">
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
