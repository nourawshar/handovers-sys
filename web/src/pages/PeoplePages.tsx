import { Link } from 'react-router-dom'
import { Fragment, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Plus } from 'lucide-react'
import { useAssignments, useEmployees } from '@/api/hooks'
import { useAuthStore } from '@/store/auth'
import { can } from '@/lib/permissions'
import { fmtDate } from '@/lib/utils'
import { Badge, Button, EmptyState, ErrorState, Field, Input, PageHeader, Pagination, SearchableSelect, Select, Spinner, TableWrap } from '@/components/ui'
import { AssignmentStatus, statusLabel, typeLabel } from '@/components/AssignmentLabels'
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

export function AssignmentsPage() {
  const { t } = useTranslation(['assignments', 'common'])
  const [status, setStatus] = useState('')
  const [type, setType] = useState('')
  const [employeeId, setEmployeeId] = useState('')
  const [employeeQ, setEmployeeQ] = useState('')
  const [pickedEmployee, setPickedEmployee] = useState<{ value: string; label: string } | null>(null)
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [showReturns, setShowReturns] = useState(true)
  const [q, setQ] = useState('')
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(1)
  const { sort, order, toggle } = useSort('assignedAt', 'desc')
  const user = useAuthStore((s) => s.user)
  // `/employees` caps pageSize at 100 — asking for 200 was a 400, which left the Employee filter with
  // zero options. Typing searches the server via `q`, so 100 rows per request is plenty.
  const employees = useEmployees({ q: employeeQ || undefined, pageSize: 100, sort: 'fullName', order: 'asc' })
  const employeeOpts = useMemo(() => {
    const opts = (employees.data?.items ?? []).map((e) => ({ value: e.id, label: e.fullName }))
    // Keep the current selection visible even when a later server search does not return it.
    if (pickedEmployee && !opts.some((o) => o.value === pickedEmployee.value)) opts.unshift(pickedEmployee)
    return opts
  }, [employees.data, pickedEmployee])
  const list = useAssignments({
    status: status || undefined,
    type: type || undefined,
    q: search || undefined,
    employeeId: employeeId || undefined,
    assignedFrom: from || undefined,
    assignedTo: to || undefined,
    ...sortParams(sort, order),
    page,
    pageSize: 25,
  })
  const sortProps = { sort, order, onSort: (k: string, n?: SortOrder) => { toggle(k, n); setPage(1) } }
  /** `SortTh` builds its tooltip in English by default — hand it ours. */
  const sortTitle = (label: string) => t('list.sortBy', { label })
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
        <div className="flex items-end gap-2">
          <Button variant="secondary" className="w-full" onClick={() => { setQ(''); setSearch(''); setStatus(''); setType(''); setEmployeeId(''); setEmployeeQ(''); setPickedEmployee(null); setFrom(''); setTo(''); setShowReturns(true); setPage(1) }}>{t('common:clear')}</Button>
        </div>
      </div>
      <div className="card overflow-hidden">
        {list.isLoading ? <Spinner label={t('common:loading')} /> : list.isError && (list.error as { status?: number }).status === 404 ? (
          <EmptyState title={t('list.unavailable')} hint={t('list.unavailableHint')} />
        ) : list.isError ? <div className="p-4"><ErrorState error={list.error} onRetry={() => list.refetch()} /></div> : !list.data?.items.length ? <EmptyState title={t('list.empty')} hint={t('list.emptyHint')} /> : (
          <>
            <TableWrap>
              <thead className="bg-slate-50"><tr>
                <SortTh label={t('common:code')} sortKey="assignmentCode" title={sortTitle(t('common:code'))} {...sortProps} />
                <SortTh label={t('list.type')} sortKey="type" title={sortTitle(t('list.type'))} {...sortProps} />
                <SortTh label={t('common:employee')} sortKey="employee" title={sortTitle(t('common:employee'))} {...sortProps} />
                <th className="th">{t('list.identity')}</th><th className="th">{t('list.assetModel')}</th>
                <SortTh label={t('common:assigned')} sortKey="assignedAt" title={sortTitle(t('common:assigned'))} {...sortProps} />
                <SortTh label={t('common:status')} sortKey="status" title={sortTitle(t('common:status'))} {...sortProps} />
                <th className="th">{t('list.view')}</th>
              </tr></thead>
              <tbody className="divide-y divide-slate-100">
                {list.data.items.map((a) => (
                  <Fragment key={a.id}>
                  <tr className="hover:bg-slate-50">
                    <td className="td font-mono text-xs font-semibold"><Link to={`/assignments/${a.id}`} className="text-brand-700 hover:underline" dir="ltr">{a.assignmentCode}</Link></td>
                    <td className="td">{typeLabel(t, a.type)}</td>
                    <td className="td">{a.employee?.fullName ?? '—'}</td>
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
