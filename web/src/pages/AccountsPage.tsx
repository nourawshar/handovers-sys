import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useLocation } from 'react-router-dom'
import { Eye, EyeOff, Pencil, Plus, Search, ShieldAlert, Trash2, X } from 'lucide-react'
import { decryptAccount, useAccounts, useDeleteAccount, useSaveAccount } from '@/api/hooks'
import type { Account, AccountSavePayload } from '@/api/types'
import { ApiError } from '@/api/client'
import { useAuthStore } from '@/store/auth'
import { isAdmin } from '@/lib/permissions'
import { useDebouncedValue, useListUrlState, useScrollRestore } from '@/hooks/listUrlState'
import { fmtDate } from '@/lib/utils'
import { SortTh, sortParams, useSort } from '@/components/SortHeader'
import { Badge, Button, EmptyState, ErrorState, Field, Input, PageHeader, Pagination, Select, Spinner, TableWrap, Textarea } from '@/components/ui'

const REVEAL_MS = 30_000

/** Kinds a user may create. WHATSAPP accounts are created automatically from the SIM number. */
const ACCOUNT_KINDS = ['GMAIL', 'BITRIX', 'OTHER'] as const
type AccountKind = (typeof ACCOUNT_KINDS)[number] | 'WHATSAPP'

/** Kinds that require a password on create (server enforces, contract §6.2). */
const PASSWORD_REQUIRED_KINDS: ReadonlySet<string> = new Set(['GMAIL', 'WHATSAPP', 'BITRIX'])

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
      {err && <span className="text-xs text-red-600">{err}</span>}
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
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" role="dialog" aria-modal="true" aria-label={isEdit ? t('accounts.form.titleEdit') : t('accounts.form.titleNew')}>
      <div className="w-full max-w-lg rounded-xl bg-white p-6 shadow-xl">
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-lg font-semibold text-slate-900">{isEdit ? t('accounts.form.titleEdit') : t('accounts.form.titleNew')}</h2>
          <button onClick={onClose} aria-label={t('common:close')} className="rounded p-1 text-slate-400 transition hover:bg-slate-100 hover:text-slate-700"><X className="h-5 w-5" /></button>
        </div>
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
          {err && <p className="text-sm text-red-600">{err}</p>}
        </div>
        <div className="mt-6 flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose}>{t('common:cancel')}</Button>
          <Button onClick={submit} loading={save.isPending} disabled={!identifier.trim() || (passwordRequired && !password)}>
            {isEdit ? t('accounts.form.save') : t('accounts.form.create')}
          </Button>
        </div>
      </div>
    </div>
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
        <p className={`mt-1 text-xs ${msg.tone === 'ok' ? 'text-emerald-600' : msg.tone === 'warn' ? 'text-amber-600' : 'text-red-600'}`}>{msg.text}</p>
      )}
    </div>
  )
}

