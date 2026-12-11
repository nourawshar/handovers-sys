import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { Controller, useForm, type Resolver } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import { ArrowLeft, Camera, Loader2, X } from 'lucide-react'
import { useAsset, useCategories, useCategoryFields, useRooms, useSaveAsset } from '@/api/hooks'
import { ApiError, api } from '@/api/client'
import { CONDITIONS, type CategoryField } from '@/api/types'
import { Button, Field, Input, PageHeader, SearchableSelect, Select, Spinner, Textarea } from '@/components/ui'
import { ApiErrorBanner } from '@/components/ApiErrorBanner'
import {
  assetSchemaMessages, baseAssetSchema, buildBaseAssetSchema, buildCustomSchema, customToForm, customToPayload, IMEI_RE, isPhoneCategory,
} from './assetSchema'
import { AssetError, enumLabel } from './assetUi'

type FormValues = z.infer<typeof baseAssetSchema> & { custom: Record<string, unknown> }

const ACCEPT = 'image/jpeg,image/png,image/webp'
const MAX_MB = 5
const EMPTY_PHONE = { imei: '', make: '', model: '', color: '', storage: '' }
const EMPTY: FormValues = {
  name: '', categoryId: '', serialNumber: '', qty: '1', condition: 'GOOD', roomId: '', notes: '', phone: EMPTY_PHONE, custom: {},
}

