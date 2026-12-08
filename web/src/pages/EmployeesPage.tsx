import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Pencil, Plus, Search, Trash2 } from 'lucide-react'
import { useAssets, useDeleteEmployee, useDepartments, useEmployees, useRooms, useSaveEmployee } from '@/api/hooks'
import type { DeleteEmployeeResult, EmployeeSavePayload } from '@/api/hooks'
import type { Employee } from '@/api/types'
import { Link, useSearchParams } from 'react-router-dom'
import { SortTh, sortParams, useSort } from '@/components/SortHeader'
import { fmtDate } from '@/lib/utils'
import { useAuthStore } from '@/store/auth'
import { isAdmin } from '@/lib/permissions'
import { useDebounce } from '@/lib/useDebounce'
import { ApiError } from '@/api/client'
import { ApiErrorBanner } from '@/components/ApiErrorBanner'
import { Badge, Button, EmptyState, ErrorState, Field, Input, PageHeader, Pagination, SearchableSelect, Select, Spinner, TableWrap, Textarea } from '@/components/ui'
import AssetDrawer from '@/pages/assets/AssetDrawer'

/** Tone per employee status — the label itself comes from `people:status.*`, never from the server value. */
const STATUS_TONE: Record<string, 'green' | 'amber' | 'slate'> = { ACTIVE: 'green', ON_LEAVE: 'amber', LEFT: 'slate' }

/** Devices currently held by an employee, from GET /assets?holderId=… (loaded on demand). */
function Devices({ employeeId, onOpen }: { employeeId: string; onOpen: (id: string) => void }) {
  const { t } = useTranslation(['people', 'common'])
  const { data, isLoading, isError } = useAssets({ holderId: employeeId, pageSize: 20 })
  if (isLoading) return <span className="text-xs text-slate-400">{t('common:loading')}</span>
  if (isError) return <span className="text-xs text-red-600">{t('employees.devicesError')}</span>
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

/** Per-row delete button. The 409 (blocked) case is reported distinctly from a normal soft delete. */
function DeleteEmployeeButton({ employee, onMessage }: { employee: Employee; onMessage: (m: { kind: 'info' | 'warn'; text: string }) => void }) {
  const { t } = useTranslation('people')
  const del = useDeleteEmployee(employee.id)
  const handle = async () => {
    if (!window.confirm(t('employees.delete.confirm', { name: employee.fullName }))) return
    try {
      const res: DeleteEmployeeResult = await del.mutateAsync()
      onMessage(res.softDeleted
        ? { kind: 'info', text: t('employees.delete.softDeleted', { name: employee.fullName }) }
        : { kind: 'info', text: t('employees.delete.deleted', { name: employee.fullName }) })
    } catch (err) {
      const status = (err as { status?: number }).status
      onMessage(status === 409
        ? { kind: 'warn', text: t('employees.delete.blocked', { name: employee.fullName }) }
        : { kind: 'warn', text: t('employees.delete.failed', { error: (err as Error).message }) })
    }
  }
  return (
    <Button size="sm" variant="ghost" className="text-red-600 hover:bg-red-50" onClick={handle} loading={del.isPending} aria-label={t('employees.deleteAria', { name: employee.fullName })}>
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

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setError(null)
    setFieldErrors({})
    const name = fullName.trim()
    if (!name) { setFieldErrors({ fullName: t('employees.form.fullNameRequired') }); return }
    if (!departmentTeamId) { setFieldErrors({ departmentTeamId: t('employees.form.teamRequired') }); return }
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
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-slate-900/50 p-4 sm:p-8" role="dialog" aria-modal aria-label={isEdit ? t('employees.form.titleEdit', { name: employee?.fullName }) : t('employees.form.titleNew')}>
      <form onSubmit={submit} className="card mt-4 w-full max-w-lg gap-4">
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
          <h2 className="text-lg font-semibold text-slate-900">{isEdit ? t('employees.form.titleEdit', { name: employee?.fullName }) : t('employees.form.titleNew')}</h2>
          <Button type="button" variant="ghost" size="sm" onClick={onClose} aria-label={t('common:close')}>✕</Button>
        </div>
        <div className="grid gap-4 px-5 py-4">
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
            <Field label={t('employees.form.status')} hint={t('employees.form.statusHint')} error={fieldErrors.status}>
              <Select value={status} onChange={(e) => setStatus(e.target.value)} aria-label={t('employees.form.status')}>
                <option value="ACTIVE">{t('status.ACTIVE')}</option>
                <option value="ON_LEAVE">{t('status.ON_LEAVE')}</option>
                <option value="LEFT">{t('status.LEFT')}</option>
              </Select>
            </Field>
          )}
        </div>
        <div className="flex items-center justify-end gap-2 border-t border-slate-200 px-5 py-4">
          {error instanceof Error && (
            <ApiErrorBanner
              className="me-auto px-3 py-2 text-xs"
              error={error}
              onDismiss={() => { setError(null); setFieldErrors({}) }}
            />
          )}
          <Button type="button" variant="secondary" onClick={onClose}>{t('common:cancel')}</Button>
          <Button type="submit" variant="primary" loading={save.isPending}>{isEdit ? t('employees.form.save') : t('employees.form.create')}</Button>
        </div>
      </form>
    </div>
  )
}

