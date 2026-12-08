import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { Pencil, Plus, Trash2 } from 'lucide-react'
import { useCategoriesWithFields, useDeleteCategory, useDeleteCategoryField, useSaveCategory, useSaveCategoryField } from '@/api/hooks'
import { ApiError } from '@/api/client'
import { ApiErrorBanner } from '@/components/ApiErrorBanner'
import type { Category, CategoryField, CategoryFieldSavePayload, CategorySavePayload, FieldType } from '@/api/types'
import { useAuthStore } from '@/store/auth'
import { isAdmin as isAdminUser } from '@/lib/permissions'
import { cn } from '@/lib/utils'
import { Badge, Button, EmptyState, Field, Input, PageHeader, Select, Spinner, TableWrap } from '@/components/ui'
import { FailState, flagLabel } from './settingsUi'

const FIELD_TYPES: FieldType[] = ['string', 'number', 'date', 'boolean', 'select', 'textarea']
const KINDS = ['physical', 'digital', 'account'] as const

/** A custom column's field type as a label ("Text", "Yes/No"), never the raw `string`/`boolean`. */
const fieldTypeLabel = (t: TFunction, type: FieldType | string) => t(`categories.fieldTypes.${type}`)

const slugify = (s: string) => {
  const k = s.toLowerCase().trim().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 50)
  return /^[a-z]/.test(k) ? k : k ? `f_${k}`.slice(0, 50) : ''
}

/** Human-readable API error; 409 (in use) is spelled out. The message itself now comes from `ApiError`. */
function errText(t: TFunction, err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 409) return t('categories.deleteBlocked', { message: err.message })
    return err.message
  }
  return (err as Error)?.message ?? t('common:somethingWentWrong')
}

function Modal({ title, onClose, onSubmit, children, footer, error, onDismissError }: { title: string; onClose: () => void; onSubmit: (e: React.FormEvent) => void; children: React.ReactNode; footer: React.ReactNode; error: unknown; onDismissError?: () => void }) {
  const { t } = useTranslation(['settings', 'common'])
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-slate-900/50 p-4 sm:p-8" role="dialog" aria-modal aria-label={title}>
      <form onSubmit={onSubmit} className="card mt-4 w-full max-w-lg gap-4">
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
          <h2 className="text-lg font-semibold text-slate-900">{title}</h2>
          <Button type="button" variant="ghost" size="sm" onClick={onClose} aria-label={t('common:close')}>✕</Button>
        </div>
        <div className="grid gap-4 px-5 py-4">
          <ApiErrorBanner error={error} onDismiss={onDismissError} />
          {children}
        </div>
        <div className="flex items-center justify-end gap-2 border-t border-slate-200 px-5 py-4">
          <Button type="button" variant="secondary" onClick={onClose}>{t('common:cancel')}</Button>
          {footer}
        </div>
      </form>
    </div>
  )
}

