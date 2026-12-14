import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useLocation } from 'react-router-dom'
import {
  AlertTriangle, CheckCircle2, Eye, EyeOff, Info, Loader2, Pencil, Plus, Power, PowerOff, Search, ShieldAlert, Star, StarOff, Trash2, X,
} from 'lucide-react'
import {
  decryptAccount, useAccounts, useBulkDeleteAccounts, useBulkSetAccountsActive, useBulkSetAccountsBackup,
  useDeleteAccount, useEmployee, useEmployees, useRooms, useSaveAccount,
} from '@/api/hooks'
import type { Account, AccountBulkSkipped, AccountSavePayload } from '@/api/types'
import { ApiError, errorText } from '@/api/client'
import { useAuthStore } from '@/store/auth'
import { hasCapability } from '@/lib/permissions'
import { useDebouncedValue, useListUrlState, useScrollRestore } from '@/hooks/listUrlState'
import { SortTh, sortParams, useSort } from '@/components/SortHeader'
import {
  Badge, Button, Dialog, EmptyState, ErrorState, Field, Input, PageHeader, Pagination, SearchableSelect, Select, Spinner,
  Textarea,
} from '@/components/ui'

const REVEAL_MS = 30_000
const PAGE_SIZE = 25

/**
 * Phase 27 — kinds a user may create. A WHATSAPP account is a phone number, not a login: it can be entered by hand
 * here, and a phone handover carrying that number binds (or creates) the same row on its own.
 */
const ACCOUNT_KINDS = ['GMAIL', 'WHATSAPP', 'BITRIX', 'OTHER'] as const
type AccountKind = (typeof ACCOUNT_KINDS)[number]

/**
 * Kinds that require a password on create (server enforces, contract §6.2). WHATSAPP is not one of them: it signs in
 * by SMS to its number, so the field only ever holds an optional 2-step PIN — an empty one means "no PIN stored".
 */
const PASSWORD_REQUIRED_KINDS: ReadonlySet<string> = new Set(['GMAIL', 'BITRIX', 'OTHER'])

/**
 * A WHATSAPP identifier IS a phone number: 7–15 digits after the spaces, dashes and one optional leading `+` are
 * dropped. It is saved digits-only — exactly the shape a phone handover writes — so the two always find each other.
 */
const PHONE_DIGITS_RE = /^\d{7,15}$/
const phoneDigits = (v: string) => v.replace(/[\s()\-]/g, '').replace(/^\+/, '')
const isPhoneIdentifier = (v: string) => PHONE_DIGITS_RE.test(phoneDigits(v))

/** Every kind the list can be narrowed to, in the order the select shows them. */
const FILTER_KINDS = ['GMAIL', 'WHATSAPP', 'BITRIX', 'OTHER'] as const

/**
 * Phase 21 / FE-21A — filters, sort, order and page all live in the URL (Phase 18 rules), so Back from a row,
 * a reload (F5) and a copied link show the same rows in the same order. `assigned` is BE-21A's free/assigned
 * alias of `inUse`; `subcategory` is an exact, case-insensitive match; `employeeId` / `roomId` follow the holder.
 */
const URL_KEYS = ['q', 'kind', 'subcategory', 'assigned', 'employeeId', 'roomId', 'isActive', 'isWhatsAppBackup', 'sort', 'order', 'page'] as const

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const asUuid = (v: string) => (UUID_RE.test(v.trim()) ? v.trim().toLowerCase() : '')
/** Only a value the route accepts is sent; a typo'd link lands on the plain list, never on a 400. */
function oneOf<T extends string>(allowed: readonly T[], value: string): T | '' {
  return (allowed as readonly string[]).includes(value) ? (value as T) : ''
}

/** The three reasons of `POST /accounts/bulk/*` that are one fixed sentence; anything else is shown as sent. */
const SKIP_REASON_KEYS: Record<string, string> = {
  'not found': 'bulk.reasonNotFound',
  unchanged: 'bulk.reasonUnchanged',
  'not an email account': 'bulk.reasonNotEmail',
  'used in a handover — set it inactive instead': 'bulk.reasonHistory',
  'could not update': 'bulk.reasonUpdateFailed',
  'could not delete — still referenced': 'bulk.reasonStillReferenced',
}

type BulkAction = 'active' | 'inactive' | 'backup' | 'unbackup' | 'delete'

/** What one bulk action did, kept after the call so the panel can list every row. */
interface BulkOutcome {
  action: BulkAction
  updated: string[]
  deleted: string[]
  skipped: AccountBulkSkipped[]
  error?: string
}

/** One line above the table for the outcome of a single-row action (delete, or a failed reveal). */
type Notice = { tone: 'ok' | 'warn' | 'err'; text: string }

/**
 * One line, never two. In a fixed-layout column a `td` cannot ellipsise on its own: the text lives in a
 * block that is pinned to the cell width, so a long address ends in "…" instead of pushing the row wider
 * (which is what used to make Delete render as "De").
 */
function OneLine({ text, className = '', mono = false }: { text: string; className?: string; mono?: boolean }) {
  return (
    <span className={`block w-full truncate ${mono ? 'code' : ''} ${className}`.trim()} title={text} dir={mono ? 'ltr' : undefined}>
      {text}
    </span>
  )
}

/** Masked by default; Admin can reveal. Plaintext lives only in component state and auto-hides. */
function PasswordCell({ account, canDecrypt, onNotice }: {
  account: Account
  canDecrypt: boolean
  onNotice: (notice: Notice) => void
}) {
  const { t } = useTranslation('people')
  const [plain, setPlain] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (plain === null) return
    const timer = setTimeout(() => setPlain(null), REVEAL_MS)
    return () => clearTimeout(timer)
  }, [plain])

  const reveal = async () => {
    if (!window.confirm(t('accounts.revealConfirm', { identifier: account.identifier }))) return
    setBusy(true)
    try { setPlain(await decryptAccount(account.id)) }
    catch (e) { onNotice({ tone: 'err', text: (e as Error).message }) }
    finally { setBusy(false) }
  }

  /**
   * Phase 27 — a WHATSAPP row that stores no PIN has nothing to reveal, so it shows "—" instead of the mask (a mask
   * would claim a password that does not exist). A row that does store a PIN keeps the mask and the eye.
   */
  if (account.kind === 'WHATSAPP' && account.hasPassword === false) {
    return <span className="code text-[11px] text-slate-400" title={t('accounts.noPin')} data-testid="password-none">—</span>
  }

  return (
    <div className="flex min-w-0 items-center gap-0.5">
      {/* Masked: eight dots. Revealed: the value is truncated (the cell is 9% of the table) but `select-all`
          lets one click select it in full for copying, and the title shows it on hover. */}
      <span className="code min-w-0 flex-1 select-all truncate text-[11px] tracking-tight" dir="ltr" title={plain ?? undefined}>{plain ?? '••••••••'}</span>
      {canDecrypt && (
        <button
          type="button"
          onClick={plain === null ? reveal : () => setPlain(null)}
          disabled={busy}
          aria-label={plain === null ? t('accounts.reveal') : t('accounts.hide')}
          title={plain === null ? t('accounts.reveal') : t('accounts.hide')}
          className="shrink-0 rounded p-0.5 text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 disabled:opacity-50 dark:hover:bg-slate-700 dark:hover:text-slate-200"
        >
          {busy
            ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
            : plain === null ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
        </button>
      )}
    </div>
  )
}