export default function EmployeesPage() {
  const { t } = useTranslation(['people', 'common'])
  const user = useAuthStore((s) => s.user)
  const admin = isAdmin(user)
  const rooms = useRooms()
  const depts = useDepartments()
  const [q, setQ] = useState('')
  const [roomId, setRoomIdRaw] = useState('')
  const [departmentTeamId, setDeptRaw] = useState('')
  const [sp, setSp] = useSearchParams()
  const page = Number(sp.get('page') ?? 1) || 1
  const setPage = (p: number) => setSp((prev) => { const n = new URLSearchParams(prev); if (p > 1) n.set('page', String(p)); else n.delete('page'); return n }, { replace: true })
  const { sort, order, toggle } = useSort('fullName', 'asc')
  const [open, setOpen] = useState<Set<string>>(new Set())
  const [openAsset, setOpenAsset] = useState<string | null>(null)
  const [form, setForm] = useState<{ open: boolean; editing: Employee | null }>({ open: false, editing: null })
  const [deleteResult, setDeleteResult] = useState<{ kind: 'info' | 'warn'; text: string } | null>(null)
  const dq = useDebounce(q)
  // Page returns to 1 whenever a filter changes (sort changes are handled by useSort).
  const resetPage = () => setPage(1)
  const setRoomId = (v: string) => { setRoomIdRaw(v); resetPage() }
  const setDept = (v: string) => { setDeptRaw(v); resetPage() }
  const firstQ = useRef(true)
  useEffect(() => { if (firstQ.current) { firstQ.current = false; return } resetPage() }, [dq]) // eslint-disable-line react-hooks/exhaustive-deps

  // Team leaders are scoped server-side (their room only); we hide the room filter for them.
  const leader = user?.role === 'TEAM_LEADER'
  const list = useEmployees({ q: dq || undefined, roomId: (!leader && roomId) || undefined, departmentTeamId: departmentTeamId || undefined, page, pageSize: 25, ...sortParams(sort, order) })
  const sortTitle = (label: string) => t('sortBy', { label })

  return (
    <>
      <PageHeader
        title={t('employees.title')}
        subtitle={leader && user?.room ? t('employees.subtitleRoom', { code: user.room.code }) : t('employees.subtitle')}
        actions={admin ? <Button variant="primary" onClick={() => setForm({ open: true, editing: null })}><Plus className="h-4 w-4" />{t('employees.new')}</Button> : undefined}
      />
      {deleteResult && (
        <div className={`mb-4 flex items-center gap-2 rounded-lg border px-4 py-3 text-xs ${deleteResult.kind === 'warn' ? 'border-red-200 bg-red-50 text-red-900' : 'border-emerald-200 bg-emerald-50 text-emerald-900'}`}>
          {deleteResult.text}
          <button className="ms-auto text-slate-400 hover:text-slate-600" onClick={() => setDeleteResult(null)} aria-label={t('common:dismiss')}>✕</button>
        </div>
      )}
      <div className="card mb-4 grid gap-3 p-4 sm:grid-cols-3">
        <div className="relative">
          <Search className="pointer-events-none absolute start-3 top-2.5 h-4 w-4 text-slate-400" />
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('employees.searchPlaceholder')} className="ps-9" aria-label={t('employees.searchAria')} />
        </div>
        {!leader && (
          <SearchableSelect ariaLabel={t('employees.form.room')} options={(rooms.data ?? []).map((r) => ({ value: r.id, label: r.code }))} value={roomId} onChange={setRoomId} placeholder={t('employees.filterRoomsPlaceholder')} selectPlaceholder={t('employees.allRooms')} notFound={t('common:notFound')} />
        )}
        <SearchableSelect ariaLabel={t('employees.form.team')} options={(depts.data ?? []).map((d) => ({ value: d.id, label: d.name }))} value={departmentTeamId} onChange={setDept} placeholder={t('employees.filterTeamsPlaceholder')} selectPlaceholder={t('employees.allTeams')} notFound={t('common:notFound')} />
      </div>
      <div className="card overflow-hidden">
        {list.isLoading ? <Spinner label={t('common:loading')} /> : list.isError ? <div className="p-4"><ErrorState error={list.error} onRetry={() => list.refetch()} /></div> : !list.data?.items.length ? (
          <EmptyState title={t('employees.empty')} action={admin ? <Button variant="secondary" size="sm" onClick={() => setForm({ open: true, editing: null })}><Plus className="h-4 w-4" />{t('employees.new')}</Button> : undefined} />
        ) : (
          <>
            <TableWrap>
              <thead className="bg-slate-50"><tr>
                <SortTh label={t('employees.colName')} title={sortTitle(t('employees.colName'))} sortKey="fullName" sort={sort} order={order} onSort={toggle} />
                <SortTh label={t('employees.colTeam')} title={sortTitle(t('employees.colTeam'))} sortKey="department" sort={sort} order={order} onSort={toggle} />
                <SortTh label={t('employees.colRoom')} title={sortTitle(t('employees.colRoom'))} sortKey="room" sort={sort} order={order} onSort={toggle} />
                <th className="th">{t('employees.colContact')}</th><th className="th">{t('employees.colStatus')}</th>
                <SortTh label={t('employees.colCreated')} title={sortTitle(t('employees.colCreated'))} sortKey="createdAt" sort={sort} order={order} onSort={toggle} />
                <th className="th">{t('employees.colDevices')}</th>
                {admin && <th className="th">{t('employees.colActions')}</th>}
              </tr></thead>
              <tbody className="divide-y divide-slate-100">
                {list.data.items.map((e) => (
                  <tr key={e.id} className="align-top hover:bg-slate-50">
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
                          <DeleteEmployeeButton employee={e} onMessage={setDeleteResult} />
                        </div>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </TableWrap>
            <Pagination page={list.data.page} pageSize={list.data.pageSize} total={list.data.total} onChange={setPage} />
          </>
        )}
      </div>
      {form.open && <EmployeeFormModal employee={form.editing} onClose={() => setForm({ open: false, editing: null })} />}
      {openAsset && <AssetDrawer assetId={openAsset} onClose={() => setOpenAsset(null)} />}
    </>
  )
}
