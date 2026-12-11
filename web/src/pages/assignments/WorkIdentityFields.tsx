import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { useDepartments, useRooms } from '@/api/hooks'
import type { Department, Employee } from '@/api/types'
import { Field, Input, SearchableSelect } from '@/components/ui'

/** Manual work-identity input (CHANGE 4). Draft field shape used by both wizards. */
export interface WorkIdentityValue {
  name: string
  departmentTeamId: string
  roomId: string
}

export const emptyWorkIdentity = (): WorkIdentityValue => ({ name: '', departmentTeamId: '', roomId: '' })

/** Phase 10 C5 — the identity the wizard starts with comes from the employee record. */
export const workIdentityFromEmployee = (employee?: Employee | null): WorkIdentityValue => ({
  name: '',
  departmentTeamId: employee?.departmentTeamId ?? '',
  roomId: employee?.roomId ?? '',
})

/**
 * Phase 10 C5 — a department is "the Call Center" only when the API says so.
 * Prefers the `isCallCenter` flag, then the name, and only then the legacy `type`:
 * the seeded "IT" department carries `type: CALLCENTER`, so `type` alone would put a
 * seat-name block in front of IT staff (the bug the owner reported).
 */
export const departmentIsCallCenter = (dept?: { name?: string | null; type?: string | null; isCallCenter?: boolean } | null): boolean => {
  if (!dept) return false
  if (typeof dept.isCallCenter === 'boolean') return dept.isCallCenter
  if (dept.name) return /call\s*-?\s*center/i.test(dept.name)
  return dept.type === 'CALLCENTER'
}

/**
 * Effective call-center state of a draft: the department ids carried by the work identity
 * (employee record when locked, the operator's pick when unlocked), falling back to the
 * employee's own department only while the identity is still empty.
 */
export const workIdentityIsCallCenter = (
  workIdentity: WorkIdentityValue,
  departments?: Department[] | null,
  employee?: Employee | null,
): boolean => {
  const dept = departments?.find((d) => d.id === workIdentity.departmentTeamId)
  if (dept) return departmentIsCallCenter(dept)
  if (workIdentity.departmentTeamId) return false
  return departmentIsCallCenter(employee?.departmentTeam)
}

/**
 * Phase 10 C5 — department + room are read-only, taken from the employee record, until the
 * operator clicks "Change". Only then are the department/room pickers (and therefore any
 * override) available. The seat-name block follows the EFFECTIVE department, so a Call Center
 * employee can never skip the seat rule by being filed under another department.
 */