export default function AccountsPage() {
  const { t } = useTranslation(['people', 'common'])
  const loc = useLocation()
  // Back from a row lands on the same scroll position in the same filtered list.
  useScrollRestore(loc.pathname)
  const user = useAuthStore((s) => s.user)
  /**
   * Phase 18 FE-18B — filters / sort / page live in the URL only (docs/PHASE_18_LIST_STATE.md), so Back from a
   * row, a reload (F5) and a copied link all show the same rows in the same order. No filter keeps a useState.
   */
  const f = useListUrlState(['q', 'kind', 'isActive', 'sort', 'order', 'page'])
  const urlQ = f.get('q')
  const kind = f.get('kind')
  /** `GET /accounts` takes `isActive=true|false`; '' is "any" and stays out of the URL. */
  const active = f.get('isActive')
  const page = Math.max(1, Number(f.get('page')) || 1)
  const setPage = (p: number) => f.set({ page: p > 1 ? p : '' })
  const { sort, order, toggle } = useSort('createdAt', 'desc')
  /** The box keeps the operator's characters; only the settled value is written, and page goes back to 1 with it. */
  const [q, setQ] = useState(urlQ)
  const dq = useDebouncedValue(q)
  useEffect(() => { if (dq !== urlQ) f.set({ q: dq, page: '' }) }, [dq]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (urlQ !== dq) setQ(urlQ) }, [urlQ]) // eslint-disable-line react-hooks/exhaustive-deps
  const list = useAccounts({ q: dq || undefined, kind: kind || undefined, isActive: active === '' ? undefined : active === 'true', ...sortParams(sort, order), page, pageSize: 25 })
  /** After creating, show the new row: newest first, page 1. */
  const showNewest = () => f.set({ sort: '', order: '', page: '' })
  const admin = isAdmin(user)
  const [form, setForm] = useState<Account | 'new' | null>(null)
  const th = { sort, order, onSort: toggle }
  const sortTitle = (label: string) => t('sortBy', { label })

  return (
    <>
      <PageHeader
        title={t('accounts.title')}
        subtitle={t('accounts.subtitle')}
        actions={admin && <Button onClick={() => setForm('new')}><Plus className="h-4 w-4" /> {t('accounts.new')}</Button>}
      />
      <div className="mb-4 flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-900">
        <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
        <span>{t('accounts.auditNote', { seconds: REVEAL_MS / 1000 })}</span>
      </div>
      {admin ? (
        <p className="mb-4 rounded-lg border border-slate-200 bg-slate-50 px-4 py-2 text-xs text-slate-600">
          {t('accounts.adminNote')}
        </p>
      ) : (
        <p className="mb-4 rounded-lg border border-sky-200 bg-sky-50 px-4 py-2 text-xs text-sky-900">
          {t('accounts.itOnlyNote')}
        </p>
      )}
      <div className="card mb-4 grid gap-3 p-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="relative lg:col-span-2">
          <Search className="pointer-events-none absolute start-3 top-2.5 h-4 w-4 text-slate-400" />
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('accounts.searchPlaceholder')} className="ps-9" maxLength={100} aria-label={t('accounts.searchAria')} />
        </div>
        <Select value={kind} onChange={(e) => f.set({ kind: e.target.value, page: '' })} aria-label={t('accounts.kindAria')}>
          <option value="">{t('accounts.allKinds')}</option>
          {(['GMAIL', 'BITRIX', 'OTHER', 'WHATSAPP'] as const).map((k) => <option key={k} value={k}>{t(`accountKind.${k}`)}</option>)}
        </Select>
        <Select value={active} onChange={(e) => f.set({ isActive: e.target.value, page: '' })} aria-label={t('accounts.activeAria')}>
          <option value="">{t('accounts.activeAny')}</option><option value="true">{t('accounts.activeYes')}</option><option value="false">{t('accounts.activeNo')}</option>
        </Select>
      </div>
      <div className="card overflow-hidden">
        {list.isLoading ? <Spinner label={t('common:loading')} /> : list.isError ? <div className="p-4"><ErrorState error={list.error} onRetry={() => list.refetch()} /></div> : !list.data?.items.length ? <EmptyState title={t('accounts.emptyTitle')} hint={admin ? t('accounts.emptyHintAdmin') : undefined} /> : (
          <>
            <TableWrap>
              <thead className="bg-slate-50"><tr>
                <SortTh label={t('accounts.colKind')} title={sortTitle(t('accounts.colKind'))} sortKey="kind" {...th} />
                <SortTh label={t('accounts.colIdentifier')} title={sortTitle(t('accounts.colIdentifier'))} sortKey="identifier" {...th} />
                <SortTh label={t('accounts.colEmail')} title={sortTitle(t('accounts.colEmail'))} sortKey="email" {...th} />
                <th className="th">{t('accounts.colPassword')}</th>
                <SortTh label={t('accounts.colActive')} title={sortTitle(t('accounts.colActive'))} sortKey="isActive" {...th} />
                <SortTh label={t('accounts.colCreated')} title={sortTitle(t('accounts.colCreated'))} sortKey="createdAt" {...th} />
                {admin && <th className="th">{t('accounts.colActions')}</th>}
              </tr></thead>
              <tbody className="divide-y divide-slate-100">
                {list.data.items.map((a) => (
                  <tr key={a.id} className="hover:bg-slate-50">
                    <td className="td">
                      <Badge tone={a.kind === 'WHATSAPP' ? 'green' : 'blue'}>{t(`accountKind.${a.kind}`, { defaultValue: a.kind })}</Badge>
                      {a.kind === 'WHATSAPP' && <div className="mt-0.5 text-xs text-slate-400">{t('accounts.waAuto')}</div>}
                      {a.subcategory && <div className="mt-0.5 text-xs text-slate-400">{a.subcategory}</div>}
                    </td>
                    <td className="td font-medium"><span dir="ltr">{a.identifier}</span></td>
                    <td className="td">{a.email ? <span dir="ltr">{a.email}</span> : '—'}</td>
                    <td className="td"><PasswordCell account={a} canDecrypt={admin} /></td>
                    <td className="td"><Badge tone={a.isActive ? 'green' : 'slate'}>{a.isActive ? t('status.ACTIVE') : t('status.LEFT')}</Badge></td>
                    <td className="td whitespace-nowrap text-xs text-slate-600">{a.createdAt ? fmtDate(a.createdAt, true) : '—'}</td>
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
