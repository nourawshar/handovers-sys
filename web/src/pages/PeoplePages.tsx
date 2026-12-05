import { Link } from 'react-router-dom'
import { Fragment, useMemo, useState } from 'react'
import { Pencil, Plus, X } from 'lucide-react'
import { useAssignments, useDeleteDepartment, useDeleteRoom, useDepartments, useEmployees, useRooms, useSaveDepartment, useSaveRoom } from '@/api/hooks'
import type { Department, Employee, Room } from '@/api/types'
import { ApiError } from '@/api/client'
import { useAuthStore } from '@/store/auth'
import { can, isAdmin } from '@/lib/permissions'
import { fmtDate, titleCase } from '@/lib/utils'
import { Badge, Button, EmptyState, ErrorState, Field, Input, PageHeader, Pagination, SearchableSelect, Select, Spinner, StatusBadge, TableWrap } from '@/components/ui'
import { ApiErrorBanner } from '@/components/ApiErrorBanner'
import { SortTh, sortParams, useSort, type SortOrder } from '@/components/SortHeader'

export function AssignmentsPage() {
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
  return (
    <>
      <PageHeader
        title="Assignments"
        subtitle="Device handovers and their lifecycle"
        actions={can(user?.role, 'assets.new') && (
          <>
            <Link to="/phones/assign"><Button><Plus className="h-4 w-4" /> Assign phone</Button></Link>
            <Link to="/assignments/new"><Button variant="secondary"><Plus className="h-4 w-4" /> Assign other asset</Button></Link>
          </>
        )}
      />
      <div className="card mb-4 grid gap-3 p-4 sm:grid-cols-2 lg:grid-cols-4">
        <Field label="Search">
          <Input
            value={q}
            placeholder="Name, work name, SIM, IMEI, model, code…"
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') { setSearch(q.trim()); setPage(1) } }}
          />
        </Field>
        <Field label="Type">
          <Select value={type} onChange={(e) => { setType(e.target.value); setPage(1) }} aria-label="Type">
            <option value="">Any type</option>
            {['PHONE', 'LAPTOP', 'PRINTER', 'SIM', 'COMPUTERS', 'MONITORS', 'MOUSE', 'KEYBOARDS', 'HEADPHONES', 'GENERAL'].map((t) => <option key={t} value={t}>{titleCase(t)}</option>)}
          </Select>
        </Field>
        <Field label="Status">
          <Select value={status} onChange={(e) => { setStatus(e.target.value); setPage(1) }} aria-label="Status">
            <option value="">Any status</option>
            {['DRAFT', 'ACTIVE', 'RETURNED', 'CLOSED'].map((s) => <option key={s} value={s}>{titleCase(s)}</option>)}
          </Select>
        </Field>
        <Field label="Employee">
          <SearchableSelect
            ariaLabel="Employee"
            options={employeeOpts}
            value={employeeId}
            onChange={(v) => {
              setPickedEmployee(employeeOpts.find((o) => o.value === v) ?? null)
              setEmployeeId(v)
              setPage(1)
            }}
            onSearch={setEmployeeQ}
            placeholder="Type a name to search…"
            selectPlaceholder={employees.isLoading ? 'Loading employees…' : 'Any employee'}
            notFound={employees.isError ? 'Could not load employees' : 'No matching employees'}
          />
        </Field>
        <Field label="Assigned from">
          <Input type="date" value={from} max={to || undefined} onChange={(e) => { setFrom(e.target.value); setPage(1) }} aria-label="Assigned from" />
        </Field>
        <Field label="Assigned to">
          <Input type="date" value={to} min={from || undefined} onChange={(e) => { setTo(e.target.value); setPage(1) }} aria-label="Assigned to" />
        </Field>
        <label className="flex items-end gap-2 pb-2 text-sm text-slate-700">
          <input type="checkbox" checked={showReturns} onChange={(e) => setShowReturns(e.target.checked)} className="h-4 w-4 rounded border-slate-300" />
          Show return rows
        </label>
        <div className="flex items-end gap-2">
          <Button variant="secondary" className="w-full" onClick={() => { setQ(''); setSearch(''); setStatus(''); setType(''); setEmployeeId(''); setEmployeeQ(''); setPickedEmployee(null); setFrom(''); setTo(''); setShowReturns(true); setPage(1) }}>Clear</Button>
        </div>
      </div>
      <div className="card overflow-hidden">
        {list.isLoading ? <Spinner /> : list.isError && (list.error as { status?: number }).status === 404 ? (
          <EmptyState title="Assignments are coming in Phase 2" hint="The backend endpoint (GET /assignments) is not available yet." />
        ) : list.isError ? <div className="p-4"><ErrorState error={list.error} onRetry={() => list.refetch()} /></div> : !list.data?.items.length ? <EmptyState title="No assignments yet" hint="The phone assignment wizard arrives in Phase 2." /> : (
          <>
            <TableWrap>
              <thead className="bg-slate-50"><tr>
                <SortTh label="Code" sortKey="assignmentCode" {...sortProps} />
                <SortTh label="Type" sortKey="type" {...sortProps} />
                <SortTh label="Employee" sortKey="employee" {...sortProps} />
                <th className="th">Identity</th><th className="th">Asset / model</th>
                <SortTh label="Assigned" sortKey="assignedAt" {...sortProps} />
                <SortTh label="Status" sortKey="status" {...sortProps} />
                <th className="th">View</th>
              </tr></thead>
              <tbody className="divide-y divide-slate-100">
                {list.data.items.map((a) => (
                  <Fragment key={a.id}>
                  <tr className="hover:bg-slate-50">
                    <td className="td font-mono text-xs font-semibold"><Link to={`/assignments/${a.id}`} className="text-brand-700 hover:underline">{a.assignmentCode}</Link></td>
                    <td className="td">{titleCase(a.type)}</td>
                    <td className="td">{a.employee?.fullName ?? '—'}</td>
                    <td className="td">{a.workIdentity?.name ?? '—'}</td>
                    <td className="td">
                      {a.asset ? (
                        <Link to={`/assets/${a.asset.id}`} className="text-brand-700 hover:underline">
                          {[a.asset.phone?.make, a.asset.phone?.model].filter(Boolean).join(' ') || a.asset.name || '—'}
                          <span className="font-mono text-xs text-slate-500"> · {a.asset.code}</span>
                        </Link>
                      ) : '—'}
                      {(a.itemCount ?? 0) > 1 && <span className="ml-1 text-xs text-slate-500">+{(a.itemCount ?? 1) - 1} item{(a.itemCount ?? 0) - 1 === 1 ? '' : 's'}</span>}
                    </td>
                    <td className="td">{fmtDate(a.assignedAt)}</td>
                    <td className="td"><StatusBadge value={a.status} /></td>
                    <td className="td"><Link to={`/assignments/${a.id}`}><Button size="sm" variant="secondary">View</Button></Link></td>
                  </tr>
                  {showReturns && a.returnRecord && (
                    <tr className="bg-slate-50/60 hover:bg-slate-100/60" data-testid="return-row">
                      <td className="td pl-8 font-mono text-xs text-slate-500"><span aria-hidden="true" className="mr-1 text-slate-400">↳</span>{a.assignmentCode}</td>
                      <td className="td"><Badge tone="violet">Return</Badge></td>
                      <td className="td">{a.employee?.fullName ?? '—'}</td>
                      <td className="td" colSpan={2}>
                        <div className="flex flex-wrap items-center gap-1.5">
                          {a.returnRecord.hasDiscrepancies ? <Badge tone="red">Discrepancies</Badge> : <Badge tone="green">No discrepancies</Badge>}
                          {a.returnRecord.unreturnedOpen > 0 && <Badge tone="amber">{a.returnRecord.unreturnedOpen} unreturned</Badge>}
                        </div>
                      </td>
                      <td className="td">{fmtDate(a.returnRecord.returnedAt ?? a.returnedAt)}</td>
                      <td className="td"><Badge tone="slate">Returned</Badge></td>
                      <td className="td"><Link to={`/assignments/${a.id}/return-record`}><Button size="sm" variant="secondary">View</Button></Link></td>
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

const TEAM_TYPES = ['CALLCENTER', 'HOSPITAL'] as const
type TeamType = (typeof TEAM_TYPES)[number]

/** Shared manager picker options (fetched once via React Query's cache). */
function managerOpts(employees: Employee[]) {
  return employees
    .slice()
    .sort((a, b) => a.fullName.localeCompare(b.fullName))
    .map((e) => ({ value: e.id, label: e.fullName }))
}

/** Create/edit modal (New room / Edit). Writes Admin-only in the caller. */
function RoomFormModal({ room, employees, onClose, onSearchEmployee }: { room: Room | null; employees: Employee[]; onClose: () => void; onSearchEmployee?: (q: string) => void }) {
  const isEdit = !!room
  const save = useSaveRoom(room?.id)
  const [code, setCode] = useState(room?.code ?? '')
  const [teamType, setTeamType] = useState<TeamType>(room?.teamType === 'HOSPITAL' ? 'HOSPITAL' : 'CALLCENTER')
  const [managerEmployeeId, setManagerId] = useState(room?.managerEmployeeId ?? '')
  const [err, setErr] = useState<unknown>(null)
  const fieldErrors = err instanceof ApiError ? err.fieldErrors : {}

  const submit = () => {
    setErr(null)
    save.mutate(
      { code: code.trim(), teamType, managerEmployeeId: managerEmployeeId || null },
      { onError: (e) => setErr(e), onSuccess: onClose },
    )
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" role="dialog" aria-modal="true" aria-label={isEdit ? `Edit room ${room?.code}` : 'New room'}>
      <div className="w-full max-w-md rounded-xl bg-white p-6 shadow-xl">
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-lg font-semibold text-slate-900">{isEdit ? 'Edit room' : 'New room'}</h2>
          <button onClick={onClose} aria-label="Close" className="rounded p-1 text-slate-400 transition hover:bg-slate-100 hover:text-slate-700"><X className="h-5 w-5" /></button>
        </div>
        <div className="grid gap-4">
          <Field label="Code" required error={fieldErrors.code}>
            <Input value={code} onChange={(e) => setCode(e.target.value)} placeholder="e.g. TR1" autoFocus invalid={!!fieldErrors.code} />
          </Field>
          <Field label="Team type" required error={fieldErrors.teamType}>
            <Select value={teamType} onChange={(e) => setTeamType(e.target.value as TeamType)} aria-label="Team type">
              {TEAM_TYPES.map((t) => <option key={t} value={t}>{titleCase(t)}</option>)}
            </Select>
          </Field>
          <Field label="Manager" error={fieldErrors.managerEmployeeId}>
            <SearchableSelect ariaLabel="Manager" options={managerOpts(employees)} value={managerEmployeeId} onChange={setManagerId} onSearch={onSearchEmployee} placeholder="Type a name to search…" selectPlaceholder="— No manager —" />
          </Field>
          <ApiErrorBanner error={err} onDismiss={() => setErr(null)} title={isEdit ? 'The room could not be saved' : 'The room could not be created'} />
        </div>
        <div className="mt-6 flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button onClick={submit} loading={save.isPending} disabled={!code.trim()}>{isEdit ? 'Save changes' : 'Create room'}</Button>
        </div>
      </div>
    </div>
  )
}

/** Quick inline manager setter on each card → PATCH managerEmployeeId. Admin-only in the caller. */
function SetManagerSelect({ room, employees, onSearchEmployee }: { room: Room; employees: Employee[]; onSearchEmployee?: (q: string) => void }) {
  const save = useSaveRoom(room.id)
  const [err, setErr] = useState<unknown>(null)
  return (
    <div>
      <SearchableSelect
        ariaLabel={`Set manager for ${room.code}`}
        options={managerOpts(employees)}
        value={room.managerEmployeeId ?? ''}
        onChange={(v) => {
          setErr(null)
          save.mutate(
            { managerEmployeeId: v || null },
            { onError: (er) => setErr(er) },
          )
        }}
        disabled={save.isPending}
        onSearch={onSearchEmployee}
        placeholder="Type a name to search…"
        selectPlaceholder="— No manager —"
        className="text-xs"
      />
      {err instanceof Error && <p className="mt-1 text-xs text-red-600" role="alert">{err.message}</p>}
    </div>
  )
}

/** Delete with confirmation; surfaces a 409 (room still referenced) clearly. Admin-only caller. */
function DeleteRoomButton({ room }: { room: Room }) {
  const del = useDeleteRoom(room.id)
  const [err, setErr] = useState<unknown>(null)
  const confirm = () => {
    if (!window.confirm(`Delete room "${room.code}"?\n\nThis cannot be undone.`)) return
    setErr(null)
    del.mutate(undefined, {
      onError: (e) => setErr(e),
    })
  }
  return (
    <div>
      <Button size="sm" variant="danger" onClick={confirm} loading={del.isPending}>Delete</Button>
      {!!err && (
        <ApiErrorBanner
          className="mt-2 px-2 py-1.5 text-xs"
          error={err instanceof ApiError && err.status === 409
            ? new ApiError(409, `Cannot delete "${room.code}" — it is still referenced by employees, work identities, users or assets.`, err.details, err.code)
            : err}
        />
      )}
    </div>
  )
}

export function RoomsPage() {
  const user = useAuthStore((s) => s.user)
  const rooms = useRooms()
  const [empQ, setEmpQ] = useState('')
  const employees = useEmployees({ q: empQ || undefined, pageSize: 100 })
  // Reads stay MGR via the route (RequireRole access="rooms"); writes are Admin-only (people:write).
  const admin = isAdmin(user)
  const [form, setForm] = useState<Room | 'new' | null>(null)

  return (
    <>
      <PageHeader
        title="Rooms"
        subtitle="Call-center and hospital rooms and their managers"
        actions={admin && <Button onClick={() => setForm('new')}><Plus className="h-4 w-4" /> New room</Button>}
      />
      {admin && (
        <p className="mb-4 rounded-lg border border-slate-200 bg-slate-50 px-4 py-2 text-xs text-slate-600">
          Creating, editing, setting a manager and deleting rooms are Admin-only actions. Managers and team leaders can view rooms read-only.
        </p>
      )}
      {rooms.isLoading ? <Spinner /> : rooms.isError ? <ErrorState error={rooms.error} onRetry={() => rooms.refetch()} /> : !rooms.data?.length ? <div className="card"><EmptyState title="No rooms" hint="Admins can create a room with the New room button." /></div> : (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {rooms.data.map((r) => (
            <div key={r.id} className="card flex flex-col gap-3 p-5">
              <div className="flex items-start justify-between gap-2">
                <p className="text-xl font-semibold text-slate-900">{r.code}</p>
                <Badge tone={r.teamType === 'HOSPITAL' ? 'blue' : 'violet'}>{titleCase(r.teamType ?? 'CALLCENTER')}</Badge>
              </div>
              <div className="text-sm">
                <p className="text-slate-500"><span className="font-medium text-slate-700">Manager:</span> {r.manager?.fullName ?? '—'}</p>
                {r.employeeCount !== undefined && <p className="mt-0.5 text-slate-500">{r.employeeCount} employees · {r.workIdentityCount ?? 0} identities</p>}
              </div>
              {admin && (
                <div className="mt-auto space-y-3 border-t border-slate-100 pt-3">
                  <div>
                    <p className="mb-1 text-xs font-medium text-slate-600">Set manager</p>
                    <SetManagerSelect room={r} employees={employees.data?.items ?? []} onSearchEmployee={setEmpQ} />
                  </div>
                  <div className="flex gap-2">
                    <Button size="sm" variant="secondary" onClick={() => setForm(r)}><Pencil className="h-3.5 w-3.5" /> Edit</Button>
                    <DeleteRoomButton room={r} />
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
      {form && <RoomFormModal room={form === 'new' ? null : form} employees={employees.data?.items ?? []} onSearchEmployee={setEmpQ} onClose={() => setForm(null)} />}
    </>
  )
}

/* ------------------------------------------------------------------ */
/* Departments (BE-9) — grouped by type, Admin-only writes            */
/* ------------------------------------------------------------------ */

const DEPT_TYPES = ['CALLCENTER', 'HOSPITAL'] as const
type DeptType = (typeof DEPT_TYPES)[number]

/** Create/edit modal (New department / Edit). Writes Admin-only in the caller. */
function DepartmentFormModal({ dept, departments, onClose }: { dept: Department | null; departments: Department[]; onClose: () => void }) {
  const isEdit = !!dept
  const save = useSaveDepartment(dept?.id)
  const [name, setName] = useState(dept?.name ?? '')
  const [type, setType] = useState<DeptType>(dept?.type === 'HOSPITAL' ? 'HOSPITAL' : 'CALLCENTER')
  const [parentId, setParentId] = useState(dept?.parentId ?? '')
  const [sortOrder, setSortOrder] = useState(dept?.sortOrder != null ? String(dept.sortOrder) : '')
  const [err, setErr] = useState<unknown>(null)
  const fieldErrors = err instanceof ApiError ? err.fieldErrors : {}

  // Parent options exclude the department itself (self-parent is rejected server-side anyway).
  const parentOptions = departments.filter((d) => d.id !== dept?.id)

  const submit = () => {
    setErr(null)
    save.mutate(
      {
        name: name.trim(),
        type,
        parentId: parentId || null,
        sortOrder: sortOrder === '' ? undefined : Number(sortOrder),
      },
      { onError: (e) => setErr(e), onSuccess: onClose },
    )
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" role="dialog" aria-modal="true" aria-label={isEdit ? `Edit department ${dept?.name}` : 'New department'}>
      <div className="w-full max-w-md rounded-xl bg-white p-6 shadow-xl">
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-lg font-semibold text-slate-900">{isEdit ? 'Edit department' : 'New department'}</h2>
          <button onClick={onClose} aria-label="Close" className="rounded p-1 text-slate-400 transition hover:bg-slate-100 hover:text-slate-700"><X className="h-5 w-5" /></button>
        </div>
        <div className="grid gap-4">
          <Field label="Name" required error={fieldErrors.name}>
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Reception" autoFocus invalid={!!fieldErrors.name} />
          </Field>
          <Field label="Type" required error={fieldErrors.type}>
            <Select value={type} onChange={(e) => setType(e.target.value as DeptType)} aria-label="Type">
              {DEPT_TYPES.map((t) => <option key={t} value={t}>{titleCase(t)}</option>)}
            </Select>
          </Field>
          <Field label="Parent department" error={fieldErrors.parentId}>
            <SearchableSelect ariaLabel="Parent department" options={parentOptions.map((d) => ({ value: d.id, label: d.name }))} value={parentId} onChange={setParentId} placeholder="Type to filter departments…" selectPlaceholder="— No parent —" />
          </Field>
          <Field label="Sort order" error={fieldErrors.sortOrder}>
            <Input type="number" min={0} value={sortOrder} onChange={(e) => setSortOrder(e.target.value)} placeholder="0" invalid={!!fieldErrors.sortOrder} />
          </Field>
          <ApiErrorBanner error={err} onDismiss={() => setErr(null)} title={isEdit ? 'The department could not be saved' : 'The department could not be created'} />
        </div>
        <div className="mt-6 flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button onClick={submit} loading={save.isPending} disabled={!name.trim()}>{isEdit ? 'Save changes' : 'Create department'}</Button>
        </div>
      </div>
    </div>
  )
}

/** Delete with confirmation; surfaces a 409 (department still referenced) clearly. Admin-only caller. */
function DeleteDepartmentButton({ dept }: { dept: Department }) {
  const del = useDeleteDepartment(dept.id)
  const [err, setErr] = useState<unknown>(null)
  const confirm = () => {
    if (!window.confirm(`Delete department "${dept.name}"?\n\nThis cannot be undone.`)) return
    setErr(null)
    del.mutate(undefined, {
      onError: (e) => setErr(e),
    })
  }
  return (
    <div>
      <Button size="sm" variant="danger" onClick={confirm} loading={del.isPending}>Delete</Button>
      {!!err && (
        <ApiErrorBanner
          className="mt-2 px-2 py-1.5 text-xs"
          error={err instanceof ApiError && err.status === 409
            ? new ApiError(409, `Cannot delete "${dept.name}" — it is still referenced by an employee, work identity, or child department.`, err.details, err.code)
            : err}
        />
      )}
    </div>
  )
}

export function DepartmentsPage() {
  const user = useAuthStore((s) => s.user)
  const departments = useDepartments()
  // Reads stay open to ALL via the route (RequireRole access="departments"); writes are Admin-only (people:write).
  const admin = isAdmin(user)
  const [form, setForm] = useState<Department | 'new' | null>(null)

  const depts = departments.data ?? []
  const byType = (t: string) => depts.filter((d) => (d.type ?? 'CALLCENTER') === t)

  return (
    <>
      <PageHeader
        title="Departments"
        subtitle="Call-center and hospital departments"
        actions={admin && <Button onClick={() => setForm('new')}><Plus className="h-4 w-4" /> New department</Button>}
      />
      {admin && (
        <p className="mb-4 rounded-lg border border-slate-200 bg-slate-50 px-4 py-2 text-xs text-slate-600">
          Creating, editing and deleting departments are Admin-only actions. Managers and team leaders can view departments read-only.
        </p>
      )}
      {departments.isLoading ? <Spinner /> : departments.isError ? <ErrorState error={departments.error} onRetry={() => departments.refetch()} /> : !depts.length ? <div className="card"><EmptyState title="No departments" hint="Admins can create a department with the New department button." /></div> : (
        <div className="space-y-6">
          {DEPT_TYPES.map((t) => {
            const list = byType(t)
            if (!list.length) return null
            return (
              <section key={t}>
                <h2 className="mb-2 text-sm font-semibold uppercase tracking-wide text-slate-500">{titleCase(t)}</h2>
                <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                  {list.map((d) => (
                    <div key={d.id} className="card flex flex-col gap-3 p-5">
                      <div className="flex items-start justify-between gap-2">
                        <p className="text-lg font-semibold text-slate-900">{d.name}</p>
                        <Badge tone={d.type === 'HOSPITAL' ? 'blue' : 'violet'}>{titleCase(d.type ?? 'CALLCENTER')}</Badge>
                      </div>
                      <div className="text-sm">
                        {d.parent && <p className="text-slate-500"><span className="font-medium text-slate-700">Parent:</span> {d.parent.name}</p>}
                        <p className="text-slate-500"><span className="font-medium text-slate-700">Sort order:</span> {d.sortOrder ?? 0}</p>
                        <p className="mt-0.5 text-slate-500">{d.employeeCount ?? 0} employees · {d.workIdentityCount ?? 0} identities{d.childCount ? ` · ${d.childCount} sub-departments` : ''}</p>
                      </div>
                      {admin && (
                        <div className="mt-auto flex gap-2 border-t border-slate-100 pt-3">
                          <Button size="sm" variant="secondary" onClick={() => setForm(d)}><Pencil className="h-3.5 w-3.5" /> Edit</Button>
                          <DeleteDepartmentButton dept={d} />
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </section>
            )
          })}
        </div>
      )}
      {form && <DepartmentFormModal dept={form === 'new' ? null : form} departments={depts} onClose={() => setForm(null)} />}
    </>
  )
}
