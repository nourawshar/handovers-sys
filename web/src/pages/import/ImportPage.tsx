import { useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import {
  AlertTriangle, CheckCircle2, Download, FileSpreadsheet, FileUp, Info, Loader2, RefreshCw, ShieldAlert,
} from 'lucide-react'
import {
  useCategories, useCategoryFields, useImportApply, useImportPreview, useImportTemplateDownload,
} from '@/api/hooks'
import type {
  CategoryField, ImportApplyResult, ImportPreview, ImportPreviewRow, ImportRowError, ImportType,
} from '@/api/types'
import { ApiError, errorText, fieldErrorText } from '@/api/client'
import { useAuthStore } from '@/store/auth'
import { cn, fmtDate, fmtNum } from '@/lib/utils'
import { Badge, Button, Field, PageHeader, Select, TableWrap, Tabs } from '@/components/ui'

/**
 * Phase 14 FE-X — Settings → Import from Excel.
 *
 * Two sheets (assets, employees), same shape: download the template for the current language, fill it,
 * upload it, look at every row, then create the valid ones. Invariants this screen keeps:
 *  - the template is a real download (`GET` → blob → object URL → `<a download>`), named by the server;
 *  - the category comes first for assets — it decides the custom columns of the template;
 *  - nothing is written by the preview: every row shows what would be created, and a row the server
 *    refused keeps its red cell naming the column and the server's own message;
 *  - the chosen file lives in component state, so an error never clears the picker (check it again);
 *  - every string comes from `t()` (namespace `import`, en/tr/ar).
 */

/** Base columns per sheet: the internal key doubles as the display order. */
const BASE_COLUMN_KEYS: Record<ImportType, readonly string[]> = {
  assets: ['name', 'serialNumber', 'imei', 'condition', 'quantity', 'room', 'notes'],
  employees: ['fullName', 'department', 'room', 'phoneContact', 'internalEmail', 'status', 'notes'],
}

/** Where the long "what this column means" sentences live. */
const TEMPLATE_TEXT_NS: Record<ImportType, string> = {
  assets: 'template.assetColumns',
  employees: 'template.employeeColumns',
}

/**
 * Header text → internal column key, mirroring `ASSET_COLUMNS`/`EMPLOYEE_COLUMNS` in
 * `server/src/services/import.service.js`. A row error names its column by the header TEXT of the sheet
 * (which can be written in any of the three languages), so the preview table needs the same aliases to
 * paint the right cell red. An unrecognised name falls into the "other errors" cell — never dropped.
 */
const HEADER_ALIASES: Record<ImportType, Record<string, readonly string[]>> = {
  assets: {
    name: ['name', 'Name', 'Ad', 'الاسم'],
    serialNumber: ['serialNumber', 'Serial number', 'Seri numarası', 'الرقم التسلسلي'],
    imei: ['imei', 'IMEI'],
    condition: ['condition', 'Condition', 'Kondisyon', 'الحالة الفنية'],
    quantity: ['quantity', 'Quantity', 'Adet', 'الكمية'],
    room: ['room', 'Room', 'Oda', 'الغرفة'],
    notes: ['notes', 'Notes', 'Notlar', 'ملاحظات'],
    code: ['code', 'Code', 'Kod', 'الرمز'],
  },
  employees: {
    fullName: ['fullName', 'Full name', 'Ad soyad', 'الاسم الكامل'],
    department: ['department', 'Department', 'Departman', 'القسم'],
    room: ['room', 'Room', 'Oda', 'الغرفة'],
    phoneContact: ['phoneContact', 'Phone', 'Telefon', 'الهاتف'],
    internalEmail: ['internalEmail', 'Internal email', 'Kurum içi e-posta', 'البريد الإلكتروني الداخلي'],
    status: ['status', 'Status', 'Durum', 'الحالة'],
    notes: ['notes', 'Notes', 'Notlar', 'ملاحظات'],
  },
}

/** The server's own comparison key: case-insensitive, collapsed spaces, trailing `*` removed. */
const normalizeHeader = (value: string) =>
  value.replace(/\*+\s*$/, '').replace(/\s+/g, ' ').trim().toLowerCase()

/** Bytes → "12 KB". Digits stay Latin in every language (`fmtNum`). */
function fmtBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return `${fmtNum(bytes)} B`
  const kb = bytes / 1024
  if (kb < 1024) return `${fmtNum(Math.round(kb * 10) / 10)} KB`
  return `${fmtNum(Math.round((kb / 1024) * 10) / 10)} MB`
}

