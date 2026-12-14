import { useMemo, useRef, useState } from 'react'
import type { RefObject } from 'react'
import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import {
  AlertTriangle, Check, CheckCircle2, ClipboardList, Copy, Download, FileSpreadsheet, FileUp, Info, Loader2, RefreshCw, ShieldAlert, UploadCloud,
} from 'lucide-react'
import {
  useCategories, useCategoryFields, useHandoverImportApply, useHandoverImportPreview, useImportApply, useImportPreview,
  useImportTemplateDownload,
} from '@/api/hooks'
import type {
  CategoryField, HandoverImportApplyResult, HandoverImportIssue, HandoverImportPreview, HandoverImportRow, HandoverImportStatus,
  ImportApplyResult, ImportMatchedAccount, ImportPreview, ImportPreviewRow, ImportPreviewSummary, ImportRowAction, ImportRowError,
  ImportType, ImportUnknownColumn,
} from '@/api/types'
import { ApiError, errorText, fieldErrorText } from '@/api/client'
import { hasCapability, isAdmin } from '@/lib/permissions'
import { useAuthStore } from '@/store/auth'
import { cn, fmtDate, fmtNum } from '@/lib/utils'
import { Badge, Button, Dialog, Field, PageHeader, Select, TableWrap, Tabs } from '@/components/ui'

/**
 * Phase 14 FE-X — Settings → Import from Excel.
 * Phase 24 FE-24 — the ignored columns are loud, every row says what will happen to it, and the two upsert
 * switches decide whether a row that matches a stored asset refreshes it or is refused.
 * Phase 24 FE-24D — a row that carries no Code/serial/IMEI is flagged (amber, never red: it is still imported),
 * the summary counts those rows before the owner says yes, and the third switch lets such a row match one
 * same-name + same-room asset instead of creating a duplicate.
 *
 * Two sheets (assets, employees), same shape: download the template for the current language, fill it,
 * upload it, look at every row, then write the valid ones. Invariants this screen keeps:
 *  - the template is a real download (`GET` → blob → object URL → `<a download>`), named by the server;
 *  - the category comes first for assets — it decides the custom columns of the template;
 *  - nothing is written by the preview: every row shows what would be created or updated, and a row the
 *    server refused keeps its red cell naming the column and the server's own message;
 *  - a column the importer did not understand is never silently dropped: the preview names it, offers the
 *    server's "did you mean" suggestion and tells the owner exactly which header to rename in the sheet,
 *    and lists the columns that matched nothing separately (`Rate`, `Price`);
 *  - the switches are part of the request, so changing one re-checks the file rather than leaving a stale plan
 *    on screen;
 *  - the chosen file lives in component state, so an error never clears the picker (check it again);
 *  - every string comes from `t()` (namespace `import`, en/tr/ar).
 */

/**
 * The page's tabs: the two record sheets (ADMIN only, the server's `adminOnly` import) and, since
 * Phase 26 FE-26A, the handovers import (ADMIN / MANAGER, `reports:export`).
 */
type ImportTab = ImportType | 'handovers'

/** Base columns per sheet: the internal key doubles as the display order. */
const BASE_COLUMN_KEYS: Record<ImportType, readonly string[]> = {
  assets: ['name', 'serialNumber', 'imei', 'condition', 'quantity', 'room', 'notes'],
  employees: ['fullName', 'department', 'room', 'phoneContact', 'internalEmail', 'status', 'notes'],
  // The accounts template's own header row, in the sheet's order. `password` is listed because the COLUMN is part of
  // the template the owner fills — its value is never read back, and no preview cell ever shows it.
  accounts: ['kind', 'identifier', 'email', 'password', 'subcategory', 'isWhatsAppBackup', 'isActive', 'notes'],
}

/** Where the long "what this column means" sentences live. */
const TEMPLATE_TEXT_NS: Record<ImportType, string> = {
  assets: 'template.assetColumns',
  employees: 'template.employeeColumns',
  accounts: 'template.accountColumns',
}

/**
 * Header text → internal column key, mirroring `ASSET_COLUMNS`/`EMPLOYEE_COLUMNS`/`ACCOUNT_COLUMNS` in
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
  accounts: {
    kind: ['kind', 'Kind', 'Tür', 'النوع', 'Type', 'Account kind', 'Account type', 'Tip', 'Hesap türü', 'Hesap tipi', 'نوع الحساب'],
    identifier: [
      'identifier', 'Identifier', 'Tanımlayıcı', 'المعرّف', 'Login', 'Username', 'User name', 'Account', 'Address', 'Number',
      'Hesap', 'Kullanıcı adı', 'Kullanici adi', 'Giriş', 'Giris', 'اسم المستخدم', 'الحساب',
    ],
    email: ['email', 'Email', 'E-posta', 'البريد الإلكتروني', 'E-mail', 'Mail', 'Eposta', 'E-posta adresi', 'البريد', 'البريد الالكتروني'],
    password: ['password', 'Password', 'Şifre', 'كلمة المرور', 'Pass', 'Parola', 'Sifre', 'كلمة السر', 'الرمز السري'],
    subcategory: ['subcategory', 'Subcategory', 'Alt kategori', 'الفئة الفرعية', 'Sub category', 'Sub-category', 'Alt tür', 'Alt tur'],
    isWhatsAppBackup: [
      'whatsappBackup', 'WhatsApp backup', 'WhatsApp yedeği', 'نسخة واتساب احتياطية', 'WhatsApp backup account',
      'Whatsapp yedek', 'WhatsApp yedek hesabı', 'WhatsApp yedegi', 'WhatsApp', 'نسخة احتياطية واتساب', 'واتساب احتياطي',
    ],
    isActive: ['active', 'Active', 'Aktif', 'نشط', 'Is active', 'Etkin', 'Aktif mi', 'فعال'],
    notes: [
      'notes', 'Notes', 'Notlar', 'ملاحظات', 'Note', 'Not', 'Notu', 'Remark', 'Remarks', 'Comment', 'Comments',
      'Açıklama', 'Aciklama', 'ملاحظة', 'تعليق',
    ],
  },
}

/** The server's own comparison key: case-insensitive, collapsed spaces, trailing `*` removed. */
const normalizeHeader = (value: string) =>
  value.replace(/\*+\s*$/, '').replace(/\s+/g, ' ').trim().toLowerCase()

/**
 * Clipboard with a fallback. The clinic machines reach this app over plain HTTP, where `navigator.clipboard`
 * is absent (it needs a secure context), so a plain "copy this" button would do nothing at all there — a hidden
 * textarea and `execCommand` cover that case. Returns whether the text actually landed on the clipboard.
 */
async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // fall through to the textarea below
  }
  try {
    const area = document.createElement('textarea')
    area.value = text
    area.setAttribute('readonly', '')
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.select()
    const copied = document.execCommand('copy')
    area.remove()
    return copied
  } catch {
    return false
  }
}

/** Bytes → "12 KB". Digits stay Latin in every language (`fmtNum`). */
function fmtBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return `${fmtNum(bytes)} B`
  const kb = bytes / 1024
  if (kb < 1024) return `${fmtNum(Math.round(kb * 10) / 10)} KB`
  return `${fmtNum(Math.round((kb / 1024) * 10) / 10)} MB`
}

/**
 * The one file picker both tabs share (Phase 26 FE-26A: the handovers tab reuses it instead of growing a
 * second, subtly different one): a hidden input, a button, and a drop zone. A dropped or picked file that
 * is not an .xlsx is refused by name here — uploading it would only get the server's own refusal back.
 * The picker never holds the chosen file itself; the section does, so a failed check never loses it.
 */
function FileDrop({
  inputRef, file, onPick, onRefuse, disabled,
}: {
  inputRef: RefObject<HTMLInputElement>
  file: File | null
  onPick: (file: File) => void
  onRefuse: (file: File) => void
  disabled?: boolean
}) {
  const { t } = useTranslation(['import'])
  const [over, setOver] = useState(false)

  const take = (list: FileList | null) => {
    const chosen = list?.[0] ?? null
    if (!chosen) return
    if (!/\.xlsx$/i.test(chosen.name)) { onRefuse(chosen); return }
    onPick(chosen)
  }

  return (
    <div
      onDragOver={(e) => { e.preventDefault(); if (!disabled) setOver(true) }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault()
        setOver(false)
        if (!disabled) take(e.dataTransfer?.files ?? null)
      }}
      className={cn(
        'rounded-lg border border-dashed px-3 py-3 transition-colors',
        over
          ? 'border-brand-500 bg-brand-50/70 dark:border-brand-400 dark:bg-brand-500/10'
          : 'border-slate-300 dark:border-slate-600',
      )}
    >
      <input
        ref={inputRef}
        type="file"
        accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        className="sr-only"
        onChange={(e) => {
          take(e.target.files)
          // Re-picking the SAME file after a fix must fire onChange again; the section keeps the File.
          e.target.value = ''
        }}
      />
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="secondary"
          onClick={() => inputRef.current?.click()}
          disabled={disabled}
        >
          <FileSpreadsheet className="h-4 w-4" /> {file ? t('upload.changeFile') : t('upload.chooseFile')}
        </Button>
        <span className="text-xs text-slate-500">
          {file
            ? <><span dir="ltr" className="font-medium text-slate-800">{file.name}</span> · {fmtBytes(file.size)}</>
            : t('upload.noFile')}
        </span>
      </div>
      <p className="mt-1.5 flex items-center gap-1.5 text-xs text-slate-400">
        <UploadCloud className="h-3.5 w-3.5 shrink-0" /> {t('upload.dropHint')}
      </p>
    </div>
  )
}

