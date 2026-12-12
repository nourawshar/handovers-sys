import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useLocation } from 'react-router-dom'
import {
  AlertTriangle, CheckCircle2, Eye, EyeOff, Pencil, Plus, Power, PowerOff, Search, ShieldAlert, Star, StarOff, Trash2, X,
} from 'lucide-react'
import {
  decryptAccount, useAccounts, useBulkDeleteAccounts, useBulkSetAccountsActive, useBulkSetAccountsBackup,
  useDeleteAccount, useEmployee, useEmployees, useRooms, useSaveAccount,
} from '@/api/hooks'
import type { Account, AccountBulkSkipped, AccountSavePayload } from '@/api/types'
import { ApiError, errorText } from '@/api/client'
import { useAuthStore } from '@/store/auth'
import { isAdmin } from '@/lib/permissions'
import { useDebouncedValue, useListUrlState, useScrollRestore } from '@/hooks/listUrlState'
import { fmtDate } from '@/lib/utils'
import { SortTh, sortParams, useSort } from '@/components/SortHeader'
import {
  Badge, Button, Dialog, EmptyState, ErrorState, Field, Input, PageHeader, Pagination, SearchableSelect, Select, Spinner,
  TableWrap, Textarea,
} from '@/components/ui'

const REVEAL_MS = 30_000
const PAGE_SIZE = 25

/** Kinds a user may create. WHATSAPP accounts are created automatically from the SIM number. */
const ACCOUNT_KINDS = ['GMAIL', 'BITRIX', 'OTHER'] as const
type AccountKind = (typeof ACCOUNT_KINDS)[number] | 'WHATSAPP'

/** Kinds that require a password on create (server enforces, contract §6.2). */
const PASSWORD_REQUIRED_KINDS: ReadonlySet<string> = new Set(['GMAIL', 'WHATSAPP', 'BITRIX'])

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

/** Masked by default; Admin can reveal. Plaintext lives only in component state and auto-hides. */
function PasswordCell({ account, canDecrypt }: { account: Account; canDecrypt: boolean }) {
  const { t } = useTranslation('people')
  const [plain, setPlain] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  useEffect(() => {
    if (plain === null) return
    const timer = setTimeout(() => setPlain(null), REVEAL_MS)
    return () => clearTimeout(timer)
  }, [plain])

  const reveal = async () => {
    if (!window.confirm(t('accounts.revealConfirm', { identifier: account.identifier }))) return
    setBusy(true); setErr(null)
    try { setPlain(await decryptAccount(account.id)) } catch (e) { setErr((e as Error).message) } finally { setBusy(false) }
  }

  return (
    <div className="flex items-center gap-2">
      <span className="font-mono text-xs" dir="ltr">{plain ?? '••••••••••'}</span>
      {canDecrypt && (plain === null
        ? <Button size="sm" variant="ghost" loading={busy} onClick={reveal} aria-label={t('accounts.reveal')}><Eye className="h-4 w-4" /></Button>
        : <Button size="sm" variant="ghost" onClick={() => setPlain(null)} aria-label={t('accounts.hide')}><EyeOff className="h-4 w-4" /></Button>)}
      {err && <span className="text-xs text-red-600 dark:text-red-400">{err}</span>}
    </div>
  )
}