/** Create/edit modal (New account / Edit). Writes Admin-only in the caller. */
function AccountFormModal({ account, onClose, onCreated }: { account: Account | null; onClose: () => void; onCreated?: () => void }) {
  const { t } = useTranslation(['people', 'common', 'accounts'])
  const isEdit = !!account
  const save = useSaveAccount(account?.id)
  const [kind, setKind] = useState<AccountKind>((account?.kind as AccountKind) ?? 'GMAIL')
  const [subcategory, setSubcategory] = useState(account?.subcategory ?? '')
  const [identifier, setIdentifier] = useState(account?.identifier ?? '')
  const [email, setEmail] = useState(account?.email ?? '')
  const [password, setPassword] = useState('')
  const [isActive, setIsActive] = useState(account?.isActive ?? true)
  const [isWhatsAppBackup, setIsWhatsAppBackup] = useState(account?.isWhatsAppBackup ?? false)
  const [notes, setNotes] = useState(account?.notes ?? '')
  const [err, setErr] = useState<string | null>(null)

  /**
   * Phase 27 — a WHATSAPP account is a phone number: its field is an optional 2-step PIN, never a password. The kind
   * of an existing WhatsApp row stays fixed (the number is the key a handover binds to), which is the only lock left.
   */
  const isWhatsApp = kind === 'WHATSAPP'
  const kindLocked = isEdit && isWhatsApp
  const passwordRequired = !isEdit && PASSWORD_REQUIRED_KINDS.has(kind)
  const trimmedIdentifier = identifier.trim()
  /** A WhatsApp identifier that is not a phone number is refused here, with the field itself saying why. */
  const phoneInvalid = isWhatsApp && trimmedIdentifier !== '' && !isPhoneIdentifier(trimmedIdentifier)
  const identifierHint = isWhatsApp
    ? t('accounts.form.identifierHintWhatsapp')
    : kind === 'GMAIL'
      ? t('accounts.form.identifierHintGmail')
      : t('accounts.form.identifierHintOther')

  const submit = () => {
    setErr(null)
    if (isWhatsApp && !isPhoneIdentifier(trimmedIdentifier)) {
      setErr(t('accounts.form.identifierErrorPhone'))
      return
    }
    const payload: AccountSavePayload = {
      kind, // an existing row keeps its kind; a WhatsApp number is saved digits-only, like the handover writes it
      subcategory: subcategory.trim() || null,
      identifier: isWhatsApp ? phoneDigits(trimmedIdentifier) : trimmedIdentifier,
      email: email.trim() || null,
      notes: notes.trim() || null,
      ...(password ? { password } : {}),
      ...(kind === 'GMAIL' ? { isWhatsAppBackup } : {}),
      ...(isEdit ? { isActive } : {}),
    }
    save.mutate(payload, {
      onError: (e) => setErr((e as Error).message),
      onSuccess: () => { if (!isEdit) onCreated?.(); onClose() },
    })
  }

  return (
    <Dialog
      title={isEdit ? t('accounts.form.titleEdit') : t('accounts.form.titleNew')}
      onClose={onClose}
      footer={<>
        <Button variant="secondary" onClick={onClose}>{t('common:cancel')}</Button>
        <Button onClick={submit} loading={save.isPending} disabled={!trimmedIdentifier || phoneInvalid || (passwordRequired && !password)}>
          {isEdit ? t('accounts.form.save') : t('accounts.form.create')}
        </Button>
      </>}
    >
        <div className="grid gap-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label={t('accounts.form.kind')} required>
              <Select value={kind} onChange={(e) => setKind(e.target.value as AccountKind)} aria-label={t('accounts.form.kind')} disabled={kindLocked}>
                {ACCOUNT_KINDS.map((k) => <option key={k} value={k}>{t(`accounts:kindLabel.${k}`)}</option>)}
              </Select>
            </Field>
            <Field label={t('accounts.form.subcategory')}>
              <Input value={subcategory} onChange={(e) => setSubcategory(e.target.value)} placeholder={t('accounts.form.optional')} />
            </Field>
          </div>
          {/* Phase 22 — the sentence that used to sit in the Kind cell of every row lives here, where it is read once. */}
          <p className="-mt-1 text-xs text-slate-500 dark:text-slate-400">{t(`accounts:kindHint.${kind}`)}</p>
          <Field
            label={t('accounts.form.identifier')}
            required
            hint={identifierHint}
            error={phoneInvalid ? t('accounts.form.identifierErrorPhone') : undefined}
          >
            <Input
              value={identifier}
              onChange={(e) => setIdentifier(e.target.value)}
              placeholder={isWhatsApp ? t('accounts.form.identifierPlaceholderWhatsapp') : t('accounts.form.identifierPlaceholderOther')}
              dir="ltr"
              autoFocus
              invalid={phoneInvalid}
            />
          </Field>
          <Field label={t('accounts.form.email')}>
            <Input value={email} onChange={(e) => setEmail(e.target.value)} placeholder="account@example.com" dir="ltr" />
          </Field>
          {/* Phase 27 — for WhatsApp this field is the optional 2-step PIN, not a password: WhatsApp signs in by SMS. */}
          <Field
            label={isWhatsApp ? t('accounts.form.pin') : t('accounts.form.password')}
            required={passwordRequired}
            hint={isWhatsApp ? t('accounts.form.pinHint') : isEdit ? t('accounts.form.passwordHintEdit') : undefined}
          >
            <Input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={
                isWhatsApp
                  ? t('accounts.form.pinPlaceholder')
                  : isEdit ? t('accounts.form.passwordPlaceholderEdit') : t('accounts.form.passwordPlaceholderNew')
              }
              dir="ltr"
            />
          </Field>
          {kind === 'GMAIL' && (
            <label className="flex items-start gap-2.5 rounded-lg border border-slate-200 p-3 text-sm font-medium text-slate-800 dark:border-slate-700 dark:text-slate-200">
              <input
                type="checkbox"
                className="mt-0.5 h-4 w-4 rounded border-slate-300 text-brand-600"
                checked={isWhatsAppBackup}
                onChange={(e) => setIsWhatsAppBackup(e.target.checked)}
              />
              <span>
                {t('accounts.form.waBackup')}
                <span className="mt-0.5 block text-xs font-normal text-slate-500 dark:text-slate-400">
                  {t('accounts.form.waBackupHint')}
                </span>
              </span>
            </label>
          )}
          {isEdit && (
            <label className="flex items-center gap-2 text-sm font-medium text-slate-800">
              <input type="checkbox" className="h-4 w-4 rounded border-slate-300 text-brand-600" checked={isActive} onChange={(e) => setIsActive(e.target.checked)} />
              {t('accounts.form.active')}
            </label>
          )}
          <Field label={t('accounts.form.notes')}>
            <Textarea value={notes} onChange={(e) => setNotes(e.target.value)} placeholder={t('accounts.form.notesPlaceholder')} />
          </Field>
          {err && <p className="text-sm text-red-600 dark:text-red-400">{err}</p>}
        </div>
    </Dialog>
  )
}

