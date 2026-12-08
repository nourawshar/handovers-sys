import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Pencil, Plus, X } from 'lucide-react'
import { useDeleteDepartment, useDepartments, useSaveDepartment } from '@/api/hooks'
import type { Department } from '@/api/types'
import { ApiError } from '@/api/client'
import { useAuthStore } from '@/store/auth'
import { isAdmin } from '@/lib/permissions'
import { Badge, Button, EmptyState, ErrorState, Field, Input, PageHeader, SearchableSelect, Select, Spinner } from '@/components/ui'
import { ApiErrorBanner } from '@/components/ApiErrorBanner'

const DEPT_TYPES = ['CALLCENTER', 'HOSPITAL'] as const
type DeptType = (typeof DEPT_TYPES)[number]

/** Create/edit modal (New department / Edit). Writes Admin-only in the caller. */
function DepartmentFormModal({ dept, departments, onClose }: { dept: Department | null; departments: Department[]; onClose: () => void }) {
  const { t } = useTranslation(['people', 'common'])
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
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" role="dialog" aria-modal="true" aria-label={isEdit ? t('departments.form.titleEdit') : t('departments.form.titleNew')}>
      <div className="w-full max-w-md rounded-xl bg-white p-6 shadow-xl">
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-lg font-semibold text-slate-900">{isEdit ? t('departments.form.titleEdit') : t('departments.form.titleNew')}</h2>
          <button onClick={onClose} aria-label={t('common:close')} className="rounded p-1 text-slate-400 transition hover:bg-slate-100 hover:text-slate-700"><X className="h-5 w-5" /></button>
        </div>
        <div className="grid gap-4">
          <Field label={t('departments.form.name')} required error={fieldErrors.name}>
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder={t('departments.form.namePlaceholder')} autoFocus invalid={!!fieldErrors.name} />
          </Field>
          <Field label={t('departments.form.type')} required error={fieldErrors.type}>
            <Select value={type} onChange={(e) => setType(e.target.value as DeptType)} aria-label={t('departments.form.type')}>
              {DEPT_TYPES.map((tt) => <option key={tt} value={tt}>{t(`teamType.${tt}`)}</option>)}
            </Select>
          </Field>
          <Field label={t('departments.form.parent')} error={fieldErrors.parentId}>
            <SearchableSelect ariaLabel={t('departments.form.parent')} options={parentOptions.map((d) => ({ value: d.id, label: d.name }))} value={parentId} onChange={setParentId} placeholder={t('departments.form.parentFilter')} selectPlaceholder={t('departments.form.noParent')} notFound={t('common:notFound')} />
          </Field>
          <Field label={t('departments.form.sortOrder')} error={fieldErrors.sortOrder}>
            <Input type="number" min={0} value={sortOrder} onChange={(e) => setSortOrder(e.target.value)} placeholder="0" invalid={!!fieldErrors.sortOrder} />
          </Field>
          <ApiErrorBanner error={err} onDismiss={() => setErr(null)} title={isEdit ? t('departments.form.saveError') : t('departments.form.createError')} />
        </div>
        <div className="mt-6 flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose}>{t('common:cancel')}</Button>
          <Button onClick={submit} loading={save.isPending} disabled={!name.trim()}>{isEdit ? t('departments.form.save') : t('departments.form.create')}</Button>
        </div>
      </div>
    </div>
  )
}

/** Delete with confirmation; surfaces a 409 (department still referenced) clearly. Admin-only caller. */
function DeleteDepartmentButton({ dept }: { dept: Department }) {
  const { t } = useTranslation(['people', 'common'])
  const del = useDeleteDepartment(dept.id)
  const [err, setErr] = useState<unknown>(null)
  const confirm = () => {
    if (!window.confirm(t('departments.deleteConfirm', { name: dept.name }))) return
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
            ? new ApiError(409, t('departments.deleteBlocked', { name: dept.name }), err.details, err.code)
            : err}
        />
      )}
    </div>
  )
}

export function DepartmentsPage() {
  const { t } = useTranslation(['people', 'common'])
  const user = useAuthStore((s) => s.user)
  const departments = useDepartments()
  // Reads stay open to ALL via the route (RequireRole access="departments"); writes are Admin-only (people:write).
  const admin = isAdmin(user)
  const [form, setForm] = useState<Department | 'new' | null>(null)

  const depts = departments.data ?? []
  const byType = (ty: string) => depts.filter((d) => (d.type ?? 'CALLCENTER') === ty)

  return (
    <>
      <PageHeader
        title={t('departments.title')}
        subtitle={t('departments.subtitle')}
        actions={admin && <Button onClick={() => setForm('new')}><Plus className="h-4 w-4" /> {t('departments.new')}</Button>}
      />
      {admin && (
        <p className="mb-4 rounded-lg border border-slate-200 bg-slate-50 px-4 py-2 text-xs text-slate-600">
          {t('departments.adminNote')}
        </p>
      )}
      {departments.isLoading ? <Spinner label={t('common:loading')} /> : departments.isError ? <ErrorState error={departments.error} onRetry={() => departments.refetch()} /> : !depts.length ? <div className="card"><EmptyState title={t('departments.emptyTitle')} hint={t('departments.emptyHint')} /></div> : (
        <div className="space-y-6">
          {DEPT_TYPES.map((ty) => {
            const list = byType(ty)
            if (!list.length) return null
            return (
              <section key={ty}>
                <h2 className="mb-2 text-sm font-semibold uppercase tracking-wide text-slate-500">{t(`teamType.${ty}`)}</h2>
                <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                  {list.map((d) => (
                    <div key={d.id} className="card flex flex-col gap-3 p-5">
                      <div className="flex items-start justify-between gap-2">
                        <p className="text-lg font-semibold text-slate-900">{d.name}</p>
                        <Badge tone={d.type === 'HOSPITAL' ? 'blue' : 'violet'}>{t(`teamType.${d.type ?? 'CALLCENTER'}`)}</Badge>
                      </div>
                      <div className="text-sm">
                        {d.parent && <p className="text-slate-500"><span className="font-medium text-slate-700">{t('departments.parentLabel')}:</span> {d.parent.name}</p>}
                        <p className="text-slate-500"><span className="font-medium text-slate-700">{t('departments.sortOrderLabel')}:</span> {d.sortOrder ?? 0}</p>
                        <p className="mt-0.5 text-slate-500">
                          {t('counts.employees', { count: d.employeeCount ?? 0 })} · {t('counts.identities', { count: d.workIdentityCount ?? 0 })}
                          {!!d.childCount && ` · ${t('counts.subDepartments', { count: d.childCount })}`}
                        </p>
                      </div>
                      {admin && (
                        <div className="mt-auto flex gap-2 border-t border-slate-100 pt-3">
                          <Button size="sm" variant="secondary" onClick={() => setForm(d)}><Pencil className="h-3.5 w-3.5" /> {t('common:edit')}</Button>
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

export default DepartmentsPage