function CategoryModal({ category, cats, onClose, onSaved }: { category: Category | null; cats: Category[]; onClose: () => void; onSaved: () => void }) {
  const { t } = useTranslation('settings')
  const isEdit = !!category
  const save = useSaveCategory(category?.id)
  const [name, setName] = useState(category?.name ?? '')
  const [parentId, setParentId] = useState(category?.parentId ?? '')
  const [kind, setKind] = useState<string>(category?.kind ?? 'physical')
  const [codePrefix, setCodePrefix] = useState(category?.codePrefix ?? 'AST')
  const [isActive, setIsActive] = useState(category?.isActive ?? true)
  const [error, setError] = useState<unknown>(null)
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({})
  const hasChildren = isEdit && cats.some((c) => c.parentId === category.id)
  const parents = cats.filter((c) => !c.parentId && c.id !== category?.id)

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setError(null)
    setFieldErrors({})
    if (!name.trim()) { setFieldErrors({ name: t('categories.validation.nameRequired') }); return }
    if (!/^[A-Za-z]{2,5}$/.test(codePrefix.trim())) { setFieldErrors({ codePrefix: t('categories.validation.codePrefix') }); return }
    const p: CategorySavePayload = {
      name: name.trim(), kind: kind as CategorySavePayload['kind'], codePrefix: codePrefix.trim().toUpperCase(), isActive,
      parentId: parentId || null,
    }
    try { await save.mutateAsync(p); onSaved(); onClose() } catch (err) {
      setError(err)
      if (err instanceof ApiError) setFieldErrors(err.fieldErrors)
    }
  }

  return (
    <Modal title={isEdit ? t('categories.editTitle', { name: category.name }) : t('categories.createTitle')} onClose={onClose} onSubmit={submit} error={error} onDismissError={() => setError(null)}
      footer={<Button type="submit" variant="primary" loading={save.isPending}>{isEdit ? t('saveChanges') : t('categories.createSubmit')}</Button>}>
      <Field label={t('common:name')} required error={fieldErrors.name}><Input value={name} onChange={(e) => setName(e.target.value)} autoFocus placeholder={t('categories.namePlaceholder')} invalid={!!fieldErrors.name} /></Field>
      <Field label={t('categories.parent')} error={fieldErrors.parentId} hint={hasChildren ? t('categories.parentHasChildren') : t('categories.parentHint')}>
        <Select value={parentId} onChange={(e) => setParentId(e.target.value)} aria-label={t('categories.parent')} disabled={hasChildren}>
          <option value="">{t('categories.parentNone')}</option>
          {parents.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </Select>
      </Field>
      <div className="grid grid-cols-2 gap-4">
        <Field label={t('categories.kind')} error={fieldErrors.kind}><Select value={kind} onChange={(e) => setKind(e.target.value)} aria-label={t('categories.kind')}>{KINDS.map((k) => <option key={k} value={k}>{t(`categories.kinds.${k}`)}</option>)}</Select></Field>
        <Field label={t('categories.codePrefix')} hint={t('categories.codePrefixHint')} error={fieldErrors.codePrefix}><Input value={codePrefix} onChange={(e) => setCodePrefix(e.target.value)} maxLength={5} className="font-mono uppercase" invalid={!!fieldErrors.codePrefix} /></Field>
      </div>
      <label className="flex items-center gap-2 text-sm font-medium text-slate-800">
        <input type="checkbox" className="h-4 w-4 rounded border-slate-300 text-brand-600" checked={isActive} onChange={(e) => setIsActive(e.target.checked)} />
        {t('categories.activeHint')}
      </label>
    </Modal>
  )
}

function FieldModal({ categoryId, field, nextOrder, onClose }: { categoryId: string; field: CategoryField | null; nextOrder: number; onClose: () => void }) {
  const { t } = useTranslation('settings')
  const isEdit = !!field
  const save = useSaveCategoryField(categoryId, field?.id)
  const [label, setLabel] = useState(field?.label ?? '')
  const [key, setKey] = useState(field?.key ?? '')
  const [keyTouched, setKeyTouched] = useState(isEdit)
  const [type, setType] = useState<FieldType>(field?.type ?? 'string')
  const [required, setRequired] = useState(field?.required ?? false)
  const [isSearchable, setIsSearchable] = useState(field?.isSearchable ?? false)
  const [isIdentifier, setIsIdentifier] = useState(field?.isIdentifier ?? false)
  const [optionsText, setOptionsText] = useState(field?.options.map((o) => o.value).join('\n') ?? '')
  const [sortOrder, setSortOrder] = useState(String(field?.sortOrder ?? nextOrder))
  const [error, setError] = useState<unknown>(null)
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({})

  const onLabel = (v: string) => { setLabel(v); if (!keyTouched) setKey(slugify(v)) }

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setError(null)
    setFieldErrors({})
    if (!label.trim()) { setFieldErrors({ label: t('categories.validation.labelRequired') }); return }
    if (!isEdit && !/^[a-z][a-z0-9_]{0,49}$/.test(key)) { setFieldErrors({ key: t('categories.validation.key') }); return }
    const order = Number(sortOrder)
    if (!Number.isInteger(order) || order < 0 || order > 10000) { setFieldErrors({ sortOrder: t('categories.validation.sortOrder') }); return }
    const options = optionsText.split('\n').map((o) => o.trim()).filter(Boolean)
    if (type === 'select' && !options.length) { setFieldErrors({ options: t('categories.validation.options') }); return }
    const p: CategoryFieldSavePayload = { label: label.trim(), required, isSearchable, isIdentifier, sortOrder: order }
    if (type === 'select') p.options = options
    if (!isEdit) { p.key = key; p.type = type }
    try { await save.mutateAsync(p); onClose() } catch (err) {
      setError(err)
      if (err instanceof ApiError) setFieldErrors(err.fieldErrors)
    }
  }

  return (
    <Modal title={isEdit ? t('categories.editColumnTitle', { label: field.label }) : t('categories.newColumnTitle')} onClose={onClose} onSubmit={submit} error={error} onDismissError={() => setError(null)}
      footer={<Button type="submit" variant="primary" loading={save.isPending}>{isEdit ? t('saveChanges') : t('categories.addColumnSubmit')}</Button>}>
      <Field label={t('categories.label')} required error={fieldErrors.label}><Input value={label} onChange={(e) => onLabel(e.target.value)} autoFocus placeholder={t('categories.labelPlaceholder')} invalid={!!fieldErrors.label} /></Field>
      <Field label={t('categories.key')} required hint={isEdit ? t('categories.keyHintEdit') : t('categories.keyHintNew')} error={fieldErrors.key}>
        <Input value={key} onChange={(e) => { setKey(e.target.value); setKeyTouched(true) }} disabled={isEdit} className="font-mono text-xs" invalid={!!fieldErrors.key} />
      </Field>
      <div className="grid grid-cols-2 gap-4">
        <Field label={t('categories.type')} error={fieldErrors.type}>
          <Select value={type} onChange={(e) => setType(e.target.value as FieldType)} disabled={isEdit} aria-label={t('categories.type')}>
            {FIELD_TYPES.map((ft) => <option key={ft} value={ft}>{fieldTypeLabel(t, ft)}</option>)}
          </Select>
        </Field>
        <Field label={t('categories.sortOrder')} error={fieldErrors.sortOrder}><Input type="number" min={0} max={10000} value={sortOrder} onChange={(e) => setSortOrder(e.target.value)} invalid={!!fieldErrors.sortOrder} /></Field>
      </div>
      {type === 'select' && (
        <Field label={t('categories.options')} required hint={t('categories.optionsHint')} error={fieldErrors.options}>
          <textarea className="input min-h-[96px] w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" value={optionsText} onChange={(e) => setOptionsText(e.target.value)} aria-label={t('categories.options')} />
        </Field>
      )}
      <div className="flex flex-wrap gap-x-6 gap-y-2 text-sm font-medium text-slate-800">
        {([
          ['categories.flagRequired', required, setRequired],
          ['categories.flagSearchable', isSearchable, setIsSearchable],
          ['categories.flagIdentifier', isIdentifier, setIsIdentifier],
        ] as const).map(([labelKey, isOn, set]) => (
          <label key={labelKey} className="flex items-center gap-2">
            <input type="checkbox" className="h-4 w-4 rounded border-slate-300 text-brand-600" checked={isOn} onChange={(e) => set(e.target.checked)} />{t(labelKey)}
          </label>
        ))}
      </div>
    </Modal>
  )
}