/** The server's refusal as one sentence the owner can act on (field errors win over the message). */
function describeApiError(err: unknown, t: (key: string, opts?: Record<string, unknown>) => string, fallback: string): string {
  if (err instanceof ApiError) {
    if (err.hasFieldErrors) return err.fieldInfos.map((f) => fieldErrorText(f, t)).join(' · ')
    return errorText(err, t)
  }
  return err ? errorText(err, t) : fallback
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

/** The badge a preview row carries: what the apply will do with it (Phase 24 §2). */
const ACTION_TONE: Record<ImportRowAction, 'green' | 'blue' | 'violet' | 'red' | 'amber'> = {
  create: 'green',
  update: 'blue',
  error: 'red',
  skipped: 'amber',
}

/** A switch that reads as one: the label plus the one sentence saying what turning it on does. */
function Switch({
  checked, onChange, label, consequence, disabled, disabledHint,
}: {
  checked: boolean
  onChange: (next: boolean) => void
  label: string
  consequence: string
  disabled?: boolean
  disabledHint?: string
}) {
  return (
    <div className={cn('flex items-start gap-3', disabled && 'opacity-60')}>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className={cn(
          'relative mt-0.5 inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors',
          'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-600',
          checked ? 'bg-brand-600' : 'bg-slate-300 dark:bg-slate-600',
          disabled && 'cursor-not-allowed',
        )}
      >
        <span
          className={cn(
            'inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform',
            checked ? 'translate-x-[1.15rem]' : 'translate-x-0.5',
          )}
        />
      </button>
      <div className="min-w-0">
        <p className="text-sm font-medium text-slate-800 dark:text-slate-100">{label}</p>
        <p className="mt-0.5 text-xs leading-relaxed text-slate-500">{disabled && disabledHint ? disabledHint : consequence}</p>
      </div>
    </div>
  )
}

/**
 * The "12 rows read · 12 new · 3 updated · 1 error" line above the table. `skipKey` exists because the accounts
 * sheet skips for two reasons (a repeat inside the file, or a row that changes nothing), so "duplicate rows"
 * would be the wrong word there.
 */
function CountsLine({ summary, skipKey = 'preview.willSkip' }: { summary: ImportPreviewSummary; skipKey?: string }) {
  const { t } = useTranslation(['import'])
  const parts: { text: string; tone: string }[] = [
    { text: t('preview.rowsRead', { count: summary.rows }), tone: 'text-slate-600 dark:text-slate-300' },
    { text: t('preview.willCreate', { count: summary.willCreate }), tone: 'text-emerald-700 dark:text-emerald-300' },
  ]
  // Only worth a chip when there is something to update: "142 new · updates" reads as a broken label.
  if (summary.willUpdate > 0) parts.push({ text: t('preview.willUpdate', { count: summary.willUpdate }), tone: 'text-sky-700 dark:text-sky-300' })
  if (summary.willRestore > 0) parts.push({ text: t('preview.willRestore', { count: summary.willRestore }), tone: 'text-violet-700 dark:text-violet-300' })
  if (summary.skipped > 0) parts.push({ text: t(skipKey, { count: summary.skipped }), tone: 'text-amber-700 dark:text-amber-300' })
  // Phase 24 §4: rows nothing can be matched by — the owner must see this BEFORE importing, because a second
  // import of the same sheet creates them again. Amber, never red: the row is still imported.
  const withoutKey = summary.withoutKey ?? 0
  if (withoutKey > 0) parts.push({ text: t('preview.withoutKey', { count: withoutKey }), tone: 'text-amber-700 dark:text-amber-300' })
  if (summary.errors > 0) parts.push({ text: t('preview.withErrors', { count: summary.errors }), tone: 'text-red-700 dark:text-red-300' })

  return (
    <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
      {parts.map((part, i) => (
        <span key={part.text} className="flex items-center gap-2">
          {i > 0 && <span aria-hidden className="text-slate-300 dark:text-slate-600">·</span>}
          <span className={cn('font-medium', part.tone)}>{part.text}</span>
        </span>
      ))}
    </p>
  )
}

/**
 * Phase 24 §1 — the columns the importer did not understand, loudly.
 *
 * There is no mapping-override parameter on the API (BE-24B), so a header the server can *almost* read gets
 * the exact rename to make in row 1 of the sheet, one copyable sentence, and a re-check; a header that matched
 * nothing is listed apart as "ignored" so the owner can see why that column's data never arrives.
 */
function IgnoredColumns({ unknown }: { unknown: ImportUnknownColumn[] }) {
  const { t } = useTranslation(['import'])
  /** Which instruction was acted on, and whether the clipboard took it or the sentence was selected instead. */
  const [feedback, setFeedback] = useState<{ id: string; kind: 'ok' | 'manual' } | null>(null)
  if (unknown.length === 0) return null

  const fixable = unknown.filter((u) => u.suggestion)
  const ignored = unknown.filter((u) => !u.suggestion)

  const copy = async (id: string, text: string, sentence: HTMLElement | null) => {
    if (await copyText(text)) {
      setFeedback({ id, kind: 'ok' })
      window.setTimeout(() => setFeedback((current) => (current?.id === id ? null : current)), 2000)
      return
    }
    if (sentence) {
      const range = document.createRange()
      range.selectNodeContents(sentence)
      const selection = window.getSelection()
      selection?.removeAllRanges()
      selection?.addRange(range)
    }
    setFeedback({ id, kind: 'manual' })
  }

  return (
    <div className="mt-3 rounded-lg border border-amber-300 bg-amber-50 px-3 py-3 dark:border-amber-500/40 dark:bg-amber-500/15">
      <p className="flex items-center gap-2 text-sm font-semibold text-amber-900 dark:text-amber-200">
        <AlertTriangle className="h-4 w-4 shrink-0" />
        {t('upload.ignored.title')}
      </p>

      {fixable.length > 0 && (
        <div className="mt-2 space-y-2">
          <p className="text-xs font-medium uppercase tracking-wide text-amber-800 dark:text-amber-300">
            {t('upload.ignored.renameTitle')}
          </p>
          {fixable.map((column) => {
            const instruction = t('upload.ignored.renameInstruction', {
              header: column.header,
              suggestion: column.suggestion ?? '',
            })
            return (
              <div
                key={column.header}
                className="rounded-md bg-white/70 px-2.5 py-2 dark:bg-slate-900/40"
              >
                <p className="flex flex-wrap items-center gap-1.5 text-xs text-amber-900 dark:text-amber-200">
                  <span dir="auto" className="font-semibold">{column.header}</span>
                  <span aria-hidden className="text-amber-700 dark:text-amber-400">→</span>
                  <span dir="auto">{t('upload.ignored.didYouMean')}</span>
                  <span dir="auto" className="font-semibold">{column.suggestion}</span>
                  <span aria-hidden className="text-amber-700 dark:text-amber-400">?</span>
                </p>
                <div className="mt-1 flex flex-wrap items-start gap-2">
                  <p
                    data-instruction
                    dir="auto"
                    className="min-w-0 flex-1 text-xs leading-relaxed text-amber-900/90 dark:text-amber-200/90"
                  >
                    {instruction}
                  </p>
                  <button
                    type="button"
                    onClick={(event) => {
                      // The sentence is in the same block; on a refused clipboard it gets selected so the
                      // owner can press Ctrl+C straight away instead of fighting a button that did nothing.
                      const sentence = event.currentTarget.parentElement?.querySelector('[data-instruction]') as HTMLElement | null
                      void copy(column.header, instruction, sentence)
                    }}
                    className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-1 text-xs font-medium text-amber-900 hover:bg-amber-100 dark:text-amber-200 dark:hover:bg-amber-500/20"
                  >
                    {feedback?.id === column.header && feedback.kind === 'ok'
                      ? <><Check className="h-3.5 w-3.5" /> {t('upload.ignored.copied')}</>
                      : feedback?.id === column.header && feedback.kind === 'manual'
                        ? <><AlertTriangle className="h-3.5 w-3.5" /> {t('upload.ignored.selectManually')}</>
                        : <><Copy className="h-3.5 w-3.5" /> {t('upload.ignored.copyInstruction')}</>}
                  </button>
                </div>
              </div>
            )
          })}
        </div>
      )}

      {ignored.length > 0 && (
        <div className="mt-2 space-y-1.5">
          <p className="text-xs font-medium uppercase tracking-wide text-amber-800 dark:text-amber-300">
            {t('upload.ignored.nothingTitle')}
          </p>
          <div className="flex flex-wrap gap-1.5">
            {ignored.map((column) => (
              <span
                key={column.header}
                dir="auto"
                className="rounded-full bg-white/80 px-2 py-0.5 text-xs font-medium text-slate-700 ring-1 ring-inset ring-amber-300 dark:bg-slate-900/40 dark:text-slate-200 dark:ring-amber-500/40"
              >
                {column.header}
              </span>
            ))}
          </div>
          <p className="text-xs leading-relaxed text-amber-900/90 dark:text-amber-200/90">{t('upload.ignored.nothingHint')}</p>
        </div>
      )}
    </div>
  )
}

interface GroupedErrors {
  byKey: Map<string, ImportRowError[]>
  other: ImportRowError[]
}

/**
 * The preview table: row number, the parsed values, and — for a row the server refused — a red cell on
 * the offending column carrying the server's message as-is. The last cell is what the apply would do with
 * the row: create, update (naming the asset it matched and how), update-and-restore, skipped or error.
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

  const actionLabel = (row: ImportPreviewRow): string => {
    if (row.action === 'update') return row.restore ? t('preview.updateRestore') : t('preview.update')
    return t(`preview.${row.action}`)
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
              <td className="td align-top">
                <div className="flex flex-col items-start gap-1">
                  <Badge tone={ACTION_TONE[row.action]}>{actionLabel(row)}</Badge>
                  {row.action === 'update' && row.asset && (
                    <span className="text-xs text-slate-500" dir="ltr">{row.asset.code}</span>
                  )}
                  {row.action === 'update' && row.matchedBy && (
                    <span className="text-[11px] text-slate-400">
                      {t('preview.matchedBy', { by: t(`preview.by.${row.matchedBy}`) })}
                    </span>
                  )}
                  {row.action === 'skipped' && row.reason && (
                    <span className="max-w-[14rem] text-xs text-amber-700 dark:text-amber-300" dir="auto">{row.reason}</span>
                  )}
                  {/* Phase 24 §4 — what this row cannot be matched by, and what the sheet said that cannot be stored.
                      Amber and below the badge: the row is still imported, it is not an error. */}
                  {row.noKey && !row.warnings?.some((w) => w.key === 'importRowNoKey') && (
                    <span className="flex items-start gap-1 text-[11px] leading-snug text-amber-700 dark:text-amber-300">
                      <AlertTriangle className="mt-px h-3 w-3 shrink-0" />
                      <span>{t('preview.noKey')}</span>
                    </span>
                  )}
                  {row.warnings?.map((warning, i) => (
                    <span
                      key={`${warning.column ?? ''}:${warning.key ?? warning.message}:${i}`}
                      className="flex max-w-[18rem] items-start gap-1 text-[11px] leading-snug text-amber-700 dark:text-amber-300"
                    >
                      <AlertTriangle className="mt-px h-3 w-3 shrink-0" />
                      <span dir="auto">
                        {warning.column && <span className="font-semibold">{warning.column}: </span>}
                        {errorText(warning, t)}
                      </span>
                    </span>
                  ))}
                </div>
              </td>
            </tr>
          )
        })}
      </tbody>
    </TableWrap>
  )
}