/** Which displayed column an error belongs to, or `null` when the sheet named a header we do not show. */
function columnKeyFor(type: ImportType, header: string, fields: CategoryField[]): string | null {
  const n = normalizeHeader(header)
  for (const [key, names] of Object.entries(HEADER_ALIASES[type])) {
    if (names.some((name) => normalizeHeader(name) === n)) return key
  }
  const field = fields.find((f) => normalizeHeader(f.label) === n || normalizeHeader(f.key) === n)
  return field ? `cf:${field.id}` : null
}

interface GroupedErrors {
  byKey: Map<string, ImportRowError[]>
  other: ImportRowError[]
}

/**
 * The preview table: row number, the parsed values, and — for a row the server refused — a red cell on
 * the offending column carrying the server's message as-is.
 */
function PreviewTable({ type, preview, fields }: { type: ImportType; preview: ImportPreview; fields: CategoryField[] }) {
  const { t } = useTranslation(['import', 'common'])
  const isAssets = type === 'assets'

  const columns = useMemo(
    () => [
      ...BASE_COLUMN_KEYS[type].map((key) => ({ key, label: t(`columns.${type}.${key}`), field: null as CategoryField | null })),
      ...(isAssets ? fields.map((f) => ({ key: `cf:${f.id}`, label: f.label, field: f })) : []),
    ],
    [type, isAssets, fields, t],
  )

  const grouped = useMemo(() => {
    const out = new Map<number, GroupedErrors>()
    for (const row of preview.rows) {
      const byKey = new Map<string, ImportRowError[]>()
      const other: ImportRowError[] = []
      for (const error of row.errors) {
        const key = columnKeyFor(type, error.column, fields)
        if (key && columns.some((c) => c.key === key)) byKey.set(key, [...(byKey.get(key) ?? []), error])
        else other.push(error)
      }
      out.set(row.row, { byKey, other })
    }
    return out
  }, [preview.rows, type, fields, columns])

  const hasOther = preview.rows.some((row) => (grouped.get(row.row)?.other.length ?? 0) > 0)

  const show = (value: unknown): string => {
    if (value === null || value === undefined || value === '') return t('preview.empty')
    if (typeof value === 'boolean') return value ? 'true' : 'false'
    return String(value)
  }

  /** Custom fields are keyed by the field's own `key` inside `values.customFields`. */
  const valueOf = (row: ImportPreviewRow, key: string, field: CategoryField | null): unknown => {
    if (!key.startsWith('cf:')) return row.values[key]
    const custom = row.values.customFields
    if (!field || !custom || typeof custom !== 'object') return undefined
    return (custom as Record<string, unknown>)[field.key]
  }

  return (
    <TableWrap>
      <thead className="bg-slate-50">
        <tr>
          <th className="th whitespace-nowrap">{t('preview.row')}</th>
          {columns.map((c) => <th key={c.key} className="th whitespace-nowrap">{c.label}</th>)}
          {hasOther && <th className="th whitespace-nowrap">{t('preview.otherErrors')}</th>}
          <th className="th whitespace-nowrap">{t('preview.action')}</th>
        </tr>
      </thead>
      <tbody className="divide-y divide-slate-100 bg-white">
        {preview.rows.map((row) => {
          const errors: GroupedErrors = grouped.get(row.row) ?? { byKey: new Map<string, ImportRowError[]>(), other: [] }
          return (
            <tr key={row.row}>
              <td className="td text-xs font-semibold text-slate-500" dir="ltr">{fmtNum(row.row)}</td>
              {columns.map((c) => {
                const cellErrors = errors.byKey.get(c.key) ?? []
                const value = valueOf(row, c.key, c.field)
                const empty = value === null || value === undefined || value === ''
                return (
                  <td key={c.key} className={cn('td align-top', cellErrors.length > 0 && 'bg-red-50 dark:bg-red-500/15')}>
                    <span
                      className={cn('block max-w-[16rem] truncate', empty ? 'text-slate-400' : 'text-slate-800')}
                      title={show(value)}
                      dir="auto"
                    >
                      {show(value)}
                    </span>
                    {cellErrors.map((error, i) => (
                      <span key={i} className="mt-0.5 block text-xs font-medium text-red-700 dark:text-red-300">{errorText(error, t)}</span>
                    ))}
                  </td>
                )
              })}
              {hasOther && (
                <td className={cn('td align-top', errors.other.length > 0 && 'bg-red-50 dark:bg-red-500/15')}>
                  {errors.other.map((error, i) => (
                    <span key={i} className="mt-0.5 block text-xs font-medium text-red-700 dark:text-red-300">
                      <span className="font-semibold" dir="auto">{error.column}: </span>{errorText(error, t)}
                    </span>
                  ))}
                </td>
              )}
              <td className="td whitespace-nowrap align-top">
                <Badge tone={row.action === 'create' ? 'green' : 'red'}>
                  {row.action === 'create' ? t('preview.create') : t('preview.error')}
                </Badge>
              </td>
            </tr>
          )
        })}
      </tbody>
    </TableWrap>
  )
}