/** Category + custom-column designer. Admin can create/edit/delete; everyone else gets a read-only view. */
export default function CategoriesSettingsPage() {
  const { t } = useTranslation(['settings', 'common'])
  const user = useAuthStore((s) => s.user)
  const admin = isAdminUser(user)
  const cats = useCategoriesWithFields()
  const delCat = useDeleteCategory()
  const delField = useDeleteCategoryField()
  const [sel, setSel] = useState<string>()
  const [catModal, setCatModal] = useState<{ category: Category | null } | null>(null)
  const [fieldModal, setFieldModal] = useState<{ field: CategoryField | null } | null>(null)
  const [notice, setNotice] = useState<{ tone: 'error' | 'ok'; text: string } | null>(null)
  const active = cats.data?.find((c) => c.id === sel) ?? cats.data?.[0]

  const removeCategory = async (c: Category) => {
    setNotice(null)
    if (!window.confirm(t('categories.deleteConfirm', { name: c.name }))) return
    try { await delCat.mutateAsync(c.id); setSel(undefined); setNotice({ tone: 'ok', text: t('categories.deleted', { name: c.name }) }) } catch (err) { setNotice({ tone: 'error', text: errText(t, err) }) }
  }

  const removeField = async (f: CategoryField) => {
    setNotice(null)
    if (!window.confirm(t('categories.deleteColumnConfirm', { label: f.label }))) return
    try { await delField.mutateAsync(f.id); setNotice({ tone: 'ok', text: t('categories.columnDeleted', { label: f.label }) }) } catch (err) { setNotice({ tone: 'error', text: errText(t, err) }) }
  }

  return (
    <>
      <PageHeader
        title={t('categories.title')}
        subtitle={admin ? t('categories.subtitleAdmin') : t('categories.subtitleReadOnly')}
        actions={admin ? <Button variant="primary" onClick={() => setCatModal({ category: null })}><Plus className="h-4 w-4" />{t('categories.newCategory')}</Button> : undefined}
      />
      {notice && <p role="alert" className={cn('mb-4 rounded-lg px-3 py-2 text-sm', notice.tone === 'error' ? 'bg-red-50 text-red-700' : 'bg-emerald-50 text-emerald-700')}>{notice.text}</p>}
      {cats.isLoading ? <Spinner label={t('common:loading')} /> : cats.isError ? <FailState error={cats.error} onRetry={() => cats.refetch()} /> : !cats.data?.length ? <div className="card"><EmptyState title={t('categories.noCategories')} action={admin ? <Button variant="primary" onClick={() => setCatModal({ category: null })}>{t('categories.newCategory')}</Button> : undefined} /></div> : (
        <div className="grid gap-6 lg:grid-cols-3">
          <div className="card p-2 lg:col-span-1">
            <ul>
              {cats.data.map((c) => (
                <li key={c.id}>
                  <button onClick={() => { setSel(c.id); setNotice(null) }} className={cn('flex w-full items-center justify-between rounded-lg px-3 py-2 text-start text-sm', active?.id === c.id ? 'bg-brand-50 font-medium text-brand-800' : 'text-slate-700 hover:bg-slate-50', c.parentId && 'ps-7')}>
                    {c.name}{!c.isActive && <Badge>{t('categories.inactive')}</Badge>}
                  </button>
                </li>
              ))}
            </ul>
          </div>
          <div className="card overflow-hidden lg:col-span-2">
            {active && (
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-4 py-3">
                <div>
                  <h2 className="text-base font-semibold text-slate-900">{active.name}</h2>
                  <p className="text-xs text-slate-500">
                    {active.parentId
                      ? t('categories.metaSub', { kind: t(`categories.kinds.${active.kind}`), prefix: active.codePrefix ?? '—' })
                      : t('categories.meta', { kind: t(`categories.kinds.${active.kind}`), prefix: active.codePrefix ?? '—' })}
                  </p>
                </div>
                {admin && (
                  <div className="flex gap-2">
                    <Button size="sm" variant="secondary" onClick={() => setCatModal({ category: active })}><Pencil className="h-3.5 w-3.5" />{t('common:edit')}</Button>
                    <Button size="sm" variant="secondary" onClick={() => removeCategory(active)} loading={delCat.isPending}><Trash2 className="h-3.5 w-3.5" />{t('common:delete')}</Button>
                    <Button size="sm" variant="primary" onClick={() => setFieldModal({ field: null })}><Plus className="h-3.5 w-3.5" />{t('categories.addColumn')}</Button>
                  </div>
                )}
              </div>
            )}
            {!active?.fields?.length ? <EmptyState title={t('categories.noColumns')} hint={active ? t('categories.noColumnsHint', { name: active.name }) : undefined} /> : (
              <>
                <p className="border-b border-slate-100 px-4 py-2 text-xs text-slate-500">{t('categories.columnsHint')}</p>
                <TableWrap>
                  <thead className="bg-slate-50"><tr><th className="th">{t('categories.order')}</th><th className="th">{t('categories.key')}</th><th className="th">{t('categories.label')}</th><th className="th">{t('categories.type')}</th><th className="th">{t('categories.flags')}</th>{admin && <th className="th" />}</tr></thead>
                  <tbody className="divide-y divide-slate-100">
                    {active.fields.map((f) => (
                      <tr key={f.id}>
                        <td className="td text-xs text-slate-500">{f.sortOrder}</td>
                        <td className="td code text-xs">{f.key}</td>
                        <td className="td">{f.label}</td>
                        <td className="td">{fieldTypeLabel(t, f.type)}{f.type === 'select' && f.options.length ? <span className="ms-1 text-xs text-slate-400">({f.options.map((o) => o.label).join(', ')})</span> : null}</td>
                        <td className="td"><div className="flex flex-wrap gap-1">{f.required && <Badge tone="amber">{flagLabel(t, 'required')}</Badge>}{f.isSearchable && <Badge tone="blue">{flagLabel(t, 'searchable')}</Badge>}{f.isIdentifier && <Badge tone="violet">{flagLabel(t, 'identifier')}</Badge>}</div></td>
                        {admin && (
                          <td className="td whitespace-nowrap text-end">
                            <Button size="sm" variant="ghost" aria-label={t('categories.editColumnAria', { label: f.label })} onClick={() => setFieldModal({ field: f })}><Pencil className="h-3.5 w-3.5" /></Button>
                            <Button size="sm" variant="ghost" aria-label={t('categories.deleteColumnAria', { label: f.label })} onClick={() => removeField(f)}><Trash2 className="h-3.5 w-3.5" /></Button>
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </TableWrap>
              </>
            )}
          </div>
        </div>
      )}
      {admin && catModal && <CategoryModal category={catModal.category} cats={cats.data ?? []} onClose={() => setCatModal(null)} onSaved={() => setNotice(null)} />}
      {admin && fieldModal && active && (
        <FieldModal key={fieldModal.field?.id ?? 'new'} categoryId={active.id} field={fieldModal.field} nextOrder={(active.fields?.reduce((m, f) => Math.max(m, f.sortOrder), 0) ?? 0) + 10} onClose={() => setFieldModal(null)} />
      )}
    </>
  )
}