/** One sheet: template → upload → switches → preview → import → result. */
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
  /**
   * Phase 24 §2/§4 — the three switches: refresh what exists (on), bring archived matches back (off), and let a row
   * with no key at all match one same-name + same-room asset (off).
   */
  const [matchExisting, setMatchExisting] = useState(true)
  const [restoreArchived, setRestoreArchived] = useState(false)
  /** Phase 24 §4 — the opt-in third pass for a row with no key at all. OFF by default: it can touch records. */
  const [matchByName, setMatchByName] = useState(false)
  const [copiedResult, setCopiedResult] = useState(false)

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

  const describe = (err: unknown, fallback: string): string => describeApiError(err, t, fallback)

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

  /**
   * Reads the sheet with the current switches. `overrides` exists because a switch must take effect at once:
   * `setState` has not flushed when the re-check fires, so the caller passes the value it just chose.
   */
  const runPreview = async (overrides?: { matchExisting?: boolean; restoreArchived?: boolean; matchByName?: boolean }) => {
    setError(null)
    setFileError(null)
    if (!file) { setFileError(t('upload.errorNoFile')); return }
    if (isAssets && !categoryId) { setError(t('template.categoryRequired')); return }
    const useMatch = overrides?.matchExisting ?? matchExisting
    const useRestore = overrides?.restoreArchived ?? restoreArchived
    const useByName = overrides?.matchByName ?? matchByName
    try {
      const next = await previewMutation.mutateAsync({
        file,
        type,
        categoryId: isAssets ? categoryId : undefined,
        matchExisting: useMatch ? 'update' : 'reject',
        restoreArchived: isAssets && useMatch ? useRestore : false,
        // Only meaningful with the update switch on: `reject` promises never to touch a stored asset, and this
        // pass exists to find one, so the server ignores it — do not send a switch the UI shows as off.
        matchByName: isAssets && useMatch ? useByName : false,
      })
      setPreview(next)
      setConfirming(false)
      setApplied(null)
    } catch (err) {
      // The chosen file stays in state: the owner fixes it and presses "Check the file" again.
      setPreview(null)
      setError(describe(err, t('preview.failed')))
    }
  }

  /** Switching re-checks the file: the counts and the badges depend on it, so a stale plan may never be applied. */
  const changeMatchExisting = (next: boolean) => {
    setMatchExisting(next)
    // Both dependent switches promise to find a stored asset; with the update switch off nothing matches.
    if (!next) {
      setRestoreArchived(false)
      setMatchByName(false)
    }
    setConfirming(false)
    setError(null)
    if (file && preview) {
      void runPreview({
        matchExisting: next,
        restoreArchived: next ? restoreArchived : false,
        matchByName: next ? matchByName : false,
      })
    } else if (preview) setPreview(null)
  }

  const changeRestoreArchived = (next: boolean) => {
    setRestoreArchived(next)
    setConfirming(false)
    setError(null)
    if (file && preview) void runPreview({ restoreArchived: next, matchExisting })
  }

  /** Phase 24 §4 — the name+room pass. A row's key always wins; this only reaches rows with no key at all. */
  const changeMatchByName = (next: boolean) => {
    setMatchByName(next)
    setConfirming(false)
    setError(null)
    if (file && preview) void runPreview({ matchByName: next, matchExisting })
    else if (preview) setPreview(null)
  }

  const runApply = async () => {
    if (!file) return
    setError(null)
    try {
      const result = await applyMutation.mutateAsync({
        file,
        type,
        categoryId: preview?.category?.id ?? (isAssets ? categoryId : undefined),
        matchExisting: matchExisting ? 'update' : 'reject',
        restoreArchived: isAssets && matchExisting ? restoreArchived : false,
        // Same rule as the preview: the plan that was checked is the plan that gets written.
        matchByName: isAssets && matchExisting ? matchByName : false,
      })
      setApplied({ result, name: file.name, at: new Date().toISOString() })
      setPreview(null)
      setConfirming(false)
      setCopiedResult(false)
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
    setCopiedResult(false)
    if (fileInput.current) fileInput.current.value = ''
  }

  /** The result's error rows as plain text: what gets copied or downloaded when the owner reports a file. */
  const resultText = (result: ImportApplyResult, name: string): string => {
    const lines = [
      `${t('result.title')} — ${name}`,
      `${t('result.created')}: ${result.created} · ${t('result.updated')}: ${result.updated} · ${t('result.restored')}: ${result.restored} · ${t('result.errors')}: ${result.errors.length}`,
      '',
    ]
    if (result.errors.length > 0) {
      lines.push([t('preview.row'), t('result.column'), t('result.message')].join(' | '))
      for (const rowError of result.errors) {
        for (const e of rowError.errors) lines.push([rowError.row, e.column, errorText(e, t)].join(' | '))
      }
      lines.push('')
    }
    if (result.skipped.length > 0) {
      lines.push(t('result.skippedTitle'))
      for (const row of result.skipped) lines.push([row.row, row.reason].join(' | '))
    }
    // Phase 24 §4: the same amber notes the preview shows, so the copied report still carries them.
    if ((result.warnings ?? []).length > 0) {
      lines.push(t('result.warnings'))
      for (const row of result.warnings ?? []) {
        for (const warning of row.warnings) {
          lines.push([row.row, warning.column ?? '', errorText(warning, t)].join(' | '))
        }
      }
    }
    return lines.join('\n')
  }

  const copyResult = async () => {
    if (!applied) return
    if (!(await copyText(resultText(applied.result, applied.name)))) return
    setCopiedResult(true)
    window.setTimeout(() => setCopiedResult(false), 2000)
  }

  const downloadResult = () => {
    if (!applied) return
    const blob = new Blob([resultText(applied.result, applied.name)], { type: 'text/plain;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = `${applied.name.replace(/\.xlsx$/i, '')}-import-errors.txt`
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  /** The confirm block's bullet list: exactly the rows that will land, by class. */
  const wouldDo = (summary: ImportPreviewSummary): string[] => {
    const lines: string[] = []
    if (summary.willCreate > 0) lines.push(t('preview.willCreate', { count: summary.willCreate }))
    if (summary.willUpdate > 0) lines.push(t('preview.willUpdate', { count: summary.willUpdate }))
    if (summary.willRestore > 0) lines.push(t('preview.willRestore', { count: summary.willRestore }))
    if (summary.skipped > 0) lines.push(t('preview.willSkip', { count: summary.skipped }))
    // The owner must read this before saying yes: those rows have nothing a later import can match them by.
    const withoutKey = summary.withoutKey ?? 0
    if (withoutKey > 0) lines.push(t('preview.withoutKey', { count: withoutKey }))
    if (summary.errors > 0) lines.push(t('preview.withErrors', { count: summary.errors }))
    return lines
  }

  const busyDownload = templateDownload.isPending
  const busyPreview = previewMutation.isPending
  const busyApply = applyMutation.isPending
  const willCreate = preview?.summary.willCreate ?? 0
  const willUpdate = preview?.summary.willUpdate ?? 0
  const willWrite = willCreate + willUpdate
  const listPath = isAssets ? '/assets' : '/employees'
  /** Phase 24 §4 — rows the apply wrote but could not match/store something for (omitted by the server when empty). */
  const resultWarnings = applied?.result.warnings ?? []
  const resultStats = applied
    ? ([
      { key: 'result.created', value: applied.result.created, tone: 'text-emerald-700 dark:text-emerald-300' },
      { key: 'result.updated', value: applied.result.updated, tone: 'text-sky-700 dark:text-sky-300' },
      { key: 'result.restored', value: applied.result.restored, tone: 'text-violet-700 dark:text-violet-300', hint: 'result.restoredHint' },
      { key: 'result.errors', value: applied.result.errors.length, tone: 'text-red-700 dark:text-red-300' },
      ...(applied.result.skipped.length > 0
        ? [{ key: 'result.skipped', value: applied.result.skipped.length, tone: 'text-amber-700 dark:text-amber-300' }]
        : []),
    ] as { key: string; value: number; tone: string; hint?: string }[])
    : []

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

      {/* ── 2. Upload + switches + preview + import, or the result ───────── */}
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
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {resultStats.map((stat) => (
                <div key={stat.key} className="rounded-lg border border-slate-200 px-3 py-2">
                  <p className={cn('text-lg font-semibold', stat.tone)}>{fmtNum(stat.value)}</p>
                  <p className="text-xs text-slate-500">{t(stat.key)}</p>
                  {stat.hint && <p className="mt-0.5 text-[11px] leading-tight text-slate-400">{t(stat.hint)}</p>}
                </div>
              ))}
            </div>

            {applied.result.errors.length === 0 && applied.result.skipped.length === 0 && resultWarnings.length === 0 ? (
              <p className="flex items-center gap-2 text-sm text-emerald-800 dark:text-emerald-300">
                <CheckCircle2 className="h-4 w-4" /> {t('result.allGood')}
              </p>
            ) : (
              <div className="space-y-3">
                {applied.result.errors.length > 0 && (
                  <div>
                    <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
                      <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">{t('result.errorsTitle')}</p>
                      <div className="flex items-center gap-1">
                        <Button variant="secondary" onClick={copyResult}>
                          {copiedResult
                            ? <><Check className="h-3.5 w-3.5" /> {t('result.copied')}</>
                            : <><Copy className="h-3.5 w-3.5" /> {t('result.copy')}</>}
                        </Button>
                        <Button variant="secondary" onClick={downloadResult}>
                          <Download className="h-3.5 w-3.5" /> {t('result.download')}
                        </Button>
                      </div>
                    </div>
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
                              {rowError.errors.map((e, i) => <div key={`${e.column}:${i}`} dir="auto">{e.column}</div>)}
                            </td>
                            <td className="td text-xs text-red-700 dark:text-red-300">
                              {rowError.errors.map((e, i) => <div key={`${e.column}:${e.message}:${i}`}>{errorText(e, t)}</div>)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </TableWrap>
                  </div>
                )}

                {applied.result.skipped.length > 0 && (
                  <div>
                    <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-slate-500">{t('result.skippedTitle')}</p>
                    <ul className="space-y-1 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-500/40 dark:bg-amber-500/15 dark:text-amber-200">
                      {applied.result.skipped.map((row) => (
                        <li key={row.row} className="flex gap-2">
                          <span className="shrink-0 font-semibold" dir="ltr">{fmtNum(row.row)}</span>
                          <span className="min-w-0" dir="auto">{row.reason}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {/* Phase 24 §4 — written, but something the sheet said could not be stored / matched by. */}
                {resultWarnings.length > 0 && (
                  <div>
                    <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-slate-500">{t('result.warnings')}</p>
                    <ul className="space-y-1 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-500/40 dark:bg-amber-500/15 dark:text-amber-200">
                      {resultWarnings.map((row) => (
                        <li key={row.row} className="flex gap-2">
                          <span className="shrink-0 font-semibold" dir="ltr">{fmtNum(row.row)}</span>
                          <span className="min-w-0 space-y-0.5">
                            {row.warnings.map((warning, i) => (
                              <span key={`${warning.column ?? ''}:${warning.key ?? warning.message}:${i}`} className="flex items-start gap-1" dir="auto">
                                <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
                                <span>
                                  {warning.column && <span className="font-semibold">{warning.column}: </span>}
                                  {errorText(warning, t)}
                                </span>
                              </span>
                            ))}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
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
                <FileDrop
                  inputRef={fileInput}
                  file={file}
                  onPick={chooseFile}
                  onRefuse={(refused) => { chooseFile(null); setFileError(t('upload.notXlsx', { name: refused.name })) }}
                  disabled={busyPreview || busyApply}
                />
              </Field>
            </div>

            {/* Phase 24 §2 — what a row that matches a stored asset does. Employees are create-only. */}
            {isAssets && (
              <div className="border-t border-slate-200 px-5 py-4">
                <p className="mb-3 text-xs font-semibold uppercase tracking-wide text-slate-500">{t('upload.settings.title')}</p>
                <div className="space-y-3">
                  <Switch
                    checked={matchExisting}
                    onChange={changeMatchExisting}
                    label={t('upload.settings.updateLabel')}
                    consequence={matchExisting ? t('upload.settings.updateOn') : t('upload.settings.updateOff')}
                    disabled={busyPreview || busyApply}
                  />
                  <Switch
                    checked={restoreArchived}
                    onChange={changeRestoreArchived}
                    label={t('upload.settings.restoreLabel')}
                    consequence={restoreArchived ? t('upload.settings.restoreOn') : t('upload.settings.restoreOff')}
                    disabled={!matchExisting || busyPreview || busyApply}
                    disabledHint={t('upload.settings.restoreDisabled')}
                  />
                  {/* Phase 24 §4 — OFF by default: it lets a row with no key at all refresh an existing asset. */}
                  <Switch
                    checked={matchByName}
                    onChange={changeMatchByName}
                    label={t('upload.settings.matchByNameLabel')}
                    consequence={matchByName ? t('upload.settings.matchByNameOn') : t('upload.settings.matchByNameOff')}
                    disabled={!matchExisting || busyPreview || busyApply}
                    disabledHint={t('upload.settings.matchByNameDisabled')}
                  />
                </div>
              </div>
            )}

            <div className="flex flex-wrap items-center gap-3 border-t border-slate-200 px-5 py-4">
              <Button onClick={() => void runPreview()} loading={busyPreview} disabled={busyPreview || busyApply}>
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
                  <Badge tone={preview.summary.errors > 0 || (preview.summary.withoutKey ?? 0) > 0 ? 'amber' : 'green'}>
                    {preview.category?.name ?? t(`result.${type}`)}
                  </Badge>
                  <span className="text-xs text-slate-500" dir="ltr">
                    {preview.fileName} · {fmtBytes(preview.sizeBytes)}
                  </span>
                </div>

                <div className="mt-2">
                  <CountsLine summary={preview.summary} />
                </div>

                <IgnoredColumns unknown={preview.columns.unknown} />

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
                      <p className="text-sm font-semibold text-amber-900 dark:text-amber-200">{t('preview.confirmTitle')}</p>
                      <ul className="mt-2 space-y-0.5 text-sm text-amber-900/90 dark:text-amber-200">
                        {wouldDo(preview.summary).map((line) => <li key={line}>• {line}</li>)}
                      </ul>
                      <p className="mt-2 text-xs text-amber-900/80 dark:text-amber-200/80">{t('preview.confirmFooter')}</p>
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
                        disabled={busyPreview || busyApply || willWrite === 0}
                      >
                        <FileUp className="h-4 w-4" /> {t('preview.import')}
                      </Button>
                      {willWrite === 0 && preview.rows.length > 0 && (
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

/* ───────────────────── Phase 27 FE-27: the accounts sheet (Gmail / WhatsApp / Bitrix credentials) ───────────────────── */

/**
 * The columns the accounts preview shows, in the sheet's order. The workbook's Password column is deliberately NOT
 * one of them: the API never returns a password — not in `values`, not in the matched account, not in an update plan
 * (which names the field `password` and nothing else) — so a cell for it could only ever be blank, i.e. a column that
 * lies. The apply encrypts each password with `utils/crypto` on the way in.
 */
const ACCOUNT_PREVIEW_COLUMNS = ['kind', 'identifier', 'email', 'subcategory', 'isWhatsAppBackup', 'isActive'] as const

/** The `fields` names an update row reports → the label its "will change" line names them by. */
const ACCOUNT_FIELD_LABEL: Record<string, string> = {
  email: 'columns.accounts.email',
  subcategory: 'columns.accounts.subcategory',
  isWhatsAppBackup: 'columns.accounts.isWhatsAppBackup',
  isActive: 'columns.accounts.isActive',
  notes: 'columns.accounts.notes',
  // A field NAME only: the value never leaves the server, so the row says "password changes" and nothing more.
  password: 'columns.accounts.password',
}

/**
 * Settings → Import from Excel → Accounts (Phase 27).
 *
 * The third record sheet: Gmail / WhatsApp / Bitrix logins. Same shape as the employees sheet (template → dropzone →
 * "Check the file" → preview → apply), with three differences the endpoint forces:
 *  - the sheet is an UPSERT on the account's own unique key (Kind + Identifier), so a row is a create, an update or a
 *    "nothing to change" skip — there are no switches, and the password cell is never echoed back;
 *  - an error row BLOCKS the whole apply (`Fix 2 rows before importing`), because a half-written credentials sheet is
 *    the one thing an owner cannot repair from the screen;
 *  - the confirm step names the counts in the locale's own words ("Create 12 accounts, update 3?") before a single row
 *    is written, and the result links to /accounts, where the WhatsApp-backup badge shows the flag the sheet set.
 */
function AccountsImportSection() {
  const { t, i18n } = useTranslation(['import', 'accounts', 'common'])
  const templateDownload = useImportTemplateDownload()
  const previewMutation = useImportPreview()
  const applyMutation = useImportApply()
  const fileInput = useRef<HTMLInputElement>(null)

  const [file, setFile] = useState<File | null>(null)
  const [preview, setPreview] = useState<ImportPreview | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [applied, setApplied] = useState<{ result: ImportApplyResult; name: string; at: string } | null>(null)
  const [templateFile, setTemplateFile] = useState<{ filename: string; size: number } | null>(null)
  const [templateError, setTemplateError] = useState<string | null>(null)
  const [fileError, setFileError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  /** The template's header row and its readme sheet follow the UI language, like the other two sheets. */
  const lang = (i18n.language || 'en').slice(0, 2)
  const busyDownload = templateDownload.isPending
  const busyPreview = previewMutation.isPending
  const busyApply = applyMutation.isPending

  const describe = (err: unknown, fallback: string): string => describeApiError(err, t, fallback)

  const downloadTemplate = async () => {
    setTemplateError(null)
    try {
      const downloaded = await templateDownload.mutateAsync({ type: 'accounts', lang })
      setTemplateFile({ filename: downloaded.filename, size: downloaded.size })
    } catch (err) {
      setTemplateFile(null)
      setTemplateError(describe(err, t('template.failed')))
    }
  }

  /** A new file invalidates everything on screen: the old plan, the old result and the confirm step. */
  const chooseFile = (picked: File | null) => {
    setFile(picked)
    setFileError(null)
    setError(null)
    setPreview(null)
    setApplied(null)
    setConfirming(false)
    if (fileInput.current) fileInput.current.value = ''
  }

  const runPreview = async () => {
    setError(null)
    setFileError(null)
    if (!file) { setFileError(t('upload.errorNoFile')); return }
    try {
      const next = await previewMutation.mutateAsync({ file, type: 'accounts' })
      setPreview(next)
      setApplied(null)
      setConfirming(false)
    } catch (err) {
      // The file stays chosen: the owner fixes the sheet and presses "Check the file" again.
      setPreview(null)
      setError(describe(err, t('preview.failed')))
    }
  }

  const runApply = async () => {
    if (!file) return
    setError(null)
    try {
      const result = await applyMutation.mutateAsync({ file, type: 'accounts' })
      setApplied({ result, name: file.name, at: new Date().toISOString() })
      setPreview(null)
      setConfirming(false)
    } catch (err) {
      // Keep file + preview on screen so the owner can retry without picking the file again.
      setConfirming(false)
      setError(describe(err, t('preview.applyFailed')))
    }
  }

  const reset = () => chooseFile(null)

  const errorRows = preview?.summary.errors ?? 0
  const willCreate = preview?.summary.willCreate ?? 0
  const willUpdate = preview?.summary.willUpdate ?? 0
  const willWrite = willCreate + willUpdate
  /** The server refuses to write a sheet with an invalid cell as a whole — so the button does too, and says why. */
  const blocked = errorRows > 0

  /** "Create 12 accounts, update 3?" — each half only when it applies, joined and questioned in the locale's words. */
  const confirmSentence = [
    willCreate > 0 ? t('accounts.confirmCreate', { count: willCreate }) : '',
    willUpdate > 0 ? t('accounts.confirmUpdate', { count: willUpdate }) : '',
  ].filter(Boolean).join(t('accounts.separator')) + t('accounts.confirmQuestion')

  /** Gmail / WhatsApp / Bitrix / Other — the same labels the accounts list uses. */
  const kindLabel = (kind: unknown): string =>
    typeof kind === 'string' && kind ? t(`accounts:kindLabel.${kind}`, { defaultValue: kind }) : t('preview.empty')

  const yesNo = (value: unknown): string =>
    value === true ? t('common:yes') : value === false ? t('common:no') : t('preview.empty')

  /** Which cells of each row carry an error — the header text the server quotes, mapped onto the visible columns. */
  const errorCells = useMemo(() => {
    const out = new Map<number, Set<string>>()
    for (const row of preview?.rows ?? []) {
      const keys = new Set<string>()
      for (const rowError of row.errors) {
        const key = columnKeyFor('accounts', rowError.column, [])
        if (key) keys.add(key)
      }
      out.set(row.row, keys)
    }
    return out
  }, [preview?.rows])

  /**
   * What a cell of an update row will hold afterwards: the sheet's value for a cell the row changes, the STORED
   * value for one it leaves alone. The server's `values` fills an omitted yes/no cell with its default, so reading
   * it raw would show "WhatsApp backup: No" on an account that stays flagged — exactly the flag that matters here.
   */
  const accountValue = (account: ImportMatchedAccount, key: string): unknown => {
    switch (key) {
      case 'kind': return account.kind
      case 'identifier': return account.identifier
      case 'email': return account.email
      case 'subcategory': return account.subcategory
      case 'isWhatsAppBackup': return account.isWhatsAppBackup
      case 'isActive': return account.isActive
      default: return undefined
    }
  }

  const cellText = (row: ImportPreviewRow, key: string): string => {
    const changes = row.action === 'update' && row.fields ? new Set(row.fields) : null
    const value = row.account && changes && !changes.has(key) ? accountValue(row.account, key) : row.values[key]
    if (key === 'kind') return kindLabel(value)
    if (key === 'isWhatsAppBackup') return yesNo(value)
    if (key === 'isActive') return yesNo(value)
    return value === null || value === undefined || value === '' ? t('preview.empty') : String(value)
  }

  /** The Message cell: every error, then the skip reason, then the cells an update would change. */
  const rowMessages = (row: ImportPreviewRow): { tone: string; text: string }[] => {
    const out = row.errors.map((rowError) => ({
      tone: 'font-medium text-red-700 dark:text-red-300',
      text: rowError.column ? `${rowError.column}: ${errorText(rowError, t)}` : errorText(rowError, t),
    }))
    if (row.action === 'skipped' && row.reason) {
      out.push({ tone: 'text-amber-700 dark:text-amber-300', text: row.reason })
    }
    if (row.action === 'update' && row.fields?.length) {
      const names = row.fields.map((field) => t(ACCOUNT_FIELD_LABEL[field] ?? 'preview.otherErrors', { defaultValue: field }))
      out.push({
        tone: 'text-sky-700 dark:text-sky-300',
        text: t('accounts.changes', { fields: names.join(t('accounts.separator')) }),
      })
    }
    return out
  }

  const resultStats = applied
    ? ([
      { key: 'result.created', value: applied.result.created, tone: 'text-emerald-700 dark:text-emerald-300' },
      { key: 'result.updated', value: applied.result.updated, tone: 'text-sky-700 dark:text-sky-300' },
      { key: 'accounts.resultSkipped', value: applied.result.skipped.length, tone: 'text-amber-700 dark:text-amber-300' },
      { key: 'result.errors', value: applied.result.errors.length, tone: 'text-red-700 dark:text-red-300' },
    ] as { key: string; value: number; tone: string }[])
    : []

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
          <div className="flex flex-wrap items-center gap-3">
            <Button onClick={downloadTemplate} loading={busyDownload} disabled={busyDownload || busyPreview || busyApply}>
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
              {BASE_COLUMN_KEYS.accounts.map((key) => (
                <li key={key}>{t(`${TEMPLATE_TEXT_NS.accounts}.${key}`)}</li>
              ))}
            </ul>

            <p className="mt-3 flex items-start gap-2 rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-600">
              <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" /> {t('template.readmeHintAccounts')}
            </p>
          </div>
        </div>
      </section>

      {/* ── 2. The result, or the upload + preview of the file ───────────── */}
      {applied ? (
        <section className="card">
          <header className="flex items-start gap-3 border-b border-slate-200 px-5 py-4">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-emerald-50 text-emerald-700">
              <CheckCircle2 className="h-4 w-4" />
            </span>
            <div className="min-w-0">
              <h2 className="text-base font-semibold text-slate-900">{t('result.title')}</h2>
              <p className="mt-0.5 text-sm text-slate-500">
                {t('result.subtitle', { name: applied.name, date: fmtDate(applied.at, true) })}
              </p>
            </div>
          </header>

          <div className="space-y-4 px-5 py-4">
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {resultStats.map((stat) => (
                <div key={stat.key} className="rounded-lg border border-slate-200 px-3 py-2">
                  <p className={cn('text-lg font-semibold', stat.tone)} dir="ltr">{fmtNum(stat.value)}</p>
                  <p className="text-xs text-slate-500">{t(stat.key)}</p>
                </div>
              ))}
            </div>

            {applied.result.errors.length === 0 && applied.result.skipped.length === 0 ? (
              <p className="flex items-center gap-2 text-sm text-emerald-800 dark:text-emerald-300">
                <CheckCircle2 className="h-4 w-4" /> {t('result.allGood')}
              </p>
            ) : (
              <div className="space-y-3">
                {applied.result.errors.length > 0 && (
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
                              {rowError.errors.map((rowErrorEntry, i) => <div key={`${rowErrorEntry.column}:${i}`} dir="auto">{rowErrorEntry.column}</div>)}
                            </td>
                            <td className="td text-xs text-red-700 dark:text-red-300">
                              {rowError.errors.map((rowErrorEntry, i) => (
                                <div key={`${rowErrorEntry.column}:${rowErrorEntry.message}:${i}`}>{errorText(rowErrorEntry, t)}</div>
                              ))}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </TableWrap>
                  </div>
                )}

                {applied.result.skipped.length > 0 && (
                  <div>
                    <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-slate-500">{t('accounts.skippedTitle')}</p>
                    <ul className="space-y-1 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-500/40 dark:bg-amber-500/15 dark:text-amber-200">
                      {applied.result.skipped.map((row) => (
                        <li key={row.row} className="flex gap-2">
                          <span className="shrink-0 font-semibold" dir="ltr">{fmtNum(row.row)}</span>
                          <span className="min-w-0" dir="auto">{row.reason}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}

            <p className="text-xs leading-relaxed text-slate-500">{t('accounts.resultHint')}</p>

            <div className="flex flex-wrap items-center gap-3 border-t border-slate-200 pt-3">
              <Button variant="secondary" onClick={reset} disabled={busyApply}>
                <RefreshCw className="h-4 w-4" /> {t('result.again')}
              </Button>
              <Link to="/accounts" className="text-sm font-medium text-brand-700 hover:underline">
                {t('result.viewList', { type: t('result.accounts') })}
              </Link>
            </div>
          </div>
        </section>
      ) : (
        <section className="card">
          <header className="flex items-start gap-3 border-b border-slate-200 px-5 py-4">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-brand-50 text-brand-700">
              <FileUp className="h-4 w-4" />
            </span>
            <div className="min-w-0">
              <h2 className="text-base font-semibold text-slate-900">{t('upload.title')}</h2>
              <p className="mt-0.5 text-sm text-slate-500">{t('upload.subtitle')}</p>
            </div>
          </header>

          <div className="px-5 py-4">
            <Field label={t('upload.file')} hint={t('upload.fileHint')} error={fileError ?? undefined}>
              <FileDrop
                inputRef={fileInput}
                file={file}
                onPick={chooseFile}
                onRefuse={(refused) => { chooseFile(null); setFileError(t('upload.notXlsx', { name: refused.name })) }}
                disabled={busyPreview || busyApply}
              />
            </Field>

            <div className="mt-3 flex flex-wrap items-center gap-3">
              <Button onClick={() => void runPreview()} loading={busyPreview} disabled={busyPreview || busyApply || !file}>
                <FileSpreadsheet className="h-4 w-4" /> {t('upload.check')}
              </Button>
              {busyPreview && (
                <span className="flex items-center gap-2 text-xs text-slate-500">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" /> {t('upload.checking')}
                </span>
              )}
            </div>

            {error && (
              <p className="mt-3 flex items-start gap-2 rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700 dark:bg-red-500/15 dark:text-red-300">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" /> {error}
              </p>
            )}
          </div>

          {preview && (
            <div className="border-t border-slate-200 px-5 py-4">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone={preview.summary.errors > 0 ? 'amber' : 'green'}>{t('tabs.accounts')}</Badge>
                <span className="text-xs text-slate-500" dir="ltr">
                  {preview.fileName} · {fmtBytes(preview.sizeBytes)}
                </span>
              </div>

              <div className="mt-2">
                <CountsLine summary={preview.summary} skipKey="accounts.willSkip" />
              </div>

              <IgnoredColumns unknown={preview.columns.unknown} />

              <div className="mt-3">
                {preview.rows.length === 0 ? (
                  <p className="text-sm text-slate-600">{t('preview.noRows')}</p>
                ) : (
                  <TableWrap>
                    <thead className="bg-slate-50">
                      <tr>
                        <th className="th whitespace-nowrap">{t('preview.row')}</th>
                        {ACCOUNT_PREVIEW_COLUMNS.map((key) => (
                          <th key={key} className="th whitespace-nowrap">{t(`columns.accounts.${key}`)}</th>
                        ))}
                        <th className="th whitespace-nowrap">{t('accounts.columns.status')}</th>
                        <th className="th whitespace-nowrap">{t('accounts.columns.message')}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 bg-white">
                      {preview.rows.map((row) => {
                        const cells = errorCells.get(row.row) ?? new Set<string>()
                        const messages = rowMessages(row)
                        return (
                          <tr key={row.row}>
                            <td className="td text-xs font-semibold text-slate-500" dir="ltr">{fmtNum(row.row)}</td>
                            {ACCOUNT_PREVIEW_COLUMNS.map((key) => {
                              const text = cellText(row, key)
                              const empty = text === t('preview.empty')
                              return (
                                <td key={key} className={cn('td align-top', cells.has(key) && 'bg-red-50 dark:bg-red-500/15')}>
                                  {key === 'kind' && !empty ? (
                                    <Badge tone="slate">{text}</Badge>
                                  ) : (
                                    <span
                                      className={cn('block max-w-[16rem] truncate', empty ? 'text-slate-400' : 'text-slate-800')}
                                      title={text}
                                      dir="auto"
                                    >
                                      {text}
                                    </span>
                                  )}
                                </td>
                              )
                            })}
                            <td className="td align-top">
                              <Badge tone={ACTION_TONE[row.action]}>{t(`preview.${row.action}`)}</Badge>
                              {row.action === 'update' && row.account && (
                                <span className="mt-0.5 block text-[11px] text-slate-400" dir="ltr">{row.account.identifier}</span>
                              )}
                              {row.action === 'update' && row.matchedBy && (
                                <span className="mt-0.5 block text-[11px] text-slate-400">
                                  {t('preview.matchedBy', { by: t(`preview.by.${row.matchedBy}`) })}
                                </span>
                              )}
                            </td>
                            <td className="td align-top">
                              <div className="space-y-0.5">
                                {messages.length === 0
                                  ? <span className="text-xs text-slate-300">{t('preview.empty')}</span>
                                  : messages.map((message, i) => (
                                    <span key={i} className={cn('block max-w-[20rem] text-xs leading-snug', message.tone)} dir="auto">
                                      {message.text}
                                    </span>
                                  ))}
                              </div>
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </TableWrap>
                )}
              </div>

              <div className="mt-4 flex flex-wrap items-center gap-3 border-t border-slate-200 pt-4">
                <Button
                  onClick={() => setConfirming(true)}
                  disabled={busyPreview || busyApply || blocked || willWrite === 0}
                >
                  <FileUp className="h-4 w-4" /> {t('accounts.apply', { count: willWrite })}
                </Button>
                {blocked ? (
                  <p className="flex items-center gap-1.5 text-xs font-medium text-red-700 dark:text-red-300">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                    {t('accounts.applyBlocked', { count: errorRows })}
                  </p>
                ) : willWrite === 0 ? (
                  <p className="text-xs text-slate-500">{t('accounts.nothingToImport')}</p>
                ) : (
                  <p className="text-xs text-slate-500">{t('accounts.applyHint')}</p>
                )}
              </div>
            </div>
          )}
        </section>
      )}

      {/* ── 3. The confirm step: the counts, in words, before anything is written ── */}
      {confirming && preview && (
        <Dialog
          title={t('accounts.confirmTitle')}
          subtitle={<span dir="ltr">{preview.fileName}</span>}
          onClose={() => { if (!busyApply) setConfirming(false) }}
          footer={
            <>
              <Button variant="secondary" onClick={() => setConfirming(false)} disabled={busyApply}>
                {t('preview.confirmNo')}
              </Button>
              <Button onClick={() => void runApply()} loading={busyApply} disabled={busyApply}>
                {t('preview.confirmYes')}
              </Button>
            </>
          }
        >
          <p className="text-sm font-medium text-slate-800 dark:text-slate-100" dir="auto">{confirmSentence}</p>
          <p className="mt-3 text-xs leading-relaxed text-slate-500">{t('accounts.confirmNote')}</p>
          {busyApply && (
            <p className="mt-3 flex items-center gap-2 text-xs text-slate-500">
              <Loader2 className="h-3.5 w-3.5 animate-spin" /> {t('accounts.importing')}
            </p>
          )}
        </Dialog>
      )}
    </>
  )
}

/* ───────────────────── Phase 26 FE-26A: the approved proposal → DRAFT handovers ───────────────────── */

/** The chip a preview line carries: ready (will be created), warning (created, read the note), error (blocks). */
const HANDOVER_STATUS_TONE: Record<HandoverImportStatus, 'green' | 'amber' | 'red'> = {
  ready: 'green',
  warning: 'amber',
  error: 'red',
}

/** Errors first, then warnings, then ready — the row that blocks the import must never need hunting for. */
const HANDOVER_STATUS_RANK: Record<HandoverImportStatus, number> = { error: 0, warning: 1, ready: 2 }

/**
 * The value the server's English sentence carries for a code (`already in a draft (A-2026-0012)`), pulled
 * out so the translated sentence can name it too. A code with nothing dynamic in it returns nothing, and
 * a sentence that does not parse (the server changed its wording) simply shows as it came.
 */
function handoverIssueParams(issue: HandoverImportIssue): Record<string, string> {
  const quoted = [...issue.message.matchAll(/"([^"]*)"/g)].map((m) => m[1])
  const parenthesized = issue.message.match(/\(([^)]+)\)\s*$/)
  switch (issue.code) {
    case 'kindInvalid':
      return { value: quoted[0] ?? '' }
    case 'alreadyInDraft':
    case 'alreadyHandedOver':
      return { code: parenthesized?.[1] ?? '' }
    case 'assetNotAvailable':
      return { status: issue.message.match(/status\s+([A-Z_]+)/)?.[1] ?? '' }
    case 'kindNotPhone':
      return { category: issue.message.match(/asset is an?\s+(.+)$/)?.[1] ?? '' }
    case 'conditionUnknown':
      return { value: quoted[0] ?? '', conditions: issue.message.match(/\(([^)]+)\)/)?.[1] ?? '' }
    case 'attachEmployeeDiffers':
      return { employee: quoted[0] ?? '', phoneEmployee: quoted[1] ?? '' }
    case 'attachTargetMissing':
      return { code: issue.message.match(/attaches to\s+([^,]+)/)?.[1]?.trim() ?? '' }
    case 'seatBelongsToAnotherEmployee':
      return { seat: quoted[0] ?? '', employee: issue.message.match(/\(([^)]+)\)/)?.[1] ?? '' }
    default:
      return {}
  }
}

/**
 * Phase 26 FE-26A — Settings → Import from Excel → Handovers.
 *
 * The approved proposal workbook (`Proposal` + `Accessories` sheets) becomes DRAFT handovers. The screen
 * keeps the promise the endpoint makes:
 *  - the preview writes NOTHING: every line of both sheets is listed with the server's own verdict, and
 *    the counts above the table are the file's whole content (`total = ready + warning + error`);
 *  - an error line sorts first and blocks the whole apply — the button is disabled and says how many rows
 *    to fix, exactly like the server (all-or-nothing), so the owner never learns after the fact;
 *  - the apply asks first, in words that name the count, and says the drafts hold no asset yet;
 *  - the result names what was created and links to the DRAFT-filtered handover list, because activating
 *    is the next, deliberate step;
 *  - RBAC: the tab is rendered for ADMIN / MANAGER only (`reports:export`), the same capability the API
 *    guards the two endpoints with.
 */
function HandoverImportSection() {
  const { t } = useTranslation(['import', 'common'])
  const previewMutation = useHandoverImportPreview()
  const applyMutation = useHandoverImportApply()
  const fileInput = useRef<HTMLInputElement>(null)

  const [file, setFile] = useState<File | null>(null)
  const [preview, setPreview] = useState<HandoverImportPreview | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [applied, setApplied] = useState<{ result: HandoverImportApplyResult; name: string; at: string } | null>(null)
  const [fileError, setFileError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const busyPreview = previewMutation.isPending
  const busyApply = applyMutation.isPending

  /** A new file invalidates everything on screen: the old plan, the old result and the confirm step. */
  const chooseFile = (picked: File | null) => {
    setFile(picked)
    setFileError(null)
    setError(null)
    setPreview(null)
    setApplied(null)
    setConfirming(false)
    if (fileInput.current) fileInput.current.value = ''
  }

  const refuseFile = (refused: File) => {
    chooseFile(null)
    setFileError(t('upload.notXlsx', { name: refused.name }))
  }

  /** The locale's sentence for the server's stable code, with the value its English message carried. */
  const issueLabel = (issue: HandoverImportIssue, group: 'errors' | 'warnings'): string =>
    t(`handovers.${group}.${issue.code}`, { ...handoverIssueParams(issue), defaultValue: '' }) || issue.message

  const runPreview = async () => {
    setError(null)
    setFileError(null)
    if (!file) { setFileError(t('upload.errorNoFile')); return }
    try {
      const next = await previewMutation.mutateAsync({ file })
      setPreview(next)
      setApplied(null)
      setConfirming(false)
    } catch (err) {
      // The file stays chosen: the owner fixes the sheet and presses "Check the proposal" again.
      setPreview(null)
      setError(describeApiError(err, t, t('preview.failed')))
    }
  }

  const runApply = async () => {
    if (!file) return
    setError(null)
    try {
      const result = await applyMutation.mutateAsync({ file })
      setApplied({ result, name: file.name, at: new Date().toISOString() })
      setPreview(null)
      setConfirming(false)
    } catch (err) {
      setConfirming(false)
      setError(describeApiError(err, t, t('handovers.applyFailed')))
    }
  }

  /** Errors first; inside a group the sheet order and the line number — the number the note quotes. */
  const previewRows = useMemo(() => {
    if (!preview) return [] as HandoverImportRow[]
    return [...preview.rows, ...preview.accessories].sort((a, b) => {
      const byStatus = HANDOVER_STATUS_RANK[a.status] - HANDOVER_STATUS_RANK[b.status]
      if (byStatus !== 0) return byStatus
      if (a.sheet !== b.sheet) return a.sheet === 'Proposal' ? -1 : 1
      return a.line - b.line
    })
  }, [preview])

  const errorRows = preview?.summary.error ?? 0
  /** What the apply would create: every Proposal line, plus accessories no phone of this file holds. */
  const plannedCount = preview ? preview.rows.length + preview.accessories.filter((a) => !a.attachedToPhone).length : 0
  const plannedPhones = preview?.summary.phone ?? 0
  const plannedAssets = Math.max(plannedCount - plannedPhones, 0)
  const blocked = errorRows > 0
  const ignoredColumns = preview ? preview.ignoredColumns : []

  const reset = () => chooseFile(null)

  return (
    <>
      {/* ── 1. The proposal file ─────────────────────────────────────────── */}
      <section className="card">
        <header className="flex items-start gap-3 border-b border-slate-200 px-5 py-4">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-brand-50 text-brand-700">
            <ClipboardList className="h-4 w-4" />
          </span>
          <div className="min-w-0">
            <h2 className="text-base font-semibold text-slate-900">{t('handovers.title')}</h2>
            <p className="mt-0.5 text-sm text-slate-500">{t('handovers.subtitle')}</p>
          </div>
        </header>

        <div className="px-5 py-4">
          <Field label={t('handovers.file')} hint={t('handovers.fileHint')} error={fileError ?? undefined}>
            <FileDrop
              inputRef={fileInput}
              file={file}
              onPick={chooseFile}
              onRefuse={refuseFile}
              disabled={busyPreview || busyApply}
            />
          </Field>

          <div className="mt-3 flex flex-wrap items-center gap-3">
            <Button
              onClick={() => void runPreview()}
              loading={busyPreview}
              disabled={busyPreview || busyApply || !file}
            >
              <FileSpreadsheet className="h-4 w-4" /> {t('handovers.check')}
            </Button>
            {busyPreview && (
              <span className="flex items-center gap-2 text-xs text-slate-500">
                <Loader2 className="h-3.5 w-3.5 animate-spin" /> {t('handovers.checking')}
              </span>
            )}
          </div>

          {error && (
            <p className="mt-3 flex items-start gap-2 rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700 dark:bg-red-500/15 dark:text-red-300">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" /> {error}
            </p>
          )}
        </div>
      </section>

      {/* ── 2. The result, or the preview of the whole file ──────────────── */}
      {applied ? (
        <section className="card">
          <header className="flex items-start gap-3 border-b border-slate-200 px-5 py-4">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-emerald-50 text-emerald-700">
              <CheckCircle2 className="h-4 w-4" />
            </span>
            <div className="min-w-0">
              <h2 className="text-base font-semibold text-slate-900">{t('handovers.resultTitle')}</h2>
              <p className="mt-0.5 text-sm text-slate-500">
                {t('handovers.resultSubtitle', { name: applied.name, date: fmtDate(applied.at, true) })}
              </p>
            </div>
          </header>

          <div className="space-y-4 px-5 py-4">
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {([
                { key: 'created', value: applied.result.created, tone: 'text-emerald-700 dark:text-emerald-300' },
                { key: 'phones', value: applied.result.phoneDrafts, tone: 'text-sky-700 dark:text-sky-300' },
                { key: 'assets', value: applied.result.assetDrafts, tone: 'text-violet-700 dark:text-violet-300' },
                { key: 'attached', value: applied.result.accessoriesAttached, tone: 'text-slate-700 dark:text-slate-200' },
              ] as const).map((stat) => (
                <div key={stat.key} className="rounded-lg border border-slate-200 px-3 py-2">
                  <p className={cn('text-lg font-semibold', stat.tone)} dir="ltr">{fmtNum(stat.value)}</p>
                  <p className="text-xs text-slate-500">{t(`handovers.stats.${stat.key}`, { count: stat.value })}</p>
                </div>
              ))}
            </div>

            <p className="text-sm text-slate-700 dark:text-slate-200">
              {t('handovers.resultLine', { count: applied.result.created })}
            </p>
            <p className="text-xs leading-relaxed text-slate-500">{t('handovers.resultHint')}</p>

            <div className="flex flex-wrap items-center gap-3 border-t border-slate-200 pt-3">
              <Button variant="secondary" onClick={reset}>
                <RefreshCw className="h-4 w-4" /> {t('handovers.again')}
              </Button>
              <Link to="/assignments?status=DRAFT" className="text-sm font-medium text-brand-700 hover:underline">
                {t('handovers.openDrafts')}
              </Link>
            </div>
          </div>
        </section>
      ) : preview && (
        <section className="card">
          <header className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-200 px-5 py-4">
            <div className="flex items-start gap-3">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-brand-50 text-brand-700">
                <Info className="h-4 w-4" />
              </span>
              <div className="min-w-0">
                <h2 className="text-base font-semibold text-slate-900">{t('handovers.previewTitle')}</h2>
                <p className="mt-0.5 text-sm text-slate-500">{t('handovers.previewHint')}</p>
              </div>
            </div>
            <span className="text-xs text-slate-500" dir="ltr">
              {preview.fileName} · {fmtBytes(preview.sizeBytes)}
            </span>
          </header>

          <div className="px-5 py-4">
            <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
              {([
                { text: t('handovers.summaryRows', { count: preview.summary.total }), tone: 'text-slate-700 dark:text-slate-200' },
                { text: t('handovers.summaryReady', { count: preview.summary.ready }), tone: 'text-emerald-700 dark:text-emerald-300' },
                { text: t('handovers.summaryErrors', { count: preview.summary.error }), tone: preview.summary.error > 0 ? 'text-red-700 dark:text-red-300' : 'text-slate-500' },
                { text: t('handovers.summaryWarnings', { count: preview.summary.warning }), tone: preview.summary.warning > 0 ? 'text-amber-700 dark:text-amber-300' : 'text-slate-500' },
              ] as const).map((part, i) => (
                <span key={part.text} className="flex items-center gap-2">
                  {i > 0 && <span aria-hidden className="text-slate-300 dark:text-slate-600">·</span>}
                  <span className={cn('font-medium', part.tone)}>{part.text}</span>
                </span>
              ))}
            </p>

            <p className="mt-1 text-xs text-slate-500">
              {t('handovers.summaryDetail', {
                phones: preview.summary.phone,
                assets: preview.summary.asset,
                attached: preview.summary.attached,
              })}
            </p>

            {ignoredColumns.length > 0 && (
              <p className="mt-3 rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-600 dark:bg-slate-800/60 dark:text-slate-300">
                <span className="font-semibold">{t('handovers.ignoredColumnsTitle')}</span>{' '}
                <span dir="auto">{ignoredColumns.join(', ')}</span>
              </p>
            )}

            <div className="mt-3">
              {previewRows.length === 0 ? (
                <p className="text-sm text-slate-600">{t('handovers.noRows')}</p>
              ) : (
                <TableWrap>
                  <thead className="bg-slate-50">
                    <tr>
                      <th className="th whitespace-nowrap">{t('handovers.columns.row')}</th>
                      <th className="th whitespace-nowrap">{t('handovers.columns.kind')}</th>
                      <th className="th whitespace-nowrap">{t('handovers.columns.assetCode')}</th>
                      <th className="th whitespace-nowrap">{t('handovers.columns.employee')}</th>
                      <th className="th whitespace-nowrap">{t('handovers.columns.department')}</th>
                      <th className="th whitespace-nowrap">{t('handovers.columns.room')}</th>
                      <th className="th whitespace-nowrap">{t('handovers.columns.status')}</th>
                      <th className="th whitespace-nowrap">{t('handovers.columns.message')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 bg-white">
                    {previewRows.map((row) => (
                      <tr key={`${row.sheet}:${row.line}`} className={cn(row.status === 'error' && 'bg-red-50/50 dark:bg-red-500/10')}>
                        <td className="td align-top text-xs">
                          <span className="font-semibold text-slate-700 dark:text-slate-200" dir="ltr">{fmtNum(row.line)}</span>
                          <span className="block text-[11px] text-slate-400" dir="ltr">{row.sheet}</span>
                        </td>
                        <td className="td align-top">
                          {row.kind
                            ? <Badge tone="slate">{t(`handovers.kinds.${row.kind}`)}</Badge>
                            : <Badge tone="slate">{t('handovers.kinds.ACCESSORY')}</Badge>}
                        </td>
                        <td className="td align-top text-sm font-medium text-slate-800 dark:text-slate-100" dir="ltr">
                          {row.assetCode ?? t('handovers.empty')}
                        </td>
                        <td className="td align-top text-sm text-slate-700 dark:text-slate-200">
                          <span className="block max-w-[14rem] truncate" dir="auto" title={row.employeeName ?? row.employee ?? ''}>
                            {row.employeeName ?? row.employee ?? t('handovers.empty')}
                          </span>
                        </td>
                        <td className="td align-top text-sm text-slate-600 dark:text-slate-300">
                          <span className="block max-w-[12rem] truncate" dir="auto">{row.department ?? t('handovers.empty')}</span>
                        </td>
                        <td className="td align-top text-sm text-slate-600 dark:text-slate-300" dir="ltr">
                          {row.room ?? t('handovers.empty')}
                        </td>
                        <td className="td align-top">
                          <Badge tone={HANDOVER_STATUS_TONE[row.status]}>{t(`handovers.statuses.${row.status}`)}</Badge>
                        </td>
                        <td className="td align-top">
                          <div className="space-y-0.5">
                            {row.errors.map((issue, i) => (
                              <span key={`error-${i}`} className="flex max-w-[20rem] items-start gap-1 text-xs font-medium leading-snug text-red-700 dark:text-red-300">
                                <AlertTriangle className="mt-px h-3 w-3 shrink-0" />
                                <span dir="auto">{issueLabel(issue, 'errors')}</span>
                              </span>
                            ))}
                            {row.warnings.map((issue, i) => (
                              <span key={`warning-${i}`} className="flex max-w-[20rem] items-start gap-1 text-[11px] leading-snug text-amber-700 dark:text-amber-300">
                                <AlertTriangle className="mt-px h-3 w-3 shrink-0" />
                                <span dir="auto">{issueLabel(issue, 'warnings')}</span>
                              </span>
                            ))}
                            {row.attachedToPhone && (
                              <span className="block text-[11px] text-slate-500" dir="auto">
                                {t('handovers.attachedTo', { code: row.attachedToPhone })}
                              </span>
                            )}
                            {row.errors.length === 0 && row.warnings.length === 0 && !row.attachedToPhone && (
                              <span className="text-xs text-slate-300">{t('handovers.empty')}</span>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </TableWrap>
              )}
            </div>

            <div className="mt-4 flex flex-wrap items-center gap-3 border-t border-slate-200 pt-4">
              <Button
                onClick={() => setConfirming(true)}
                disabled={busyPreview || busyApply || blocked || plannedCount === 0}
              >
                <ClipboardList className="h-4 w-4" /> {t('handovers.apply', { count: plannedCount })}
              </Button>
              {blocked ? (
                <p className="flex items-center gap-1.5 text-xs font-medium text-red-700 dark:text-red-300">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                  {t('handovers.applyBlocked', { count: errorRows })}
                </p>
              ) : plannedCount === 0 ? (
                <p className="text-xs text-slate-500">{t('handovers.nothingToImport')}</p>
              ) : (
                <p className="text-xs text-slate-500">{t('handovers.applyHint')}</p>
              )}
            </div>
          </div>
        </section>
      )}

      {/* ── 3. The confirm step: the count, in words, before anything is written ── */}
      {confirming && preview && (
        <Dialog
          title={t('handovers.confirmTitle')}
          subtitle={<span dir="ltr">{preview.fileName}</span>}
          onClose={() => { if (!busyApply) setConfirming(false) }}
          footer={
            <>
              <Button variant="secondary" onClick={() => setConfirming(false)} disabled={busyApply}>
                {t('handovers.confirmNo')}
              </Button>
              <Button onClick={() => void runApply()} loading={busyApply} disabled={busyApply}>
                {t('handovers.confirmYes')}
              </Button>
            </>
          }
        >
          <p className="text-sm text-slate-700 dark:text-slate-200">
            {t('handovers.confirmBody', { count: plannedCount })}
          </p>
          <ul className="mt-3 space-y-1 text-xs text-slate-600 dark:text-slate-300">
            {plannedPhones > 0 && <li>• {t('handovers.confirmPhones', { count: plannedPhones })}</li>}
            {plannedAssets > 0 && <li>• {t('handovers.confirmAssets', { count: plannedAssets })}</li>}
            {preview.summary.attached > 0 && <li>• {t('handovers.confirmAttached', { count: preview.summary.attached })}</li>}
          </ul>
          <p className="mt-3 text-xs leading-relaxed text-slate-500">{t('handovers.confirmNote')}</p>
          {busyApply && (
            <p className="mt-3 flex items-center gap-2 text-xs text-slate-500">
              <Loader2 className="h-3.5 w-3.5 animate-spin" /> {t('handovers.creating')}
            </p>
          )}
        </Dialog>
      )}
    </>
  )
}

export default function ImportPage() {
  const { t } = useTranslation(['import', 'common'])
  const user = useAuthStore((s) => s.user)
  /** The assets / employees sheets are the server's `adminOnly` import; accounts and handovers are ADMIN / MANAGER. */
  const canImportRecords = isAdmin(user)
  const canImportShared = hasCapability(user?.role, 'reports:export')
  /** A manager lands on the one tab they may use; the sheets they may not write are not even rendered. */
  const [tab, setTab] = useState<ImportTab>(canImportRecords ? 'assets' : 'handovers')

  if (!canImportRecords && !canImportShared) {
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

  const tabs: { id: ImportTab; label: string }[] = [
    ...(canImportRecords
      ? [
        { id: 'assets' as const, label: t('tabs.assets') },
        { id: 'employees' as const, label: t('tabs.employees') },
      ]
      : []),
    // Phase 27: the credentials sheet — ADMIN / MANAGER, the same capability the endpoint checks.
    ...(canImportShared ? [{ id: 'accounts' as const, label: t('tabs.accounts') }] : []),
    ...(canImportShared ? [{ id: 'handovers' as const, label: t('tabs.handovers') }] : []),
  ]
  /** Whatever the role can see, the open tab is one of them (a role change mid-session must not blank it). */
  const activeTab: ImportTab = tabs.some((entry) => entry.id === tab) ? tab : tabs[0].id

  return (
    <>
      <PageHeader
        title={t('title')}
        /* The handover tab has its own promise ("nothing is handed over until you activate a draft"); the sheets
           share the generic one, which since Phase 27 also covers the accounts tab a manager may use. */
        subtitle={activeTab === 'handovers' ? t('subtitleHandovers') : t('subtitle')}
      />
      <Tabs<ImportTab> tabs={tabs} value={activeTab} onChange={setTab} />
      {/* The key resets the whole section (file, preview, result) when the sheet changes. */}
      <div className="space-y-6">
        {activeTab === 'handovers'
          ? <HandoverImportSection key="handovers" />
          : activeTab === 'accounts'
            ? <AccountsImportSection key="accounts" />
            : <ImportSection key={activeTab} type={activeTab} />}
      </div>
    </>
  )
}