/** One input per category-defined custom column, chosen by field `type`. */
function DynamicField({ f, control, error }: {
  f: CategoryField
  control: ReturnType<typeof useForm<FormValues>>['control']
  error?: string
}) {
  const { t } = useTranslation('assets')
  const name = `custom.${f.key}` as const
  return (
    <Controller
      control={control}
      name={name}
      render={({ field }) => {
        const value = field.value as string | boolean | undefined
        if (f.type === 'boolean') {
          return (
            <label className="flex items-center gap-2 pt-6 text-sm text-slate-700">
              <input type="checkbox" className="h-4 w-4 rounded border-slate-300 text-brand-600" checked={!!value} onChange={(e) => field.onChange(e.target.checked)} />
              {f.label}
            </label>
          )
        }
        return (
          <Field label={f.label} required={f.required} error={error}>
            {f.type === 'select' ? (
              <Select invalid={!!error} value={String(value ?? '')} onChange={field.onChange} onBlur={field.onBlur}>
                <option value="">{t('form.selectOption')}</option>
                {f.options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </Select>
            ) : f.type === 'textarea' ? (
              <Textarea invalid={!!error} value={String(value ?? '')} onChange={field.onChange} onBlur={field.onBlur} />
            ) : (
              <Input
                invalid={!!error}
                type={f.type === 'number' ? 'number' : f.type === 'date' ? 'date' : 'text'}
                step={f.type === 'number' ? 'any' : undefined}
                value={String(value ?? '')}
                onChange={field.onChange}
                onBlur={field.onBlur}
              />
            )}
          </Field>
        )
      }}
    />
  )
}

export default function AssetFormPage() {
  const { t } = useTranslation(['assets', 'common'])
  const { id } = useParams()
  const editing = !!id
  const nav = useNavigate()
  const existing = useAsset(id)
  const categories = useCategories()
  const rooms = useRooms()
  const save = useSaveAsset(id)
  // The picker lists exactly GET /rooms. An empty or failed list is reported inline (with a way to
  // fix it) instead of rendering an empty combobox — no invented room, ever. "No data and not
  // loading" also covers a query stuck between retries, which used to render an empty picker.
  const roomsUnavailable = !rooms.isLoading && !(rooms.data ?? []).length

  // Fields / phone-ness / sim-ness are read through refs so the resolver always validates against the current category.
  const fieldsRef = useRef<CategoryField[]>([])
  const phoneRef = useRef(false)
  const simRef = useRef(false)
  // Phase 13: the zod messages are the translated ones, read through a ref for the same reason.
  const msgRef = useRef(assetSchemaMessages(t))
  msgRef.current = assetSchemaMessages(t)
  const resolver: Resolver<FormValues> = (values, ctx, opts) => {
    const m = msgRef.current
    let schema = buildBaseAssetSchema(m).extend({ custom: buildCustomSchema(fieldsRef.current, m) })
    if (phoneRef.current) {
      schema = schema.extend({
        phone: buildBaseAssetSchema(m).shape.phone.extend({
          imei: z.string().trim().regex(IMEI_RE, m.imei),
        }),
      })
    } else if (!simRef.current) {
      // Non-phone, non-SIM categories keep a manually required Name; phones auto-derive it from
      // Make+Model, SIMs from their phone_number.
      schema = schema.extend({
        name: z.string().trim().min(1, m.nameRequired).max(200),
      })
    }
    return zodResolver(schema)(values, ctx, opts) as ReturnType<Resolver<FormValues>>
  }

  const form = useForm<FormValues>({ resolver, defaultValues: EMPTY })
  const { register, handleSubmit, watch, control, reset, setValue, setError, formState: { errors, isSubmitting } } = form

  // A failed save is never silent: the server names the offending fields in `details`, so map each
  // dotted path onto the matching form control (roomId, phone.imei, custom.<key>, …) and let the
  // banner show the human message.
  const FORM_PATHS = new Set([
    'categoryId', 'name', 'qty', 'condition', 'roomId', 'notes', 'serialNumber',
    'phone.imei', 'phone.make', 'phone.model', 'phone.color', 'phone.storage',
  ])
  const toFormPath = (path: string) =>
    path.startsWith('customFields.') ? `custom.${path.slice('customFields.'.length)}` : path
  useEffect(() => {
    const err = save.error
    if (!save.isError || !(err instanceof ApiError)) return
    for (const [path, message] of Object.entries(err.fieldErrors)) {
      const target = toFormPath(path)
      if (FORM_PATHS.has(target) || target.startsWith('custom.')) {
        setError(target as Parameters<typeof setError>[0], { type: 'server', message })
      }
    }
  }, [save.isError, save.error, setError])

  const categoryId = watch('categoryId')
  const fieldsQ = useCategoryFields(categoryId || undefined)
  const fields = useMemo(() => fieldsQ.data ?? [], [fieldsQ.data])
  fieldsRef.current = fields
  const selectedCat = categories.data?.find((c) => c.id === categoryId)
  const isPhone = isPhoneCategory(selectedCat, categories.data?.find((c) => c.id === selectedCat?.parentId))
  phoneRef.current = isPhone
  // A SIM card category hides the generic fields; only its custom columns (phone_number, carrier, plan, status) show.
  const isSim = !!selectedCat && /sim/i.test(selectedCat.name)
  simRef.current = isSim

  // Populate when editing (after both asset + its field definitions are known).
  const loadedFor = useRef<string | null>(null)
  useEffect(() => {
    const a = existing.data?.asset
    if (!editing || !a || !fieldsQ.data || fieldsQ.isFetching || a.categoryId !== categoryId) return
    if (loadedFor.current === a.id + a.updatedAt) return
    loadedFor.current = a.id + a.updatedAt
    reset({
      name: a.name, categoryId: a.categoryId, serialNumber: a.serialNumber ?? '',
      phone: {
        imei: a.phone?.imei ?? '', make: a.phone?.make ?? '', model: a.phone?.model ?? '', color: a.phone?.color ?? '', storage: a.phone?.storage ?? '',
      },
      qty: String(a.qty), condition: a.condition, roomId: a.roomId ?? '', notes: a.notes ?? '', custom: customToForm(fieldsQ.data, a.customFields),
    })
  }, [editing, existing.data, fieldsQ.data, fieldsQ.isFetching, categoryId, reset])

  // When editing, seed the category first so its fields load.
  useEffect(() => {
    const a = existing.data?.asset
    if (editing && a && !categoryId) setValue('categoryId', a.categoryId)
  }, [editing, existing.data, categoryId, setValue])

  // New asset: when the category changes, reset the custom values to blank defaults for its fields.
  useEffect(() => {
    if (editing || !fieldsQ.data) return
    setValue('custom', customToForm(fieldsQ.data), { shouldDirty: false })
  }, [editing, fieldsQ.data, setValue])

  // --- Image upload for new assets -----------------------------------------
  // Images can only be attached to a real record, so the flow is: save the asset
  // first, then upload the picked files to the new asset (the same
  // /assets/:id/photos endpoint the asset detail page uses). The user is only
  // navigated to the detail page once all photos have landed.
  const [files, setFiles] = useState<File[]>([])
  const [uploading, setUploading] = useState(false)
  const [uploadError, setUploadError] = useState<unknown>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)

  const removeFile = (index: number) => {
    setFiles((prev) => prev.filter((_, i) => i !== index))
  }

  const handleFiles = (list: FileList | null) => {
    if (!list) return
    const picked = Array.from(list)
    if (!picked.length) return
    const bad = picked.find((f) => !ACCEPT.split(',').includes(f.type))
    if (bad) {
      setUploadError(t('form.uploadNotImage', { name: bad.name }))
      return
    }
    const big = picked.find((f) => f.size > MAX_MB * 1024 * 1024)
    if (big) {
      setUploadError(t('form.uploadTooLarge', { name: big.name, max: MAX_MB }))
      return
    }
    setUploadError(null)
    setFiles((prev) => [...prev, ...picked])
  }

  const makePhotoForm = (fileList: File[], type: string): FormData => {
    const form = new FormData()
    form.append('type', type)
    fileList.forEach((f) => form.append('photos', f))
    return form
  }

  const uploadPhotosToAsset = async (assetId: string, fileList: File[]): Promise<void> => {
    const CHUNK = 10 // server multer limit is 10 files per request
    for (let i = 0; i < fileList.length; i += CHUNK) {
      const chunk = fileList.slice(i, i + CHUNK)
      await api.upload<Record<string, unknown>>(`/assets/${assetId}/photos`, makePhotoForm(chunk, 'GENERAL'))
    }
  }

  const onSubmit = handleSubmit(async (v) => {
    const blank = (s: string) => s.trim() || null
    const phone = isPhone
      ? {
          imei: v.phone.imei.trim(),
          make: blank(v.phone.make), model: blank(v.phone.model), color: blank(v.phone.color), storage: blank(v.phone.storage),
        }
      : undefined
    // Phones auto-derive their Name from Make + Model (fall back to 'Phone' when both are blank,
    // so the server's min(1) is always satisfied). SIMs derive it from their phone_number.
    // Non-phones keep the manual required Name.
    const name = isPhone
      ? [v.phone.make?.trim(), v.phone.model?.trim()].filter(Boolean).join(' ') || 'Phone'
      : isSim
        ? `SIM ${String(v.custom.phone_number ?? '').trim() || 'card'}`
        : v.name.trim()
    let asset: { id: string }
    try {
      asset = await save.mutateAsync({
        name,
        // The server allows re-categorising via PATCH, but this UI locks the category once created.
        ...(editing ? {} : { categoryId: v.categoryId }),
        serialNumber: v.serialNumber?.trim() || null,
        // SIMs hide the generic fields, so send safe defaults (qty 1, NEW condition).
        qty: isSim ? 1 : Number(v.qty),
        condition: isSim ? 'NEW' : v.condition,
        roomId: v.roomId || null,
        notes: v.notes?.trim() || null,
        customFields: customToPayload(fields, v.custom),
        ...(phone && { phone }),
      })
    } catch {
      // The banner above renders `save.error` (message + field details); stay on the form so the
      // operator can fix it. Never pretend the save happened.
      return
    }
    setUploading(true)
    try {
      await uploadPhotosToAsset(asset.id, files)
      setFiles([])
      nav(`/assets/${asset.id}`)
    } catch (err) {
      // Leave the saved asset in place (it still exists and can be completed from its detail
      // page) and surface the error clearly instead of deleting it.
      setUploadError((err as Error).message ?? t('form.uploadFailed'))
    } finally {
      setUploading(false)
    }
  })
  // --------------------------------------------------------------------------

  if (editing && existing.isLoading) return <Spinner label={t('common:loading')} />
  if (editing && existing.isError) return <AssetError error={existing.error} onRetry={() => existing.refetch()} />

  const customErrors = (errors.custom ?? {}) as Record<string, { message?: string }>
  /** Message for a top-level field, whether it came from the schema or from a server `details` path. */
  const fieldErr = (name: 'categoryId' | 'name' | 'qty' | 'condition' | 'roomId' | 'notes' | 'serialNumber') =>
    (errors[name] as { message?: string } | undefined)?.message

  return (
    <>
      <Link to={editing ? `/assets/${id}` : '/assets'} className="mb-3 inline-flex items-center gap-1 text-sm text-slate-500 hover:text-slate-800">
        <ArrowLeft className="h-4 w-4 rtl:rotate-180" /> {t('common:back')}
      </Link>
      <PageHeader
        title={editing ? t('form.titleEdit') : t('form.titleNew')}
        subtitle={editing ? existing.data?.asset.code : t('form.subtitleNew')}
      />

      <form onSubmit={onSubmit} noValidate className="space-y-6">
        {save.isError && (
          <ApiErrorBanner
            error={save.error}
            onDismiss={() => save.reset()}
            title={editing ? t('form.errorSaveEdit') : t('form.errorSaveNew')}
          />
        )}

        <section className="card p-5">
          <h2 className="mb-4 text-sm font-semibold text-slate-900">{t('form.sectionGeneral')}</h2>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label={t('form.fieldCategory')} required error={errors.categoryId?.message}>
              <Controller control={control} name="categoryId" render={({ field }) => (
                <SearchableSelect
                  ariaLabel={t('form.fieldCategory')}
                  options={(categories.data ?? []).filter((c) => c.isActive && (c.kind === 'physical' || c.id === (existing.data?.asset.categoryId ?? categoryId))).map((c) => ({ value: c.id, label: `${c.parentId ? '— ' : ''}${c.name}` }))}
                  value={field.value ?? ''}
                  onChange={field.onChange}
                  disabled={editing}
                  placeholder={t('list.categoriesPlaceholder')}
                  selectPlaceholder={t('form.selectCategoryPlaceholder')}
                  notFound={t('common:notFound')}
                />
              )} />
            </Field>
            {isSim ? (
              <p className="text-sm text-slate-500">{t('form.simNote')}</p>
            ) : isPhone ? (
              <p className="text-sm text-slate-500">{t('form.phoneNameNote')}</p>
            ) : (
              <Field label={t('form.fieldName')} required error={errors.name?.message}>
                <Input invalid={!!errors.name} placeholder={t('form.namePlaceholder')} {...register('name')} />
              </Field>
            )}
            {!isSim && (
              <>
                <Field label={t('form.fieldSerial')} error={errors.serialNumber?.message}>
                  <Input dir="ltr" {...register('serialNumber')} />
                </Field>
                <Field label={t('common:condition')} required error={errors.condition?.message}>
                  <Select {...register('condition')}>
                    {CONDITIONS.map((c) => <option key={c} value={c}>{enumLabel(t, 'condition', c)}</option>)}
                  </Select>
                </Field>
                <Field label={t('form.fieldQuantity')} required hint={t('form.quantityHint')} error={errors.qty?.message}>
                  <Input type="number" min={0} invalid={!!errors.qty} {...register('qty')} />
                </Field>
                <Field label={t('form.fieldRoom')} error={fieldErr('roomId')}>
                  {rooms.isLoading ? (
                    <p className="text-sm text-slate-500">{t('form.roomsLoading')}</p>
                  ) : roomsUnavailable ? (
                    <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/15 dark:text-amber-200">
                      {rooms.isError
                        ? t('form.roomsError')
                        : t('form.roomsEmpty')}{' '}
                      {t('form.roomOptional')}{' '}
                      <Link to="/rooms" className="font-medium underline hover:no-underline">{t('form.manageRooms')}</Link>
                    </div>
                  ) : (
                    <Controller control={control} name="roomId" render={({ field }) => (
                      <SearchableSelect
                        ariaLabel={t('form.fieldRoom')}
                        options={(rooms.data ?? []).map((r) => ({ value: r.id, label: r.code }))}
                        value={field.value ?? ''}
                        onChange={field.onChange}
                        placeholder={t('form.roomsPlaceholder')}
                        selectPlaceholder={t('form.roomNone')}
                        notFound={t('common:notFound')}
                      />
                    )} />
                  )}
                </Field>
                <Field label={t('form.fieldNotes')} className="sm:col-span-2" error={errors.notes?.message}>
                  <Textarea {...register('notes')} />
                </Field>
              </>
            )}
          </div>
        </section>

        {!editing && (
          <section className="card p-5">
            <h2 className="mb-1 text-sm font-semibold text-slate-900">{t('form.sectionPhotos')}</h2>
            {uploading ? (
              <div className="flex items-center gap-2 text-sm text-slate-600">
                <Loader2 className="h-4 w-4 animate-spin" /> {t('form.uploading')}
              </div>
            ) : files.length > 0 ? (
              <div className="space-y-3">
                <div className="flex flex-wrap gap-3">
                  {files.map((f, i) => (
                    <div
                      key={i}
                      className="relative h-16 w-16 overflow-hidden rounded-lg border border-slate-200"
                    >
                      <img
                        src={URL.createObjectURL(f)}
                        alt={f.name}
                        className="h-full w-full object-cover"
                      />
                      <button
                        type="button"
                        onClick={() => removeFile(i)}
                        className="absolute end-0.5 bottom-0.5 rounded-sm p-0.5 text-slate-400 hover:text-red-600 hover:bg-red-50 dark:hover:text-red-400 dark:hover:bg-red-500/15"
                        aria-label={t('form.removePhotoAria', { name: f.name })}
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
                <p className="text-xs text-slate-500">
                  {t('form.photosSelected', { count: files.length })}
                </p>
              </div>
            ) : (
              <div className="flex items-center gap-3">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept={ACCEPT}
                  multiple
                  className="hidden"
                  onChange={(e) => handleFiles(e.target.files)}
                />
                <Button size="sm" variant="secondary" onClick={() => fileInputRef.current?.click()}>
                  <Camera className="h-4 w-4" /> {t('form.addPhotos')}
                </Button>
              </div>
            )}
            {!!uploadError && <ApiErrorBanner className="mt-2 px-3 py-2 text-xs" error={uploadError} onDismiss={() => setUploadError(null)} />}
          </section>
        )}

        {isPhone && (
          <section className="card p-5">
            <h2 className="mb-1 text-sm font-semibold text-slate-900">{t('form.sectionPhone')}</h2>
            <p className="mb-4 text-xs text-slate-500">{t('form.phoneHint')}</p>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label={t('form.imei')} required hint={t('form.imeiHint')} error={errors.phone?.imei?.message}>
                <Input inputMode="numeric" maxLength={17} invalid={!!errors.phone?.imei} dir="ltr" {...register('phone.imei')} />
              </Field>
              <Field label={t('form.make')}><Input placeholder={t('form.makePlaceholder')} {...register('phone.make')} /></Field>
              <Field label={t('form.model')}><Input placeholder={t('form.modelPlaceholder')} {...register('phone.model')} /></Field>
              <Field label={t('form.color')}><Input {...register('phone.color')} /></Field>
              <Field label={t('form.storage')}><Input placeholder={t('form.storagePlaceholder')} {...register('phone.storage')} /></Field>
            </div>
          </section>
        )}

        {categoryId && (
          <section className="card p-5">
            <h2 className="mb-1 text-sm font-semibold text-slate-900">{t('form.sectionCategoryDetails')}</h2>
            <p className="mb-4 text-xs text-slate-500">{t('form.categoryDetailsHint')}</p>
            {fieldsQ.isLoading ? <Spinner label={t('form.loadingFields')} /> : fieldsQ.isError ? <AssetError bare error={fieldsQ.error} onRetry={() => fieldsQ.refetch()} /> : fields.length === 0 ? (
              <p className="text-sm text-slate-500">{t('form.noCustomColumns')}</p>
            ) : (
              <div className="grid gap-4 sm:grid-cols-2">
                {fields.map((f) => (
                  <div key={f.id} className={f.type === 'textarea' ? 'sm:col-span-2' : undefined}>
                    <DynamicField f={f} control={control} error={customErrors[f.key]?.message} />
                  </div>
                ))}
              </div>
            )}
          </section>
        )}

        <div className="flex justify-end gap-2">
          <Link to={editing ? `/assets/${id}` : '/assets'}><Button type="button" variant="secondary">{t('common:cancel')}</Button></Link>
          <Button type="submit" loading={isSubmitting || save.isPending}>{editing ? t('form.saveChanges') : t('form.createAsset')}</Button>
        </div>
      </form>
    </>
  )
}