/**
 * Delete with confirmation; surfaces 204 / soft-delete / 409 distinctly. Admin-only caller.
 * Icon-only: the Actions column is a fixed 90px, and a "Delete" label plus "Edit" does not fit in it —
 * the label lives in the tooltip and the accessible name instead of being clipped to "De".
 */
function DeleteAccountButton({ account, onNotice }: { account: Account; onNotice: (notice: Notice) => void }) {
  const { t } = useTranslation(['people', 'common'])
  const del = useDeleteAccount(account.id)

  const confirmDelete = () => {
    if (!window.confirm(t('accounts.deleteConfirm', { identifier: account.identifier }))) return
    del.mutate(undefined, {
      onSuccess: (r) => onNotice(r.softDeleted
        ? { tone: 'warn', text: t('accounts.deleteSoft', { identifier: account.identifier }) }
        : { tone: 'ok', text: t('accounts.deleteOk', { identifier: account.identifier }) }),
      onError: (e) => onNotice({
        tone: 'err',
        text: (e as ApiError).status === 409
          ? t('accounts.deleteBlocked', { identifier: account.identifier })
          : (e as Error).message,
      }),
    })
  }

  const label = `${t('common:delete')} — ${account.identifier}`
  return (
    <button
      type="button"
      onClick={confirmDelete}
      disabled={del.isPending}
      aria-label={label}
      title={label}
      className="inline-flex h-8 w-8 items-center justify-center rounded-md text-slate-400 transition hover:bg-red-50 hover:text-red-600 disabled:opacity-50 dark:hover:bg-red-500/15 dark:hover:text-red-400"
    >
      {del.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />}
    </button>
  )
}

/**
 * Phase 21 / FE-21A — the outcome of one bulk call: every row that changed, and every row the server refused
 * with its own sentence. A batch with a silent partial failure is worse than no action, so this panel stays
 * until it is dismissed (or another action runs), and it is what makes "delete an assigned account" honest.
 */