/** One sheet: template → upload → preview → import → result. */
function ImportSection({ type }: { type: ImportType }) {
  const { t, i18n } = useTranslation(['import', 'common'])
  const isAssets = type === 'assets'
  const categories = useCategories()
  const templateDownload = useImportTemplateDownload()
  const previewMutation = useImportPreview()
  const applyMutation = useImportApply()
  const fileInput = useRef<HTMLInputElement>(null)

  const [categoryId, setCategoryId] = useState('')
  const [file, setFile] = useState<File | null>(null)
  const [preview, setPreview] = useState<ImportPreview | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [applied, setApplied] = useState<{ result: ImportApplyResult; name: string; at: string } | null>(null)
  const [templateFile, setTemplateFile] = useState<{ filename: string; size: number } | null>(null)
  const [categoryError, setCategoryError] = useState<string | null>(null)
  const [fileError, setFileError] = useState<string | null>(null)
  const [templateError, setTemplateError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  // The column set follows the FILE (the category it was checked against), not the picker below.
  const previewFields = useCategoryFields(isAssets ? preview?.category?.id : undefined)
  const templateFields = useCategoryFields(isAssets ? categoryId || undefined : undefined)

  /** The template's language: the header row and the readme sheet follow the UI. */
  const lang = (i18n.language || 'en').slice(0, 2)

  const categoryOptions = useMemo(
    () => (categories.data ?? []).filter((c) => c.isActive && c.kind !== 'account'),
    [categories.data],
  )
  const selectedCategory = categoryOptions.find((c) => c.id === categoryId) ?? null
  const fields = isAssets ? previewFields.data ?? [] : []

  const describe = (err: unknown, fallback: string): string => {
    if (err instanceof ApiError) {
      if (err.hasFieldErrors) return err.fieldInfos.map((f) => fieldErrorText(f, t)).join(' · ')
      return errorText(err, t)
    }
    return err ? errorText(err, t) : fallback
  }

  const downloadTemplate = async () => {
    setTemplateError(null)
    setCategoryError(null)
    if (isAssets && !categoryId) { setCategoryError(t('template.categoryRequired')); return }
    try {
      const downloaded = await templateDownload.mutateAsync({
        type,
        categoryId: isAssets ? categoryId : undefined,
        lang,
      })
      setTemplateFile({ filename: downloaded.filename, size: downloaded.size })
    } catch (err) {
      setTemplateFile(null)
      setTemplateError(describe(err, t('template.failed')))
    }
  }

  const chooseFile = (picked: File | null) => {
    setFile(picked)
    setFileError(null)
    setError(null)
    setPreview(null)
    setApplied(null)
    setConfirming(false)
  }

  /** The category is part of the check: switching it invalidates the rows already on screen. */
  const chooseCategory = (nextId: string) => {
    setCategoryId(nextId)
    setCategoryError(null)
    setError(null)
    if (preview || applied) {
      setPreview(null)
      setApplied(null)
      setConfirming(false)
      setError(t('upload.checkAgain'))
    }
  }

  const runPreview = async () => {
    setError(null)
    setFileError(null)
    if (!file) { setFileError(t('upload.errorNoFile')); return }
    if (isAssets && !categoryId) { setError(t('template.categoryRequired')); return }
    try {
      const next = await previewMutation.mutateAsync({ file, type, categoryId: isAssets ? categoryId : undefined })
      setPreview(next)
      setConfirming(false)
      setApplied(null)
    } catch (err) {
      // The chosen file stays in state: the owner fixes it and presses "Check the file" again.
      setPreview(null)
      setError(describe(err, t('preview.failed')))
    }
  }

  const runApply = async () => {
    if (!file) return
    setError(null)
    try {
      const result = await applyMutation.mutateAsync({
        file,
        type,
        categoryId: preview?.category?.id ?? (isAssets ? categoryId : undefined),
      })
      setApplied({ result, name: file.name, at: new Date().toISOString() })
      setPreview(null)
      setConfirming(false)
    } catch (err) {
      // Keep file + preview on screen so the owner can retry without picking the file again.
      setConfirming(false)
      setError(describe(err, t('preview.applyFailed')))
    }
  }

  const reset = () => {
    setFile(null)
    setPreview(null)
    setApplied(null)
    setConfirming(false)
    setError(null)
    setFileError(null)
    if (fileInput.current) fileInput.current.value = ''
  }

  const busyDownload = templateDownload.isPending
  const busyPreview = previewMutation.isPending
  const busyApply = applyMutation.isPending
  const willCreate = preview?.summary.willCreate ?? 0
  const listPath = isAssets ? '/assets' : '/employees'

  return (
    <>
      {/* ── 1. Template ─────────────────────────────────────────────────── */}
      <section className="card">
        <header className="flex items-start gap-3 border-b border-slate-200 px-5 py-4">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-brand-50 text-brand-700">
            <Download className="h-4 w-4" />
          </span>
          <div className="min-w-0">
            <h2 className="text-base font-semibold text-slate-900">{t('template.title')}</h2>
            <p className="mt-0.5 text-sm text-slate-500">{t('template.subtitle')}</p>
          </div>
        </header>

        <div className="space-y-4 px-5 py-4">
          {isAssets && (
            <Field
              label={t('template.category')}
              hint={t('template.categoryHint')}
              error={categoryError ?? undefined}
              required
            >
              <Select
                value={categoryId}
                onChange={(e) => chooseCategory(e.target.value)}
                aria-label={t('template.category')}
                invalid={!!categoryError}
                disabled={busyDownload}
              >
                <option value="">{t('template.categoryPlaceholder')}</option>
                {categoryOptions.map((category) => (
                  <option key={category.id} value={category.id}>
                    {category.codePrefix ? `${category.name} (${category.codePrefix})` : category.name}
                  </option>
                ))}
              </Select>
            </Field>
          )}

          {isAssets && (categories.data ?? []).length === 0 && (
            <p className="text-xs text-slate-500">{t('template.noCategories')}</p>
          )}

          <div className="flex flex-wrap items-center gap-3">
            <Button
              onClick={downloadTemplate}
              loading={busyDownload}
              disabled={busyDownload || busyPreview || busyApply || (isAssets && !categoryId)}
            >
              <Download className="h-4 w-4" /> {t('template.download')}
            </Button>
            {busyDownload && (
              <span className="flex items-center gap-2 text-xs text-slate-500">
                <Loader2 className="h-3.5 w-3.5 animate-spin" /> {t('template.downloading')}
              </span>
            )}
            {!busyDownload && templateFile && (
              <span className="flex items-center gap-1.5 text-xs font-medium text-emerald-700 dark:text-emerald-300">
                <CheckCircle2 className="h-3.5 w-3.5" />
                {t('template.downloaded', { name: templateFile.filename, size: fmtBytes(templateFile.size) })}
              </span>
            )}
          </div>

          {templateError && (
            <p className="flex items-start gap-2 rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700 dark:bg-red-500/15 dark:text-red-300">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" /> {templateError}
            </p>
          )}

          <div className="rounded-lg border border-slate-200 p-3">
            <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-slate-500">{t('template.columnsTitle')}</p>
            <ul className="list-disc space-y-1 ps-5 text-sm text-slate-600">
              {BASE_COLUMN_KEYS[type].map((key) => (
                <li key={key}>{t(`${TEMPLATE_TEXT_NS[type]}.${key}`)}</li>
              ))}
              {isAssets && <li>{t('template.assetColumns.custom')}</li>}
            </ul>

            {isAssets && categoryId && (
              <div className="mt-3 border-t border-slate-100 pt-3 dark:border-slate-700">
                <p className="mb-1.5 text-xs font-medium text-slate-600">
                  {t('template.customFieldsTitle', { category: selectedCategory?.name ?? '—' })}
                </p>
                {(templateFields.data ?? []).length === 0 ? (
                  <p className="text-xs text-slate-500">{t('template.noCustomFields')}</p>
                ) : (
                  <div className="flex flex-wrap gap-1.5">
                    {(templateFields.data ?? []).map((field) => (
                      <Badge key={field.id} tone={field.required ? 'blue' : 'slate'}>
                        {field.label}{field.required ? ' *' : ''}
                      </Badge>
                    ))}
                  </div>
                )}
              </div>
            )}

            <p className="mt-3 flex items-start gap-2 rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-600">
              <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" /> {t('template.readmeHint')}
            </p>
          </div>
        </div>
      </section>

      {/* ── 2. Upload + preview + import, or the result ──────────────────── */}
      <section className="card">
        <header className="flex items-start gap-3 border-b border-slate-200 px-5 py-4">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-brand-50 text-brand-700">
            {applied ? <CheckCircle2 className="h-4 w-4" /> : <FileUp className="h-4 w-4" />}
          </span>
          <div className="min-w-0">
            <h2 className="text-base font-semibold text-slate-900">
              {applied ? t('result.title') : t('upload.title')}
            </h2>
            <p className="mt-0.5 text-sm text-slate-500">
              {applied
                ? t('result.subtitle', { name: applied.name, date: fmtDate(applied.at, true) })
                : t('upload.subtitle')}
            </p>
          </div>
        </header>

        {applied ? (
          <div className="space-y-4 px-5 py-4">
            <div className="grid grid-cols-3 gap-2">
              {([
                ['result.created', applied.result.created, 'text-emerald-700 dark:text-emerald-300'],
                ['result.skipped', applied.result.skipped, 'text-slate-700'],
                ['result.errors', applied.result.errors.length, 'text-red-700 dark:text-red-300'],
              ] as const).map(([key, value, tone]) => (
                <div key={key} className="rounded-lg border border-slate-200 px-3 py-2">
                  <p className={cn('text-lg font-semibold', tone)}>{fmtNum(value)}</p>
                  <p className="text-xs text-slate-500">{t(key)}</p>
                </div>
              ))}
            </div>

            {applied.result.errors.length === 0 ? (
              <p className="flex items-center gap-2 text-sm text-emerald-800 dark:text-emerald-300">
                <CheckCircle2 className="h-4 w-4" /> {t('result.allGood')}
              </p>
            ) : (
              <div>
                <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-slate-500">{t('result.errorsTitle')}</p>
                <TableWrap>
                  <thead className="bg-slate-50">
                    <tr>
                      <th className="th">{t('preview.row')}</th>
                      <th className="th">{t('result.column')}</th>
                      <th className="th">{t('result.message')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 bg-white">
                    {applied.result.errors.map((rowError) => (
                      <tr key={rowError.row}>
                        <td className="td text-xs font-semibold text-slate-500" dir="ltr">{fmtNum(rowError.row)}</td>
                        <td className="td text-sm text-slate-800">
                          {rowError.errors.map((e) => <div key={e.column} dir="auto">{e.column}</div>)}
                        </td>
                        <td className="td text-xs text-red-700 dark:text-red-300">
                          {rowError.errors.map((e) => <div key={`${e.column}:${e.message}`}>{errorText(e, t)}</div>)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </TableWrap>
              </div>
            )}

            <div className="flex flex-wrap items-center gap-3 border-t border-slate-200 pt-3">
              <Button variant="secondary" onClick={reset} disabled={busyApply}>
                <RefreshCw className="h-4 w-4" /> {t('result.again')}
              </Button>
              <Link to={listPath} className="text-sm font-medium text-brand-700 hover:underline">
                {t('result.viewList', { type: t(`result.${type}`) })}
              </Link>
            </div>
          </div>
        ) : (
          <>
            <div className="px-5 py-4">
              <Field label={t('upload.file')} hint={t('upload.fileHint')} error={fileError ?? undefined}>
                <input
                  ref={fileInput}
                  type="file"
                  accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                  className="sr-only"
                  onChange={(e) => chooseFile(e.target.files?.[0] ?? null)}
                />
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    variant="secondary"
                    onClick={() => fileInput.current?.click()}
                    disabled={busyPreview || busyApply}
                  >
                    <FileSpreadsheet className="h-4 w-4" /> {file ? t('upload.changeFile') : t('upload.chooseFile')}
                  </Button>
                  <span className="text-xs text-slate-500">
                    {file
                      ? <><span dir="ltr" className="font-medium text-slate-800">{file.name}</span> · {fmtBytes(file.size)}</>
                      : t('upload.noFile')}
                  </span>
                </div>
              </Field>
            </div>

            <div className="flex flex-wrap items-center gap-3 border-t border-slate-200 px-5 py-4">
              <Button onClick={runPreview} loading={busyPreview} disabled={busyPreview || busyApply}>
                <FileSpreadsheet className="h-4 w-4" /> {t('upload.check')}
              </Button>
              {busyPreview && (
                <span className="flex items-center gap-2 text-xs text-slate-500">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" /> {t('upload.checking')}
                </span>
              )}
              {error && (
                <p className="flex w-full items-start gap-2 rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700 dark:bg-red-500/15 dark:text-red-300">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" /> {error}
                </p>
              )}
            </div>

            {preview && (
              <div className="border-t border-slate-200 px-5 py-4">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone={preview.summary.errors > 0 ? 'amber' : 'green'}>
                    {/* Three plural segments: a sheet of one row must read "1 row read", not "1 rows read". */}
                    {t('preview.rowsRead', { count: preview.summary.rows })} ·{' '}
                    {t('preview.willCreate', { count: preview.summary.willCreate })} ·{' '}
                    {t('preview.withErrors', { count: preview.summary.errors })}
                  </Badge>
                  {preview.category && (
                    <Badge tone="slate">{preview.category.name}</Badge>
                  )}
                  <span className="text-xs text-slate-500" dir="ltr">
                    {preview.fileName} · {fmtBytes(preview.sizeBytes)}
                  </span>
                </div>

                {preview.columns.unknown.length > 0 && (
                  <p className="mt-2 flex items-start gap-2 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:bg-amber-500/15 dark:text-amber-200">
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span dir="auto">
                      {t('upload.unknownHeaders', { columns: preview.columns.unknown.join(', ') })}
                    </span>
                  </p>
                )}

                <div className="mt-3">
                  {preview.rows.length === 0 ? (
                    <p className="text-sm text-slate-600">{t('preview.noRows')}</p>
                  ) : (
                    <PreviewTable type={type} preview={preview} fields={fields} />
                  )}
                </div>

                <div className="mt-4 border-t border-slate-200 pt-4">
                  {confirming ? (
                    <div className="rounded-lg border border-amber-300 bg-amber-50 p-4 dark:border-amber-500/40 dark:bg-amber-500/15">
                      <p className="text-sm font-semibold text-amber-900 dark:text-amber-200">
                        {t('preview.confirmTitle', { count: willCreate })}
                      </p>
                      <p className="mt-1 text-sm text-amber-900/90 dark:text-amber-200">{t('preview.confirmBody', { count: willCreate })}</p>
                      <div className="mt-3 flex flex-wrap items-center gap-2">
                        <Button onClick={runApply} loading={busyApply} disabled={busyApply}>
                          {t('preview.confirmYes')}
                        </Button>
                        <Button variant="secondary" onClick={() => setConfirming(false)} disabled={busyApply}>
                          {t('preview.confirmNo')}
                        </Button>
                        {busyApply && (
                          <span className="flex items-center gap-2 text-xs text-amber-800 dark:text-amber-300">
                            <Loader2 className="h-3.5 w-3.5 animate-spin" /> {t('preview.importing')}
                          </span>
                        )}
                      </div>
                    </div>
                  ) : (
                    <div className="flex flex-wrap items-center gap-3">
                      <Button
                        onClick={() => setConfirming(true)}
                        disabled={busyPreview || busyApply || willCreate === 0}
                      >
                        <FileUp className="h-4 w-4" /> {t('preview.import', { count: willCreate })}
                      </Button>
                      {willCreate === 0 && preview.rows.length > 0 && (
                        <span className="text-xs text-slate-500">{t('preview.nothingToImport')}</span>
                      )}
                    </div>
                  )}
                </div>
              </div>
            )}
          </>
        )}
      </section>
    </>
  )
}

export default function ImportPage() {
  const { t } = useTranslation(['import', 'common'])
  const user = useAuthStore((s) => s.user)
  const [tab, setTab] = useState<ImportType>('assets')

  if (user?.role !== 'ADMIN') {
    return (
      <>
        <PageHeader title={t('title')} subtitle={t('subtitle')} />
        <div className="card flex items-start gap-3 px-5 py-6">
          <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-amber-600 dark:text-amber-400" />
          <div>
            <p className="text-sm font-semibold text-slate-900">{t('adminOnlyTitle')}</p>
            <p className="mt-1 text-sm text-slate-600">{t('adminOnlyBody')}</p>
          </div>
        </div>
      </>
    )
  }

  return (
    <>
      <PageHeader title={t('title')} subtitle={t('subtitle')} />
      <Tabs<ImportType>
        tabs={[
          { id: 'assets', label: t('tabs.assets') },
          { id: 'employees', label: t('tabs.employees') },
        ]}
        value={tab}
        onChange={setTab}
      />
      {/* The key resets the whole section (file, preview, result) when the sheet changes. */}
      <div className="space-y-6">
        <ImportSection key={tab} type={tab} />
      </div>
    </>
  )
}
