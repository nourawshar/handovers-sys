import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Pencil, Plus, X } from 'lucide-react'
import { useDeleteRoom, useEmployees, useRooms, useSaveRoom } from '@/api/hooks'
import type { Employee, Room } from '@/api/types'
import { ApiError, errorText } from '@/api/client'
import { useAuthStore } from '@/store/auth'
import { isAdmin } from '@/lib/permissions'
import { Badge, Button, EmptyState, ErrorState, Field, Input, PageHeader, SearchableSelect, Select, Spinner } from '@/components/ui'
import { ApiErrorBanner } from '@/components/ApiErrorBanner'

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
  const { t } = useTranslation(['people', 'common'])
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
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" role="dialog" aria-modal="true" aria-label={isEdit ? t('rooms.form.titleEdit') : t('rooms.form.titleNew')}>
      <div className="w-full max-w-md rounded-xl bg-white p-6 shadow-xl">
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-lg font-semibold text-slate-900">{isEdit ? t('rooms.form.titleEdit') : t('rooms.form.titleNew')}</h2>
          <button onClick={onClose} aria-label={t('common:close')} className="rounded p-1 text-slate-400 transition hover:bg-slate-100 hover:text-slate-700"><X className="h-5 w-5" /></button>
        </div>
        <div className="grid gap-4">
          <Field label={t('rooms.form.code')} required error={fieldErrors.code}>
            <Input value={code} onChange={(e) => setCode(e.target.value)} placeholder={t('rooms.form.codePlaceholder')} dir="ltr" autoFocus invalid={!!fieldErrors.code} />
          </Field>
          <Field label={t('rooms.form.teamType')} required error={fieldErrors.teamType}>
            <Select value={teamType} onChange={(e) => setTeamType(e.target.value as TeamType)} aria-label={t('rooms.form.teamType')}>
              {TEAM_TYPES.map((tt) => <option key={tt} value={tt}>{t(`teamType.${tt}`)}</option>)}
            </Select>
          </Field>
          <Field label={t('rooms.form.manager')} error={fieldErrors.managerEmployeeId}>
            <SearchableSelect ariaLabel={t('rooms.form.manager')} options={managerOpts(employees)} value={managerEmployeeId} onChange={setManagerId} onSearch={onSearchEmployee} placeholder={t('rooms.searchPlaceholder')} selectPlaceholder={t('rooms.noManager')} notFound={t('common:notFound')} />
          </Field>
          <ApiErrorBanner error={err} onDismiss={() => setErr(null)} title={isEdit ? t('rooms.form.saveError') : t('rooms.form.createError')} />
        </div>
        <div className="mt-6 flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose}>{t('common:cancel')}</Button>
          <Button onClick={submit} loading={save.isPending} disabled={!code.trim()}>{isEdit ? t('rooms.form.save') : t('rooms.form.create')}</Button>
        </div>
      </div>
    </div>
  )
}

/** Quick inline manager setter on each card → PATCH managerEmployeeId. Admin-only in the caller. */
function SetManagerSelect({ room, employees, onSearchEmployee }: { room: Room; employees: Employee[]; onSearchEmployee?: (q: string) => void }) {
  const { t } = useTranslation('people')
  const save = useSaveRoom(room.id)
  const [err, setErr] = useState<unknown>(null)
  return (
    <div>
      <SearchableSelect
        ariaLabel={t('rooms.managerAria', { code: room.code })}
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
        placeholder={t('rooms.searchPlaceholder')}
        selectPlaceholder={t('rooms.noManager')}
        notFound={t('common:notFound')}
        className="text-xs"
      />
      {err instanceof Error && <p className="mt-1 text-xs text-red-600" role="alert">{errorText(err, t)}</p>}
    </div>
  )
}

/** Delete with confirmation; surfaces a 409 (room still referenced) clearly. Admin-only caller. */
function DeleteRoomButton({ room }: { room: Room }) {
  const { t } = useTranslation(['people', 'common'])
  const del = useDeleteRoom(room.id)
  const [err, setErr] = useState<unknown>(null)
  const confirm = () => {
    if (!window.confirm(t('rooms.deleteConfirm', { code: room.code }))) return
    setErr(null)
    del.mutate(undefined, {
      onError: (e) => setErr(e),
    })
  }
  return (
    <div>
      <Button size="sm" variant="danger" onClick={confirm} loading={del.isPending}>{t('common:delete')}</Button>
      {!!err && (
        <ApiErrorBanner
          className="mt-2 px-2 py-1.5 text-xs"
          error={err instanceof ApiError && err.status === 409
            ? new ApiError(409, t('rooms.deleteBlocked', { code: room.code }), err.details, err.code)
            : err}
        />
      )}
    </div>
  )
}

export function RoomsPage() {
  const { t } = useTranslation(['people', 'common'])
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
        title={t('rooms.title')}
        subtitle={t('rooms.subtitle')}
        actions={admin && <Button onClick={() => setForm('new')}><Plus className="h-4 w-4" /> {t('rooms.new')}</Button>}
      />
      {admin && (
        <p className="mb-4 rounded-lg border border-slate-200 bg-slate-50 px-4 py-2 text-xs text-slate-600">
          {t('rooms.adminNote')}
        </p>
      )}
      {rooms.isLoading ? <Spinner label={t('common:loading')} /> : rooms.isError ? <ErrorState error={rooms.error} onRetry={() => rooms.refetch()} /> : !rooms.data?.length ? <div className="card"><EmptyState title={t('rooms.emptyTitle')} hint={t('rooms.emptyHint')} /></div> : (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {rooms.data.map((r) => (
            <div key={r.id} className="card flex flex-col gap-3 p-5">
              <div className="flex items-start justify-between gap-2">
                <p className="text-xl font-semibold text-slate-900"><span dir="ltr">{r.code}</span></p>
                <Badge tone={r.teamType === 'HOSPITAL' ? 'blue' : 'violet'}>{t(`teamType.${r.teamType ?? 'CALLCENTER'}`)}</Badge>
              </div>
              <div className="text-sm">
                <p className="text-slate-500"><span className="font-medium text-slate-700">{t('rooms.managerLabel')}:</span> {r.manager?.fullName ?? '—'}</p>
                {r.employeeCount !== undefined && (
                  <p className="mt-0.5 text-slate-500">
                    {t('counts.employees', { count: r.employeeCount })} · {t('counts.identities', { count: r.workIdentityCount ?? 0 })}
                  </p>
                )}
              </div>
              {admin && (
                <div className="mt-auto space-y-3 border-t border-slate-100 pt-3">
                  <div>
                    <p className="mb-1 text-xs font-medium text-slate-600">{t('rooms.setManager')}</p>
                    <SetManagerSelect room={r} employees={employees.data?.items ?? []} onSearchEmployee={setEmpQ} />
                  </div>
                  <div className="flex gap-2">
                    <Button size="sm" variant="secondary" onClick={() => setForm(r)}><Pencil className="h-3.5 w-3.5" /> {t('common:edit')}</Button>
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

export default RoomsPage