function BulkResultPanel({ outcome, onClose }: { outcome: BulkOutcome; onClose: () => void }) {
  const { t } = useTranslation('accounts')
  const titles: Record<BulkAction, string> = {
    active: t('bulk.resultTitleActive'),
    inactive: t('bulk.resultTitleInactive'),
    backup: t('bulk.resultTitleBackup'),
    unbackup: t('bulk.resultTitleUnbackup'),
    delete: t('bulk.resultTitleDelete'),
  }
  const done = outcome.action === 'delete' ? outcome.deleted : outcome.updated
  const doneLabel = outcome.action === 'delete' ? t('bulk.deletedLabel') : t('bulk.updatedLabel')

  const reasonText = (reason: string) => {
    // The two refusals carry a name: `assigned to Sofia Petrova — return the handover first`.
    const assigned = /^assigned to (.+) — return the handover first$/.exec(reason)
    if (assigned) return t('bulk.reasonAssigned', { name: assigned[1] })
    const key = SKIP_REASON_KEYS[reason]
    return key ? t(key) : reason
  }

  return (
    <div className="mb-4 rounded-xl border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-700 dark:bg-slate-800" data-testid="bulk-result">
      <div className="mb-2 flex items-start justify-between gap-3">
        <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">{titles[outcome.action]}</h2>
        <button type="button" onClick={onClose} className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-700" aria-label={t('bulk.close')} title={t('bulk.close')}>
          <X className="h-4 w-4" />
        </button>
      </div>

      {outcome.error && (
        <p className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800 dark:border-red-500/30 dark:bg-red-500/15 dark:text-red-300" data-testid="bulk-error">
          {t('bulk.error', { message: outcome.error })}
        </p>
      )}

      {!outcome.error && done.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 text-xs text-emerald-900 dark:text-emerald-200" data-testid="bulk-done">
          <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
          <span className="font-medium">
            {outcome.action === 'delete'
              ? t('bulk.doneDeleted', { count: done.length })
              : t('bulk.doneUpdated', { count: done.length })}
          </span>
          <span className="text-slate-400">{doneLabel}</span>
          {done.map((identifier) => (
            <span key={identifier} className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-slate-700 dark:bg-slate-700 dark:text-slate-200" dir="ltr">
              {identifier}
            </span>
          ))}
        </div>
      )}

      {!outcome.error && done.length === 0 && outcome.skipped.length > 0 && (
        <p className="text-xs text-slate-600 dark:text-slate-300">{t('bulk.nothingDone')}</p>
      )}

      {outcome.skipped.length > 0 && (
        <div className="mt-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 dark:border-amber-500/30 dark:bg-amber-500/15" data-testid="bulk-skipped">
          <p className="flex items-center gap-2 text-xs font-semibold text-amber-900 dark:text-amber-200">
            <AlertTriangle className="h-4 w-4 shrink-0" /> {t('bulk.skippedTitle', { count: outcome.skipped.length })}
          </p>
          <p className="mt-1 text-xs text-amber-800 dark:text-amber-300">{t('bulk.skippedHint')}</p>
          <ul className="mt-2 space-y-1.5">
            {outcome.skipped.map((row) => (
              <li key={row.id} className="text-xs text-amber-900 dark:text-amber-200">
                <span className="font-mono font-semibold" dir="ltr">{row.identifier ?? row.id}</span>
                <span className="mt-0.5 block text-amber-800 dark:text-amber-300">{reasonText(row.reason)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}

export default function AccountsPage() {
  const { t } = useTranslation(['accounts', 'people', 'common'])
  const loc = useLocation()
  // Back from a row lands on the same scroll position in the same filtered list.
  useScrollRestore(loc.pathname)
  const user = useAuthStore((s) => s.user)
  /**
   * Phase 28 — two separate privileges on this page, exactly as the server splits them:
   *  - `canWrite`  (`accounts:write`, ADMIN + IT_HELPDESK): the New button, edit and delete.
   *  - `canDecrypt` (`accounts:decrypt`, ADMIN only): the reveal eye. The help desk files logins, it never
   *    reads a password back.
   */
  const canWrite = hasCapability(user?.role, 'accounts:write')
  const canDecrypt = hasCapability(user?.role, 'accounts:decrypt')
  /** The three bulk routes are ADMIN/MANAGER on the server; the page itself is write-roles only. */
  const canBulk = user?.role === 'ADMIN' || user?.role === 'MANAGER'

  const f = useListUrlState(URL_KEYS)
  const urlQ = f.get('q')
  const kind = oneOf(FILTER_KINDS, f.get('kind'))
  const subcategory = f.get('subcategory').trim().slice(0, 100)
  const assigned = oneOf(['free', 'assigned'] as const, f.get('assigned'))
  const employeeId = asUuid(f.get('employeeId'))
  const roomId = asUuid(f.get('roomId'))
  const active = oneOf(['true', 'false'] as const, f.get('isActive'))
  const wa = oneOf(['yes', 'no'] as const, f.get('isWhatsAppBackup'))
  const page = Math.max(1, Number(f.get('page')) || 1)
  const setPage = (p: number) => f.set({ page: p > 1 ? p : '' })
  const { sort, order, toggle } = useSort('createdAt', 'desc')

  /* ---------- text boxes keep the operator's characters; the URL gets the settled value ---------- */
  const [q, setQ] = useState(urlQ)
  const dq = useDebouncedValue(q)
  useEffect(() => { if (dq !== urlQ) f.set({ q: dq, page: '' }) }, [dq]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (urlQ !== dq) setQ(urlQ) }, [urlQ]) // eslint-disable-line react-hooks/exhaustive-deps

  const [sub, setSub] = useState(subcategory)
  const dsub = useDebouncedValue(sub, 400)
  useEffect(() => { const v = dsub.trim(); if (v !== subcategory) f.set({ subcategory: v, page: '' }) }, [dsub]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (subcategory !== dsub.trim()) setSub(subcategory) }, [subcategory]) // eslint-disable-line react-hooks/exhaustive-deps

  /* ---------- the option lists the Who group picks from ---------- */
  const [employeeQ, setEmployeeQ] = useState('')
  const employees = useEmployees({ q: employeeQ || undefined, pageSize: 100, sort: 'fullName', order: 'asc' })
  const [pickedEmployee, setPickedEmployee] = useState<{ value: string; label: string } | null>(null)
  const employeeOpts = (() => {
    const opts = (employees.data?.items ?? []).map((e) => ({ value: e.id, label: e.fullName }))
    if (pickedEmployee && !opts.some((o) => o.value === pickedEmployee.value)) opts.unshift(pickedEmployee)
    return opts
  })()
  /** A deep-linked employee id arrives without a name; `/employees/:id` names it for the chip. */
  const deepEmployee = useEmployee(employeeId && !pickedEmployee ? employeeId : undefined)
  useEffect(() => {
    const e = deepEmployee.data?.employee
    if (e) setPickedEmployee({ value: e.id, label: e.fullName })
  }, [deepEmployee.data])
  useEffect(() => { setPickedEmployee((cur) => (cur && cur.value === employeeId ? cur : null)) }, [employeeId])
  const rooms = useRooms()
  const roomCode = (rooms.data ?? []).find((r) => r.id === roomId)?.code

  /** Every server filter the list and the count line share. Status (`assigned`) is added per call. */
  const baseFilters = {
    q: dq || undefined,
    kind: kind || undefined,
    subcategory: subcategory || undefined,
    employeeId: employeeId || undefined,
    roomId: roomId || undefined,
    isActive: active === '' ? undefined : active === 'true',
    isWhatsAppBackup: wa === '' ? undefined : wa === 'yes',
  }
  const list = useAccounts({ ...baseFilters, assigned: assigned || undefined, ...sortParams(sort, order), page, pageSize: PAGE_SIZE })
  /**
   * Phase 21 / FE-21A §4 — “12 free · 8 assigned”. Two `pageSize=1` counts with the same filters: the exact
   * `total` the same `where` produces, so the line can never disagree with the rows or guess. The Status filter
   * itself is left out of both, otherwise one of the two numbers would always be zero.
   */
  const freeCount = useAccounts({ ...baseFilters, assigned: 'free', page: 1, pageSize: 1 })
  const assignedCount = useAccounts({ ...baseFilters, assigned: 'assigned', page: 1, pageSize: 1 })

  /** After creating, show the new row: newest first, page 1. */
  const showNewest = () => f.set({ sort: '', order: '', page: '' })

  const [form, setForm] = useState<Account | 'new' | null>(null)
  const th = { sort, order, onSort: toggle }
  // Shared English strings that already live in the `people` namespace (this page's own keys are in `accounts`).
  const sortTitle = (label: string) => t('people:sortBy', { label })

  /* ---------- Phase 18 FE-18D: one chip per active filter ---------- */
  const chips: { key: string; label: string; value?: string; remove: () => void }[] = []
  const employeeName = pickedEmployee?.label ?? deepEmployee.data?.employee.fullName
  if (dq) chips.push({ key: 'q', label: t('filters.search'), value: dq, remove: () => { setQ(''); f.set({ q: '', page: '' }) } })
  if (kind) chips.push({ key: 'kind', label: t('filters.kind'), value: t(`kindLabel.${kind}`), remove: () => f.set({ kind: '', page: '' }) })
  if (subcategory) chips.push({ key: 'subcategory', label: t('filters.subcategory'), value: subcategory, remove: () => { setSub(''); f.set({ subcategory: '', page: '' }) } })
  if (assigned) chips.push({ key: 'assigned', label: t('filters.status'), value: assigned === 'free' ? t('filters.free') : t('filters.assigned'), remove: () => f.set({ assigned: '', page: '' }) })
  if (employeeId) chips.push({ key: 'employeeId', label: t('filters.employee'), value: employeeName ?? '—', remove: () => { setPickedEmployee(null); setEmployeeQ(''); f.set({ employeeId: '', page: '' }) } })
  if (roomId) chips.push({ key: 'roomId', label: t('filters.room'), value: roomCode ?? '—', remove: () => f.set({ roomId: '', page: '' }) })
  if (active) chips.push({ key: 'isActive', label: t('filters.active'), value: active === 'true' ? t('filters.activeOnly') : t('filters.inactiveOnly'), remove: () => f.set({ isActive: '', page: '' }) })
  if (wa) chips.push({ key: 'isWhatsAppBackup', label: t('filters.waBackup'), value: wa === 'yes' ? t('filters.waYes') : t('filters.waNo'), remove: () => f.set({ isWhatsAppBackup: '', page: '' }) })
  const activeFilters = chips.length

  /** “Clear all” empties the URL itself, so Back or a refresh cannot bring the cleared filters back. */
  const clearFilters = () => {
    setQ(''); setSub(''); setEmployeeQ(''); setPickedEmployee(null)
    f.clear()
  }

  /* ---------- Phase 21 FE-21A §3: selection → bulk ---------- */
  const [selected, setSelected] = useState<string[]>([])
  const pageIds = list.data?.items.map((a) => a.id) ?? []
  const allOnPageSelected = pageIds.length > 0 && pageIds.every((id) => selected.includes(id))
  const someOnPageSelected = pageIds.some((id) => selected.includes(id))
  const headBox = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (headBox.current) headBox.current.indeterminate = someOnPageSelected && !allOnPageSelected
  }, [someOnPageSelected, allOnPageSelected])

  // A selection belongs to the rows it was made on: any filter, sort or page change drops it, so a hidden row
  // can never be changed by accident.
  useEffect(() => { setSelected([]) }, [dq, kind, subcategory, assigned, employeeId, roomId, active, wa, sort, order, page])

  const toggleRow = (id: string) =>
    setSelected((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]))
  const togglePage = () =>
    setSelected((cur) => (allOnPageSelected ? cur.filter((id) => !pageIds.includes(id)) : [...cur, ...pageIds.filter((id) => !cur.includes(id))]))

  const activeBulk = useBulkSetAccountsActive()
  const backupBulk = useBulkSetAccountsBackup()
  const deleteBulk = useBulkDeleteAccounts()
  const bulkBusy = activeBulk.isPending || backupBulk.isPending || deleteBulk.isPending
  const [outcome, setOutcome] = useState<BulkOutcome | null>(null)

  /** One confirm per action, then the server's per-row answer in the panel above the table. */
  const runBulk = async (action: BulkAction, confirmText: string, call: () => Promise<{ updated: string[]; deleted: string[]; skipped: AccountBulkSkipped[] }>) => {
    if (!window.confirm(confirmText)) return
    setOutcome(null)
    try {
      const res = await call()
      setOutcome({ action, updated: res.updated, deleted: res.deleted, skipped: res.skipped })
      setSelected([])
    } catch (e) {
      setOutcome({ action, updated: [], deleted: [], skipped: [], error: errorText(e, t) })
    }
  }
  const ids = [...selected]
  const count = ids.length

  /** One line, above the table, for a single-row action's answer (delete / failed reveal). */
  const [notice, setNotice] = useState<Notice | null>(null)

  return (
    <>
      <PageHeader
        title={t('title')}
        subtitle={t('subtitle')}
        actions={canWrite && <Button onClick={() => setForm('new')}><Plus className="h-4 w-4" /> {t('new')}</Button>}
      />
      <div className="mb-4 flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/15 dark:text-amber-200">
        <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
        <span>{t('auditNote', { seconds: REVEAL_MS / 1000 })}</span>
      </div>
      {canDecrypt ? (
        <p className="mb-4 rounded-lg border border-slate-200 bg-slate-50 px-4 py-2 text-xs text-slate-600 dark:border-slate-700 dark:bg-slate-800/60 dark:text-slate-300">
          {t('adminNote')}
        </p>
      ) : (
        <p className="mb-4 rounded-lg border border-sky-200 bg-sky-50 px-4 py-2 text-xs text-sky-900 dark:border-sky-500/30 dark:bg-sky-500/15 dark:text-sky-200">
          {t('itOnlyNote')}
        </p>
      )}

      {/* Phase 27 — the two roles in one sentence: a Gmail account is a login, a WhatsApp account is a number. */}
      <p className="mb-4 flex items-start gap-1.5 text-xs text-slate-500 dark:text-slate-400" data-testid="accounts-roles-note">
        <Info className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span>{t('rolesHelp')}</span>
      </p>

      {/*
        Phase 22 FE-22A §2 — the filter panel, rebuilt: one card, a header strip that carries the count and
        Clear all, three labelled groups of five controls, then the chips. Every control is the same height
        (38px) and every row fills its grid, so nothing wraps and no row ends half-empty at 1024.
      */}
      <div className="card mb-4 overflow-hidden" data-testid="accounts-filters">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-slate-100 px-4 py-2.5 dark:border-slate-700">
          <h2 className="text-xs font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">{t('filters.heading')}</h2>
          {activeFilters === 0 ? (
            <span className="text-xs text-slate-400 dark:text-slate-500" data-testid="active-filters" aria-live="polite">
              {t('filters.noActive')}
            </span>
          ) : (
            <div className="flex items-center gap-3">
              <span
                className="inline-flex items-center rounded-full bg-brand-50 px-2 py-0.5 text-xs font-medium text-brand-700 ring-1 ring-inset ring-brand-600/20 dark:bg-brand-500/15 dark:text-brand-300 dark:ring-brand-400/25"
                data-testid="active-filters"
                aria-live="polite"
              >
                {t('filters.activeCount', { count: activeFilters })}
              </span>
              <button
                type="button"
                onClick={clearFilters}
                className="rounded text-xs font-semibold text-brand-700 underline-offset-2 hover:underline dark:text-brand-300"
                data-testid="clear-filters"
              >
                {t('filters.clearAll')}
              </button>
            </div>
          )}
        </div>

        <div className="space-y-3 px-4 py-3">
          {/* What — the text search (twice as wide), the kind, and whether the login is active. */}
          <section aria-labelledby="accounts-group-what">
            <h3 id="accounts-group-what" className="mb-1.5 h-4 text-[11px] font-semibold uppercase leading-4 tracking-wider text-slate-400 dark:text-slate-500">
              {t('filters.what')}
            </h3>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-12">
              <Field label={t('filters.search')} className="sm:col-span-2 lg:col-span-6">
                <div className="relative">
                  <Search className="pointer-events-none absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                  <Input className="h-[38px] ps-9" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('searchPlaceholder')} maxLength={100} aria-label={t('searchAria')} />
                </div>
              </Field>
              <Field label={t('filters.kind')} className="lg:col-span-3">
                <Select className="h-[38px]" value={kind} onChange={(e) => f.set({ kind: e.target.value, page: '' })} aria-label={t('filters.kind')}>
                  <option value="">{t('filters.anyKind')}</option>
                  {FILTER_KINDS.map((k) => <option key={k} value={k}>{t(`kindLabel.${k}`)}</option>)}
                </Select>
              </Field>
              <Field label={t('filters.active')} className="lg:col-span-3">
                <Select className="h-[38px]" value={active} onChange={(e) => f.set({ isActive: e.target.value, page: '' })} aria-label={t('filters.active')}>
                  <option value="">{t('filters.activeAny')}</option>
                  <option value="true">{t('filters.activeOnly')}</option>
                  <option value="false">{t('filters.inactiveOnly')}</option>
                </Select>
              </Field>
            </div>
          </section>

          {/* Who — the free/assigned state, the holder, the room the holder sits in. */}
          <section aria-labelledby="accounts-group-who">
            <h3 id="accounts-group-who" className="mb-1.5 h-4 text-[11px] font-semibold uppercase leading-4 tracking-wider text-slate-400 dark:text-slate-500">
              {t('filters.who')}
            </h3>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-12">
              <Field label={t('filters.status')} className="lg:col-span-4">
                <Select className="h-[38px]" value={assigned} onChange={(e) => f.set({ assigned: e.target.value, page: '' })} aria-label={t('filters.status')}>
                  <option value="">{t('filters.anyStatus')}</option>
                  <option value="free">{t('filters.free')}</option>
                  <option value="assigned">{t('filters.assigned')}</option>
                </Select>
              </Field>
              <Field label={t('filters.employee')} className="lg:col-span-4">
                <SearchableSelect
                  ariaLabel={t('filters.employee')}
                  options={employeeOpts}
                  value={employeeId}
                  onChange={(v) => {
                    setPickedEmployee(employeeOpts.find((o) => o.value === v) ?? null)
                    f.set({ employeeId: v, page: '' })
                  }}
                  onSearch={setEmployeeQ}
                  placeholder={t('filters.employeeSearch')}
                  selectPlaceholder={employees.isLoading ? t('filters.loadingEmployees') : t('filters.anyEmployee')}
                  notFound={employees.isError ? t('filters.employeesError') : t('filters.noEmployees')}
                />
              </Field>
              <Field label={t('filters.room')} className="lg:col-span-4">
                <Select className="h-[38px]" value={roomId} onChange={(e) => f.set({ roomId: e.target.value, page: '' })} aria-label={t('filters.room')} disabled={rooms.isError}>
                  <option value="">{t('filters.anyRoom')}</option>
                  {(rooms.data ?? []).map((r) => <option key={r.id} value={r.id}>{r.code}</option>)}
                </Select>
              </Field>
            </div>
          </section>

          {/* Flags — the two yes/no questions. The subcategory hint is a tooltip, not a second line: every
              control in this panel has to keep the same height, or the row stops lining up. */}
          <section aria-labelledby="accounts-group-flags">
            <h3 id="accounts-group-flags" className="mb-1.5 h-4 text-[11px] font-semibold uppercase leading-4 tracking-wider text-slate-400 dark:text-slate-500">
              {t('filters.flags')}
            </h3>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-12">
              <Field label={t('filters.subcategory')} className="lg:col-span-6">
                <Input
                  className="h-[38px]"
                  value={sub}
                  onChange={(e) => setSub(e.target.value)}
                  placeholder={t('filters.subcategoryPlaceholder')}
                  maxLength={100}
                  aria-label={t('filters.subcategory')}
                  title={t('filters.subcategoryHint')}
                />
              </Field>
              <Field label={t('filters.waBackup')} className="lg:col-span-6">
                <Select className="h-[38px]" value={wa} onChange={(e) => f.set({ isWhatsAppBackup: e.target.value, page: '' })} aria-label={t('filters.waBackup')}>
                  <option value="">{t('filters.waAny')}</option>
                  <option value="yes">{t('filters.waYes')}</option>
                  <option value="no">{t('filters.waNo')}</option>
                </Select>
              </Field>
            </div>
          </section>
        </div>

        {chips.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 border-t border-slate-100 px-4 py-2.5 dark:border-slate-700" data-testid="filter-chips">
            {chips.map((chip) => (
              <span
                key={chip.key}
                className="inline-flex max-w-full items-center gap-1 rounded-full border border-slate-200 bg-slate-50 py-0.5 pe-0.5 ps-2.5 text-xs dark:border-slate-700 dark:bg-slate-800"
              >
                <span className="font-medium text-slate-500 dark:text-slate-400">{chip.label}</span>
                {chip.value && (
                  <>
                    <span aria-hidden="true" className="text-slate-300 dark:text-slate-600">:</span>
                    <bdi className="inline-block max-w-[12rem] truncate align-middle font-medium text-slate-800 dark:text-slate-100">{chip.value}</bdi>
                  </>
                )}
                <button
                  type="button"
                  onClick={chip.remove}
                  aria-label={t('filters.chipRemove', { label: chip.label })}
                  title={t('filters.chipRemove', { label: chip.label })}
                  className="ms-0.5 rounded-full p-0.5 text-slate-400 transition hover:bg-slate-200 hover:text-slate-700 dark:hover:bg-slate-600"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}
          </div>
        )}
      </div>

      {canBulk && count > 0 && (
        <div className="mb-4 flex flex-wrap items-center gap-3 rounded-xl border border-brand-200 bg-brand-50 px-4 py-2.5 dark:border-brand-500/30 dark:bg-brand-500/10" data-testid="selection-bar">
          <span className="text-sm font-semibold text-brand-900 dark:text-brand-200" aria-live="polite">
            {t('selection.selected', { count })}
          </span>
          <Button size="sm" loading={activeBulk.isPending} disabled={bulkBusy}
            onClick={() => runBulk('active', t('bulk.confirmActive', { count }), () => activeBulk.mutateAsync({ ids, isActive: true }))}>
            <Power className="h-4 w-4" /> {t('bulk.setActive')}
          </Button>
          <Button size="sm" variant="secondary" loading={activeBulk.isPending} disabled={bulkBusy}
            onClick={() => runBulk('inactive', t('bulk.confirmInactive', { count }), () => activeBulk.mutateAsync({ ids, isActive: false }))}>
            <PowerOff className="h-4 w-4" /> {t('bulk.setInactive')}
          </Button>
          <Button size="sm" variant="secondary" loading={backupBulk.isPending} disabled={bulkBusy}
            onClick={() => runBulk('backup', t('bulk.confirmBackup', { count }), () => backupBulk.mutateAsync({ ids, isWhatsAppBackup: true }))}>
            <Star className="h-4 w-4" /> {t('bulk.markBackup')}
          </Button>
          <Button size="sm" variant="secondary" loading={backupBulk.isPending} disabled={bulkBusy}
            onClick={() => runBulk('unbackup', t('bulk.confirmUnbackup', { count }), () => backupBulk.mutateAsync({ ids, isWhatsAppBackup: false }))}>
            <StarOff className="h-4 w-4" /> {t('bulk.unmarkBackup')}
          </Button>
          <Button size="sm" variant="danger" loading={deleteBulk.isPending} disabled={bulkBusy}
            onClick={() => runBulk('delete', t('bulk.confirmDelete', { count }), () => deleteBulk.mutateAsync({ ids }))}>
            <Trash2 className="h-4 w-4" /> {t('bulk.delete')}
          </Button>
          <button type="button" onClick={() => setSelected([])} className="text-xs font-medium text-brand-800 underline-offset-2 hover:underline dark:text-brand-300">
            {t('selection.clear')}
          </button>
        </div>
      )}

      {outcome && <BulkResultPanel outcome={outcome} onClose={() => setOutcome(null)} />}

      {/* Phase 22 §1 — one short line: "30 free · 5 assigned". The note about what the count includes is a tooltip. */}
      <div
        className="mb-2 flex items-center gap-1.5 text-xs"
        data-testid="account-counts"
        title={t('counts.hint')}
      >
        <span className="font-semibold text-slate-700 dark:text-slate-200">
          {freeCount.data ? t('counts.free', { count: freeCount.data.total }) : t('counts.pending')}
        </span>
        <span aria-hidden="true" className="text-slate-300 dark:text-slate-600">·</span>
        <span className="font-semibold text-slate-700 dark:text-slate-200">
          {assignedCount.data ? t('counts.assigned', { count: assignedCount.data.total }) : t('counts.pending')}
        </span>
      </div>

      {/* One row's answer (delete / failed reveal) — above the table, so no cell ever grows a second line. */}
      {notice && (
        <div
          className={`mb-3 flex items-start gap-2 rounded-lg border px-3 py-2 text-xs ${
            notice.tone === 'ok'
              ? 'border-emerald-200 bg-emerald-50 text-emerald-900 dark:border-emerald-500/30 dark:bg-emerald-500/15 dark:text-emerald-200'
              : notice.tone === 'warn'
                ? 'border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/15 dark:text-amber-200'
                : 'border-red-200 bg-red-50 text-red-800 dark:border-red-500/30 dark:bg-red-500/15 dark:text-red-300'
          }`}
          role="status"
          data-testid="account-notice"
        >
          <span className="min-w-0 flex-1">{notice.text}</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            aria-label={t('bulk.close')}
            title={t('bulk.close')}
            className="shrink-0 rounded p-0.5 text-slate-400 transition hover:bg-white/60 hover:text-slate-700 dark:hover:bg-slate-700"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      <div className="card overflow-hidden">
        {list.isLoading ? <Spinner label={t('common:loading')} /> : list.isError ? <div className="p-4"><ErrorState bare error={list.error} onRetry={() => list.refetch()} /></div> : !list.data?.items.length ? <EmptyState title={t('emptyTitle')} hint={activeFilters > 0 ? t('emptyHintFiltered') : canWrite ? t('emptyHintAdmin') : undefined} /> : (
          <>
            {/*
              A FIXED table layout, inside the same scroll box TableWrap uses. Auto layout sized every column
              from its content, so one long address or one five-line sentence pushed the row wider than the
              page and clipped the Actions column to "De". With `table-fixed` the widths below are the truth:
              the table is exactly as wide as its box at 1280, and scrolls INSIDE this box below that.
            */}
            <div className="scrollbar-gutter-stable overflow-auto sm:max-h-[70dvh]" data-testid="accounts-table-wrap">
              <table className="table-sticky w-full min-w-[900px] table-fixed divide-y divide-slate-200">
                <thead>
                  <tr className="h-10">
                    {canBulk && (
                      <th scope="col" className="th w-10 px-2 text-center">
                        <input
                          ref={headBox}
                          type="checkbox"
                          className="h-4 w-4 rounded border-slate-300 accent-brand-600"
                          checked={allOnPageSelected}
                          onChange={togglePage}
                          aria-label={allOnPageSelected ? t('selection.clearPageSelectionAria') : t('selection.selectAllAria')}
                          title={t('selection.selectAllTitle')}
                        />
                      </th>
                    )}
                    {/*
                      Spec §1 widths. A table cannot honour `18% · 9% · 20% · 18% · 8% · 7%` AND `40px` + `90px`
                      at once: fixed layout hands any leftover to the px columns, which is exactly how Actions
                      came out 130px and got clipped before. So the percentages stay as the spec wrote them,
                      the two px columns stay exact, and the SLACK goes to Identifier — no width of its own,
                      so it absorbs it — which is also the column whose content is longest.
                      Password is the one exception at 9%, not 8%: eight dots plus the reveal eye need 68.8px
                      and 8% leaves 59.4px of content, so at 8% the eye was clipped by 3px.
                    */}
                    <SortTh className="w-[18%] px-3" label={t('colStatus')} title={sortTitle(t('colStatus'))} sortKey="inUse" natural="desc" {...th} />
                    <SortTh className="w-[9%] px-3" label={t('colKind')} title={sortTitle(t('colKind'))} sortKey="kind" {...th} />
                    <SortTh className="px-3" label={t('colIdentifier')} title={sortTitle(t('colIdentifier'))} sortKey="identifier" {...th} />
                    <SortTh className="w-[18%] px-3" label={t('colEmail')} title={sortTitle(t('colEmail'))} sortKey="email" {...th} />
                    <th scope="col" className="th w-[9%] px-1.5">{t('colPassword')}</th>
                    <SortTh className="w-[7%] px-2" label={t('colActive')} title={sortTitle(t('colActive'))} sortKey="isActive" {...th} />
                    {canWrite && <th scope="col" className="th w-[90px] min-w-[90px] pe-2 ps-0 text-end">{t('colActions')}</th>}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-700">
                  {list.data.items.map((a) => {
                    const holder = a.currentAssignment
                      ? `${t('statusBadge.assigned')} · ${a.currentAssignment.employee?.fullName ?? '—'} · ${a.currentAssignment.assignmentCode}`
                      : t('statusBadge.free')
                    const kindTitle = [t(`kindHint.${a.kind}`, { defaultValue: '' }), a.subcategory, a.isWhatsAppBackup ? t('waBackupTag') : '']
                      .filter(Boolean)
                      .join(' · ')
                    /**
                     * Phase 27 / FE-27 — a Gmail flagged as a WhatsApp backup that a live handover holds was bound
                     * AS that handover's backup (BE-27 sets currentAssignmentId on the linked row). Ordinary logins a
                     * handover holds show only "Assigned"; this one also says which handover it backs.
                     */
                    const backupFor = a.isWhatsAppBackup && a.currentAssignment ? a.currentAssignment : null
                    return (
                      <tr
                        key={a.id}
                        className={`h-[52px] transition-colors hover:bg-slate-50 dark:hover:bg-slate-800/60 ${selected.includes(a.id) ? 'bg-brand-50/60 dark:bg-brand-500/15' : ''}`}
                      >
                        {canBulk && (
                          <td className="h-[52px] px-2 align-middle">
                            <input
                              type="checkbox"
                              className="h-4 w-4 rounded border-slate-300 accent-brand-600"
                              checked={selected.includes(a.id)}
                              onChange={() => toggleRow(a.id)}
                              aria-label={t('selection.selectRowAria', { identifier: a.identifier })}
                            />
                          </td>
                        )}
                        {/* Status — free, or "Assigned · <employee>" + the code: ONE line, truncated, full text on hover. */}
                        <td className="h-[52px] overflow-hidden px-3 align-middle text-sm" title={holder}>
                          <div className="flex min-w-0 items-center gap-1.5">
                            {a.currentAssignment ? (
                              <>
                                <Badge tone="blue">{t('statusBadge.assigned')}</Badge>
                                <OneLine text={a.currentAssignment.employee?.fullName ?? '—'} className="min-w-0 text-xs text-slate-600 dark:text-slate-300" />
                                <Link
                                  to={`/assignments/${a.currentAssignment.id}`}
                                  className="code shrink-0 text-xs font-medium text-brand-700 hover:underline dark:text-brand-300"
                                >
                                  {a.currentAssignment.assignmentCode}
                                </Link>
                              </>
                            ) : (
                              <Badge tone="slate">{t('statusBadge.free')}</Badge>
                            )}
                          </div>
                        </td>
                        {/* Kind — the short label only; the sentence lives in the form and in this tooltip. */}
                        <td className="h-[52px] overflow-hidden px-3 align-middle text-sm" title={kindTitle}>
                          <Badge tone={a.kind === 'WHATSAPP' ? 'green' : a.kind === 'BITRIX' ? 'violet' : 'blue'}>
                            {t(`kindLabel.${a.kind}`, { defaultValue: a.kind })}
                          </Badge>
                        </td>
                        <td className="h-[52px] overflow-hidden px-3 align-middle text-sm">
                          <OneLine text={a.identifier} mono className="font-medium" />
                        </td>
                        <td className="h-[52px] overflow-hidden px-3 align-middle text-sm">
                          {a.email ? <OneLine text={a.email} mono className="text-slate-600 dark:text-slate-300" /> : <span className="text-slate-400">—</span>}
                          {/* Phase 27 / FE-27 — a Gmail bound AS the backup of a live handover says so, and links there. */}
                          {backupFor && (
                            <Link
                              to={`/assignments/${backupFor.id}`}
                              title={t('backupFor', { code: backupFor.assignmentCode })}
                              className="mt-0.5 block truncate text-[11px] font-medium text-brand-700 hover:underline dark:text-brand-300"
                            >
                              {t('backupFor', { code: backupFor.assignmentCode })}
                            </Link>
                          )}
                        </td>
                        <td className="h-[52px] overflow-hidden px-1.5 align-middle text-sm">
                          <PasswordCell account={a} canDecrypt={canDecrypt} onNotice={setNotice} />
                        </td>
                        <td className="h-[52px] overflow-hidden px-2 align-middle text-sm">
                          <Badge tone={a.isActive ? 'green' : 'slate'}>{a.isActive ? t('activePill.active') : t('activePill.inactive')}</Badge>
                        </td>
                        {canWrite && (
                          <td className="h-[52px] overflow-hidden pe-2 ps-0 align-middle">
                            <div className="flex items-center justify-end gap-1">
                              <button
                                type="button"
                                onClick={() => setForm(a)}
                                aria-label={`${t('common:edit')} — ${a.identifier}`}
                                title={`${t('common:edit')} — ${a.identifier}`}
                                className="inline-flex h-8 w-8 items-center justify-center rounded-md text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-700 dark:hover:text-slate-200"
                              >
                                <Pencil className="h-4 w-4" />
                              </button>
                              <DeleteAccountButton account={a} onNotice={setNotice} />
                            </div>
                          </td>
                        )}
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
            <Pagination page={list.data.page} pageSize={list.data.pageSize} total={list.data.total} onChange={setPage} />
          </>
        )}
      </div>
      {form && <AccountFormModal account={form === 'new' ? null : form} onClose={() => setForm(null)} onCreated={showNewest} />}
    </>
  )
}