export function WorkIdentityFields({ value, onChange, errors, className, employee, locked = true, onToggleLock }: {
  value: WorkIdentityValue
  onChange: (patch: Partial<WorkIdentityValue>) => void
  errors: Record<string, string | undefined>
  className?: string
  /** The chosen employee — its own department/room are the locked default. */
  employee?: Employee | null
  /** true (default) = department & room come from the employee record and are read-only. */
  locked?: boolean
  onToggleLock?: (locked: boolean) => void
}) {
  const { t } = useTranslation(['assignments', 'common'])
  const departments = useDepartments()
  const rooms = useRooms()

  // Effective department: the draft value (prefilled from the record) wins, so an unlocked
  // override is reflected immediately; the employee's own record is the fallback.
  const deptId = value.departmentTeamId || employee?.departmentTeamId || ''
  const selectedDept = departments.data?.find((d) => d.id === deptId)
  const deptName = selectedDept?.name ?? employee?.departmentTeam?.name ?? ''
  const isCallCenter = workIdentityIsCallCenter({ ...value, departmentTeamId: deptId }, departments.data, employee)

  const roomId = value.roomId || employee?.roomId || ''
  const roomCode = (rooms.data ?? []).find((r) => r.id === roomId)?.code ?? employee?.room?.code ?? ''

  // Call-center seats only accept call-center rooms (TR1–TR4); non-call-center overrides may use any room.
  const roomOptions = useMemo(() => {
    const all = rooms.data ?? []
    const list = isCallCenter ? all.filter((r) => r.teamType === 'CALLCENTER') : all
    const opts = list.map((r) => ({ value: r.id, label: r.code }))
    // Never lose a value that is already set (e.g. the employee's room) just because it is filtered out.
    if (roomId && !opts.some((o) => o.value === roomId)) {
      const current = all.find((r) => r.id === roomId)
      if (current) opts.unshift({ value: current.id, label: current.code })
    }
    return opts
  }, [rooms.data, isCallCenter, roomId])

  const departmentOptions = (departments.data ?? []).map((d) => ({ value: d.id, label: d.name }))

  const changeDepartment = (id: string) => {
    const dept = departments.data?.find((d) => d.id === id)
    const patch: Partial<WorkIdentityValue> = { departmentTeamId: id }
    if (!departmentIsCallCenter(dept)) {
      // Leaving the Call Center: no seat name / room to send any more.
      patch.name = ''
      patch.roomId = ''
    } else if (!value.roomId && employee?.roomId) {
      patch.roomId = employee.roomId
    }
    onChange(patch)
  }

  const useEmployeeRecord = () => {
    onChange({ departmentTeamId: employee?.departmentTeamId ?? '', roomId: employee?.roomId ?? '' })
    onToggleLock?.(true)
  }

  if (!employee) {
    return (
      <div className={`rounded-lg border border-dashed border-slate-300 px-3 py-2 text-sm text-slate-500${className ?? ''}`}>
        {t('identity.pickFirst')}
      </div>
    )
  }

  if (locked) {
    return (
      <div className={`grid gap-4 sm:grid-cols-2${className ?? ''}`}>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm sm:col-span-2">
          <p className="text-slate-700">
            {t('identity.departmentLabel')} <span className="font-medium text-slate-900">{deptName || t('identity.noneOnRecord')}</span>
            <span className="mx-1.5 text-slate-400">·</span>
            {t('identity.roomLabel')} <span className="font-mono font-medium text-slate-900">{roomCode || t('identity.noneOnRecord')}</span>
            <span className="text-slate-500"> {t('identity.fromRecord')}</span>
          </p>
          <button type="button" onClick={() => onToggleLock?.(false)}
            className="ms-auto text-xs font-medium text-brand-700 underline underline-offset-2 hover:text-brand-800">
            {t('identity.change')}
          </button>
        </div>
        {!deptName && (
          <p className="text-xs text-amber-700 sm:col-span-2 dark:text-amber-300">{t('identity.noDepartment')}</p>
        )}
        {errors.departmentTeamId && <p className="text-xs text-red-600 sm:col-span-2 dark:text-red-400">{errors.departmentTeamId}</p>}
        {isCallCenter && (
          <Field label={t('field.workIdentityName')} hint={t('field.workIdentityHint')} required error={errors.name}>
            <Input value={value.name} onChange={(e) => onChange({ name: e.target.value })} placeholder="sofia" aria-label={t('field.workIdentityName')} />
          </Field>
        )}
        {isCallCenter && !roomCode && (
          <p className="text-xs text-amber-700 sm:col-span-2 dark:text-amber-300">{t('identity.noRoom')}</p>
        )}
        {isCallCenter && errors.roomId && <p className="text-xs text-red-600 sm:col-span-2 dark:text-red-400">{errors.roomId}</p>}
        {!isCallCenter && (
          <p className="text-sm text-slate-500 sm:col-span-2">{t('identity.noSeat')}</p>
        )}
      </div>
    )
  }

  return (
    <div className={`grid gap-4 sm:grid-cols-2${className ?? ''}`}>
      <Field label={t('common:department')} required error={errors.departmentTeamId}>
        <SearchableSelect
          options={departmentOptions}
          value={value.departmentTeamId}
          onChange={changeDepartment}
          placeholder={t('identity.departmentSearch')}
          selectPlaceholder={t('identity.departmentPlaceholder')}
        />
      </Field>
      <Field label={t('common:room')} hint={isCallCenter ? t('identity.roomRequired') : t('identity.roomOptional')} required={isCallCenter} error={errors.roomId}>
        <SearchableSelect
          options={roomOptions}
          value={value.roomId}
          onChange={(id) => onChange({ roomId: id })}
          placeholder={t('identity.roomSearch')}
          selectPlaceholder={t('identity.roomPlaceholder')}
        />
      </Field>
      {isCallCenter ? (
        <Field label={t('field.workIdentityName')} hint={t('field.workIdentityHint')} required error={errors.name}>
          <Input value={value.name} onChange={(e) => onChange({ name: e.target.value })} placeholder="sofia" aria-label={t('field.workIdentityName')} />
        </Field>
      ) : (
        <p className="text-sm text-slate-500">{t('identity.noSeat')}</p>
      )}
      <p className="sm:col-span-2">
        <button type="button" onClick={useEmployeeRecord}
          className="text-xs font-medium text-brand-700 underline underline-offset-2 hover:text-brand-800">
          {t('identity.useRecord')}
        </button>
      </p>
    </div>
  )
}