/** Create/edit modal (New account / Edit). Writes Admin-only in the caller. */
function AccountFormModal({ account, onClose, onCreated }: { account: Account | null; onClose: () => void; onCreated?: () => void }) {
  const { t } = useTranslation(['people', 'common'])
  const isEdit = !!account
  const save = useSaveAccount(account?.id)
  const [kind, setKind] = useState<AccountKind>((account?.kind as AccountKind) ?? 'GMAIL')
  const [subcategory, setSubcategory] = useState(account?.subcategory ?? '')
  const [identifier, setIdentifier] = useState(account?.identifier ?? '')
  const [email, setEmail] = useState(account?.email ?? '')
  const [password, setPassword] = useState('')
  const [isActive, setIsActive] = useState(account?.isActive ?? true)
  const [notes, setNotes] = useState(account?.notes ?? '')
  const [err, setErr] = useState<string | null>(null)

  const isWhatsApp = kind === 'WHATSAPP' // only reachable when editing an old auto-created account
  const passwordRequired = !isEdit && PASSWORD_REQUIRED_KINDS.has(kind)

  const submit = () => {
    setErr(null)
    const payload: AccountSavePayload = {
      kind, // an existing WHATSAPP account keeps its kind
      subcategory: subcategory.trim() || null,
      identifier: identifier.trim(),
      email: email.trim() || null,
      notes: notes.trim() || null,
      ...(password ? { password } : {}),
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
        <Button onClick={submit} loading={save.isPending} disabled={!identifier.trim() || (passwordRequired && !password)}>
          {isEdit ? t('accounts.form.save') : t('accounts.form.create')}
        </Button>
      </>}
    >
        <div className="grid gap-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label={t('accounts.form.kind')} required>
              <Select value={kind} onChange={(e) => setKind(e.target.value as AccountKind)} aria-label={t('accounts.form.kind')} disabled={isWhatsApp}>
                {isWhatsApp && <option value="WHATSAPP">{t('accountKind.WHATSAPP')}</option>}
                {ACCOUNT_KINDS.map((k) => <option key={k} value={k}>{t(`accountKind.${k}`)}</option>)}
              </Select>
            </Field>
            <Field label={t('accounts.form.subcategory')}>
              <Input value={subcategory} onChange={(e) => setSubcategory(e.target.value)} placeholder={t('accounts.form.optional')} />
            </Field>
          </div>
          {isWhatsApp && <p className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600">{t('accounts.waAuto')}</p>}
          <Field label={t('accounts.form.identifier')} required hint={isWhatsApp ? t('accounts.form.identifierHintSim') : t('accounts.form.identifierHintOther')}>
            <Input value={identifier} onChange={(e) => setIdentifier(e.target.value)} placeholder={isWhatsApp ? t('accounts.form.identifierPlaceholderSim') : t('accounts.form.identifierPlaceholderOther')} dir="ltr" autoFocus />
          </Field>
          <Field label={t('accounts.form.email')}>
            <Input value={email} onChange={(e) => setEmail(e.target.value)} placeholder="account@example.com" dir="ltr" />
          </Field>
          <Field
            label={t('accounts.form.password')}
            required={passwordRequired}
            hint={isEdit ? t('accounts.form.passwordHintEdit') : undefined}
          >
            <Input type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder={isEdit ? t('accounts.form.passwordPlaceholderEdit') : t('accounts.form.passwordPlaceholderNew')} dir="ltr" />
          </Field>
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

/** Delete with confirmation; surfaces 204 / soft-delete / 409 distinctly. Admin-only caller. */
function DeleteAccountButton({ account }: { account: Account }) {
  const { t } = useTranslation(['people', 'common'])
  const del = useDeleteAccount(account.id)
  const [msg, setMsg] = useState<{ tone: 'ok' | 'warn' | 'err'; text: string } | null>(null)

  const confirm = () => {
    if (!window.confirm(t('accounts.deleteConfirm', { identifier: account.identifier }))) return
    setMsg(null)
    del.mutate(undefined, {
      onSuccess: (r) => {
        setMsg(r.softDeleted
          ? { tone: 'warn', text: t('accounts.deleteSoft', { identifier: account.identifier }) }
          : { tone: 'ok', text: t('accounts.deleteOk', { identifier: account.identifier }) })
      },
      onError: (e) => {
        const status = (e as ApiError).status
        setMsg(status === 409
          ? { tone: 'err', text: t('accounts.deleteBlocked', { identifier: account.identifier }) }
          : { tone: 'err', text: (e as Error).message })
      },
    })
  }

  return (
    <div>
      <Button size="sm" variant="danger" onClick={confirm} loading={del.isPending}><Trash2 className="h-3.5 w-3.5" /> {t('common:delete')}</Button>
      {msg && (
        <p className={`mt-1 text-xs ${msg.tone === 'ok' ? 'text-emerald-600 dark:text-emerald-400' : msg.tone === 'warn' ? 'text-amber-600 dark:text-amber-400' : 'text-red-600 dark:text-red-400'}`}>{msg.text}</p>
      )}
    </div>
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
  const admin = isAdmin(user)
  /** The three bulk routes are ADMIN/MANAGER on the server; the page itself is Admin-only today. */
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
  if (kind) chips.push({ key: 'kind', label: t('filters.kind'), value: t(`people:accountKind.${kind}`), remove: () => f.set({ kind: '', page: '' }) })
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

  return (
    <>
      <PageHeader
        title={t('title')}
        subtitle={t('subtitle')}
        actions={admin && <Button onClick={() => setForm('new')}><Plus className="h-4 w-4" /> {t('new')}</Button>}
      />
      <div className="mb-4 flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/15 dark:text-amber-200">
        <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
        <span>{t('auditNote', { seconds: REVEAL_MS / 1000 })}</span>
      </div>
      {admin ? (
        <p className="mb-4 rounded-lg border border-slate-200 bg-slate-50 px-4 py-2 text-xs text-slate-600 dark:border-slate-700 dark:bg-slate-800/60 dark:text-slate-300">
          {t('adminNote')}
        </p>
      ) : (
        <p className="mb-4 rounded-lg border border-sky-200 bg-sky-50 px-4 py-2 text-xs text-sky-900 dark:border-sky-500/30 dark:bg-sky-500/15 dark:text-sky-200">
          {t('itOnlyNote')}
        </p>
      )}

      {/* Phase 21 FE-21A — the filter card: header strip with the count + Clear all, three groups, then chips. */}
      <div className="card mb-4 p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <h2 className="text-xs font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">{t('filters.heading')}</h2>
          {activeFilters === 0 ? (
            <span className="text-xs text-slate-400 dark:text-slate-500" data-testid="active-filters" aria-live="polite">
              {t('filters.noActive')}
            </span>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <span
                className="inline-flex items-center rounded-full bg-brand-50 px-2 py-0.5 text-xs font-medium text-brand-700 ring-1 ring-inset ring-brand-600/20 dark:bg-brand-500/15 dark:text-brand-300 dark:ring-brand-400/25"
                data-testid="active-filters"
                aria-live="polite"
              >
                {t('filters.active', { count: activeFilters })}
              </span>
              <button
                type="button"
                onClick={clearFilters}
                className="text-xs font-medium text-slate-600 underline-offset-2 hover:text-brand-700 hover:underline dark:text-slate-300"
              >
                {t('filters.clearAll')}
              </button>
            </div>
          )}
        </div>

        <div className="space-y-4">
          {/* What — search, kind, subcategory. */}
          <section aria-labelledby="accounts-group-what">
            <h3 id="accounts-group-what" className="mb-2 flex items-center gap-2 text-[11px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500">
              <span>{t('filters.what')}</span>
              <span aria-hidden="true" className="h-px flex-1 bg-slate-100 dark:bg-slate-700" />
            </h3>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <Field label={t('filters.search')} className="sm:col-span-2">
                <div className="relative">
                  <Search className="pointer-events-none absolute start-3 top-2.5 h-4 w-4 text-slate-400" />
                  <Input className="h-[38px] ps-9" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('searchPlaceholder')} maxLength={100} aria-label={t('searchAria')} />
                </div>
              </Field>
              <Field label={t('filters.kind')}>
                <Select className="h-[38px]" value={kind} onChange={(e) => f.set({ kind: e.target.value, page: '' })} aria-label={t('filters.kind')}>
                  <option value="">{t('filters.anyKind')}</option>
                  {FILTER_KINDS.map((k) => <option key={k} value={k}>{t(`people:accountKind.${k}`)}</option>)}
                </Select>
              </Field>
              <Field label={t('filters.subcategory')} hint={t('filters.subcategoryHint')}>
                <Input className="h-[38px]" value={sub} onChange={(e) => setSub(e.target.value)} placeholder={t('filters.subcategoryPlaceholder')} maxLength={100} aria-label={t('filters.subcategory')} />
              </Field>
            </div>
          </section>

          {/* Who — the free/assigned state, the holder, the room the holder sits in. */}
          <section aria-labelledby="accounts-group-who">
            <h3 id="accounts-group-who" className="mb-2 flex items-center gap-2 text-[11px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500">
              <span>{t('filters.who')}</span>
              <span aria-hidden="true" className="h-px flex-1 bg-slate-100 dark:bg-slate-700" />
            </h3>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              <Field label={t('filters.status')}>
                <Select className="h-[38px]" value={assigned} onChange={(e) => f.set({ assigned: e.target.value, page: '' })} aria-label={t('filters.status')}>
                  <option value="">{t('filters.anyStatus')}</option>
                  <option value="free">{t('filters.free')}</option>
                  <option value="assigned">{t('filters.assigned')}</option>
                </Select>
              </Field>
              <Field label={t('filters.employee')}>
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
              <Field label={t('filters.room')}>
                <Select className="h-[38px]" value={roomId} onChange={(e) => f.set({ roomId: e.target.value, page: '' })} aria-label={t('filters.room')} disabled={rooms.isError}>
                  <option value="">{t('filters.anyRoom')}</option>
                  {(rooms.data ?? []).map((r) => <option key={r.id} value={r.id}>{r.code}</option>)}
                </Select>
              </Field>
            </div>
          </section>

          {/* Flags — the two yes/no questions the accounts list has always had. */}
          <section aria-labelledby="accounts-group-flags">
            <h3 id="accounts-group-flags" className="mb-2 flex items-center gap-2 text-[11px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500">
              <span>{t('filters.flags')}</span>
              <span aria-hidden="true" className="h-px flex-1 bg-slate-100 dark:bg-slate-700" />
            </h3>
            <div className="grid gap-3 rounded-lg border border-slate-200 bg-slate-50/60 p-3 dark:border-slate-700 dark:bg-slate-800/40 sm:grid-cols-2 lg:max-w-xl">
              <Field label={t('filters.active')}>
                <Select className="h-[38px]" value={active} onChange={(e) => f.set({ isActive: e.target.value, page: '' })} aria-label={t('filters.active')}>
                  <option value="">{t('filters.activeAny')}</option>
                  <option value="true">{t('filters.activeOnly')}</option>
                  <option value="false">{t('filters.inactiveOnly')}</option>
                </Select>
              </Field>
              <Field label={t('filters.waBackup')}>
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
          <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-slate-100 pt-3 dark:border-slate-700" data-testid="filter-chips">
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

      {/* Phase 21 FE-21A §4 — the split, counted with the same filters the rows use (Status left out of both). */}
      <div className="mb-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs" data-testid="account-counts">
        <span className="font-semibold text-slate-700 dark:text-slate-200">
          {freeCount.data ? t('counts.free', { count: freeCount.data.total }) : t('counts.pending')}
        </span>
        <span aria-hidden="true" className="text-slate-300 dark:text-slate-600">·</span>
        <span className="font-semibold text-slate-700 dark:text-slate-200">
          {assignedCount.data ? t('counts.assigned', { count: assignedCount.data.total }) : t('counts.pending')}
        </span>
        <span className="text-slate-400 dark:text-slate-500">{t('counts.hint')}</span>
      </div>

      <div className="card overflow-hidden">
        {list.isLoading ? <Spinner label={t('common:loading')} /> : list.isError ? <div className="p-4"><ErrorState bare error={list.error} onRetry={() => list.refetch()} /></div> : !list.data?.items.length ? <EmptyState title={t('emptyTitle')} hint={activeFilters > 0 ? t('emptyHintFiltered') : admin ? t('emptyHintAdmin') : undefined} /> : (
          <>
            <TableWrap>
              <thead className="bg-slate-50">
                <tr>
                  {canBulk && (
                    <th className="th w-10">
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
                  {/* Phase 21 — the badge column, sorted by the holding assignment (`sort=inUse`). */}
                  <SortTh label={t('colStatus')} title={sortTitle(t('colStatus'))} sortKey="inUse" natural="desc" {...th} />
                  <SortTh label={t('colKind')} title={sortTitle(t('colKind'))} sortKey="kind" {...th} />
                  <SortTh label={t('colIdentifier')} title={sortTitle(t('colIdentifier'))} sortKey="identifier" {...th} />
                  <SortTh label={t('colEmail')} title={sortTitle(t('colEmail'))} sortKey="email" {...th} />
                  <th className="th">{t('colPassword')}</th>
                  <SortTh label={t('colActive')} title={sortTitle(t('colActive'))} sortKey="isActive" {...th} />
                  <SortTh label={t('colCreated')} title={sortTitle(t('colCreated'))} sortKey="createdAt" {...th} />
                  {admin && <th className="th">{t('colActions')}</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-700">
                {list.data.items.map((a) => (
                  <tr key={a.id} className={`hover:bg-slate-50 dark:hover:bg-slate-800/60 ${selected.includes(a.id) ? 'bg-brand-50/60 dark:bg-brand-500/15' : ''}`}>
                    {canBulk && (
                      <td className="td">
                        <input
                          type="checkbox"
                          className="h-4 w-4 rounded border-slate-300 accent-brand-600"
                          checked={selected.includes(a.id)}
                          onChange={() => toggleRow(a.id)}
                          aria-label={t('selection.selectRowAria', { identifier: a.identifier })}
                        />
                      </td>
                    )}
                    <td className="td">
                      {a.currentAssignment ? (
                        <div className="flex flex-col items-start gap-0.5">
                          <Badge tone="blue">{t('statusBadge.assigned')}</Badge>
                          <span className="text-xs text-slate-700 dark:text-slate-300">{a.currentAssignment.employee?.fullName ?? '—'}</span>
                          <Link to={`/assignments/${a.currentAssignment.id}`} className="font-mono text-xs text-brand-700 hover:underline dark:text-brand-300" dir="ltr">
                            {a.currentAssignment.assignmentCode}
                          </Link>
                        </div>
                      ) : (
                        <Badge tone="slate">{t('statusBadge.free')}</Badge>
                      )}
                    </td>
                    <td className="td">
                      <Badge tone={a.kind === 'WHATSAPP' ? 'green' : 'blue'}>{t(`people:accountKind.${a.kind}`, { defaultValue: a.kind })}</Badge>
                      {a.kind === 'WHATSAPP' && <div className="mt-0.5 text-xs text-slate-400">{t('people:accounts.waAuto')}</div>}
                      {a.subcategory && <div className="mt-0.5 text-xs text-slate-400">{a.subcategory}</div>}
                      {a.isWhatsAppBackup && <div className="mt-1"><Badge tone="violet">{t('waBackupTag')}</Badge></div>}
                    </td>
                    <td className="td font-medium"><span dir="ltr">{a.identifier}</span></td>
                    <td className="td">{a.email ? <span dir="ltr">{a.email}</span> : '—'}</td>
                    <td className="td"><PasswordCell account={a} canDecrypt={admin} /></td>
                    <td className="td"><Badge tone={a.isActive ? 'green' : 'slate'}>{a.isActive ? t('people:status.ACTIVE') : t('people:status.LEFT')}</Badge></td>
                    <td className="td whitespace-nowrap text-xs text-slate-600 dark:text-slate-400">{a.createdAt ? fmtDate(a.createdAt, true) : '—'}</td>
                    {admin && (
                      <td className="td">
                        <div className="flex items-start gap-2">
                          <Button size="sm" variant="secondary" onClick={() => setForm(a)}><Pencil className="h-3.5 w-3.5" /> {t('common:edit')}</Button>
                          <DeleteAccountButton account={a} />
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
      {form && <AccountFormModal account={form === 'new' ? null : form} onClose={() => setForm(null)} onCreated={showNewest} />}
    </>
  )
}
