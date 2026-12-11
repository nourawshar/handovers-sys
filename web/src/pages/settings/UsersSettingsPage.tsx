import { useEffect, useState } from 'react'
import { useLocation } from 'react-router-dom'
import { Trans, useTranslation } from 'react-i18next'
import { KeyRound, Pencil, Plus, Search, Trash2 } from 'lucide-react'
import { useDeleteUser, useResetUserPassword, useRooms, useSaveUser, useUsers } from '@/api/hooks'
import type { UserSavePayload } from '@/api/types'
import type { User } from '@/api/types'
import type { Role } from '@/api/types'
import { ApiError } from '@/api/client'
import { ApiErrorBanner } from '@/components/ApiErrorBanner'
import { useAuthStore } from '@/store/auth'
import { useDebouncedValue, useListUrlState, useScrollRestore } from '@/hooks/listUrlState'
import { fmtDate } from '@/lib/utils'
import { SortTh, sortParams, useSort } from '@/components/SortHeader'
import { Badge, Button, EmptyState, Field, Input, PageHeader, SearchableSelect, Select, Spinner, TableWrap } from '@/components/ui'
import { FailState, Pager, roleLabel, sortTitle } from './settingsUi'

const ROLES: Role[] = ['ADMIN', 'MANAGER', 'TEAM_LEADER', 'CALL_CENTER_MANAGER']

/** Create/edit modal. `user` null → create; otherwise edit (username + password are create-only). */
function UserFormModal({ user, onClose, currentUserId }: { user: User | null; onClose: () => void; currentUserId?: string }) {
  const { t } = useTranslation(['settings', 'common', 'nav'])
  const isEdit = !!user
  const save = useSaveUser(user?.id)
  const rooms = useRooms()
  const isSelf = isEdit && user.id === currentUserId

  const [username, setUsername] = useState(user?.username ?? '')
  const [fullName, setFullName] = useState(user?.fullName ?? '')
  const [password, setPassword] = useState('')
  const [role, setRole] = useState<Role>(user?.role ?? 'MANAGER')
  const [roomId, setRoomId] = useState(user?.roomId ?? '')
  const [isActive, setIsActive] = useState(user?.isActive ?? true)
  const [error, setError] = useState<unknown>(null)
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({})

  const needsRoom = role === 'TEAM_LEADER'
  const title = isEdit ? t('users.editTitle', { name: user?.fullName }) : t('users.newTitle')

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setError(null)
    setFieldErrors({})
    if (!fullName.trim()) { setFieldErrors({ fullName: t('users.validation.fullNameRequired') }); return }
    if (needsRoom && !roomId) { setFieldErrors({ roomId: t('users.validation.roomRequired') }); return }
    if (!isEdit && !password) { setFieldErrors({ password: t('users.validation.passwordRequired') }); return }
    if (!isEdit && password.length < 10) { setFieldErrors({ password: t('users.validation.passwordMin') }); return }
    const payload: UserSavePayload = {
      fullName: fullName.trim(),
      role,
      ...(needsRoom ? { roomId } : {}),
      ...(isEdit ? { isActive } : {}),
    }
    if (!isEdit) {
      payload.username = username.trim()
      payload.password = password
    }
    try {
      await save.mutateAsync(payload)
      onClose()
    } catch (err) {
      setError(err)
      if (err instanceof ApiError) setFieldErrors(err.fieldErrors)
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-slate-900/50 p-4 sm:p-8" role="dialog" aria-modal aria-label={title}>
      <form onSubmit={submit} className="card mt-4 w-full max-w-lg gap-4">
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
          <h2 className="text-lg font-semibold text-slate-900">{title}</h2>
          <Button type="button" variant="ghost" size="sm" onClick={onClose} aria-label={t('common:close')}>✕</Button>
        </div>
        <div className="grid gap-4 px-5 py-4">
          {isEdit ? (
            <Field label={t('users.username')} hint={t('users.usernameLockedHint')}>
              <Input value={user.username} disabled className="bg-slate-50 font-mono text-xs" />
            </Field>
          ) : (
            <Field label={t('users.username')} required hint={t('users.usernameHint')} error={fieldErrors.username}>
              <Input value={username} onChange={(e) => setUsername(e.target.value)} placeholder={t('users.usernamePlaceholder')} autoFocus invalid={!!fieldErrors.username} />
            </Field>
          )}
          <Field label={t('users.fullName')} required error={fieldErrors.fullName}>
            <Input value={fullName} onChange={(e) => setFullName(e.target.value)} placeholder={t('users.fullNamePlaceholder')} invalid={!!fieldErrors.fullName} />
          </Field>
          <Field label={t('users.role')} required hint={isSelf ? t('users.roleSelfHint') : undefined} error={fieldErrors.role}>
            <Select value={role} onChange={(e) => setRole(e.target.value as Role)} aria-label={t('users.role')} disabled={isSelf}>
              {ROLES.map((r) => <option key={r} value={r}>{roleLabel(t, r)}</option>)}
            </Select>
          </Field>
          <Field
            label={t('common:room')}
            required={needsRoom}
            hint={needsRoom ? t('users.roomHintLeader') : t('users.roomHintOther')}
            error={fieldErrors.roomId}
          >
            <SearchableSelect
              ariaLabel={t('common:room')}
              options={(rooms.data ?? []).map((r) => ({ value: r.id, label: `${r.code}${r.teamType ? ` · ${r.teamType}` : ''}` }))}
              value={roomId}
              onChange={setRoomId}
              disabled={!needsRoom}
              placeholder={t('users.roomSearchPlaceholder')}
              selectPlaceholder={needsRoom ? t('users.selectRoom') : t('users.noRoom')}
              notFound={t('common:notFound')}
            />
          </Field>
          {isEdit ? (
            <Field label={t('users.activeField')} hint={isSelf ? t('users.selfDeactivateHint') : undefined}>
              <label className="flex items-center gap-2 text-sm font-medium text-slate-800">
                <input type="checkbox" className="h-4 w-4 rounded border-slate-300 text-brand-600" checked={isActive} disabled={isSelf} onChange={(e) => setIsActive(e.target.checked)} />
                {t('users.canSignIn')}
              </label>
            </Field>
          ) : (
            <Field label={t('users.password')} required hint={t('users.passwordHint')} error={fieldErrors.password}>
              <Input type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder={t('users.passwordPlaceholder')} invalid={!!fieldErrors.password} />
            </Field>
          )}
        </div>
        <div className="flex items-center justify-end gap-2 border-t border-slate-200 px-5 py-4">
          {error instanceof Error && (
            <ApiErrorBanner
              className="me-auto px-3 py-2 text-xs"
              error={error}
              onDismiss={() => { setError(null); setFieldErrors({}) }}
            />
          )}
          <Button type="button" variant="secondary" onClick={onClose}>{t('common:cancel')}</Button>
          <Button type="submit" variant="primary" loading={save.isPending}>{isEdit ? t('saveChanges') : t('users.createUser')}</Button>
        </div>
      </form>
    </div>
  )
}

/** Single password field → PATCH /users/:id/password (revokes the user's sessions server-side). */
function ResetPasswordModal({ user, onClose }: { user: User; onClose: () => void }) {
  const { t } = useTranslation('settings')
  const reset = useResetUserPassword(user.id)
  const [password, setPassword] = useState('')
  const [error, setError] = useState<unknown>(null)
  const [fieldError, setFieldError] = useState<string | undefined>()

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setError(null)
    setFieldError(undefined)
    if (password.length < 10) { setFieldError(t('users.validation.passwordMin')); return }
    try {
      await reset.mutateAsync(password)
      onClose()
    } catch (err) {
      setError(err)
      if (err instanceof ApiError) setFieldError(err.fieldErrors.password)
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-slate-900/50 p-4 sm:p-8" role="dialog" aria-modal aria-label={t('users.resetAria', { name: user.fullName })}>
      <form onSubmit={submit} className="card mt-4 w-full max-w-md gap-4">
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
          <h2 className="text-lg font-semibold text-slate-900">{t('users.resetTitle')}</h2>
          <Button type="button" variant="ghost" size="sm" onClick={onClose} aria-label={t('common:close')}>✕</Button>
        </div>
        <div className="grid gap-4 px-5 py-4">
          <p className="text-sm text-slate-600">
            <Trans ns="settings" i18nKey="users.resetIntro" values={{ name: user.fullName }}
              components={{ name: <b /> }} />
          </p>
          <Field label={t('users.newPassword')} required hint={t('users.passwordMinHint')} error={fieldError}>
            <Input type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder={t('users.passwordPlaceholder')} autoFocus invalid={!!fieldError} />
          </Field>
        </div>
        <div className="flex items-center justify-end gap-2 border-t border-slate-200 px-5 py-4">
          {error instanceof Error && (
            <ApiErrorBanner
              className="me-auto px-3 py-2 text-xs"
              error={error}
              onDismiss={() => { setError(null); setFieldError(undefined) }}
            />
          )}
          <Button type="button" variant="secondary" onClick={onClose}>{t('common:cancel')}</Button>
          <Button type="submit" variant="primary" loading={reset.isPending}>{t('users.setPassword')}</Button>
        </div>
      </form>
    </div>
  )
}

/** Delete (deactivate) with confirmation. The 409 (self-deactivate guard) is surfaced distinctly. */
function DeleteUserButton({ user, currentUserId, onMessage }: { user: User; currentUserId?: string; onMessage: (m: { kind: 'info' | 'warn'; text: string }) => void }) {
  const { t } = useTranslation('settings')
  const del = useDeleteUser(user.id)
  const isSelf = user.id === currentUserId
  const handle = async () => {
    if (isSelf) { onMessage({ kind: 'warn', text: t('users.selfDeleteWarn') }); return }
    if (!window.confirm(t('users.confirmDeactivate', { name: user.fullName }))) return
    try {
      await del.mutateAsync()
      onMessage({ kind: 'info', text: t('users.deactivated', { name: user.fullName }) })
    } catch (err) {
      const status = (err as { status?: number }).status
      onMessage(status === 409
        ? { kind: 'warn', text: t('users.deactivateSelf', { name: user.fullName }) }
        : { kind: 'warn', text: t('users.deactivateFailed', { message: (err as Error).message }) })
    }
  }
  return (
    <Button size="sm" variant="ghost" className="text-red-600 hover:bg-red-50" onClick={handle} loading={del.isPending} disabled={isSelf} aria-label={t('users.deleteAria', { name: user.fullName })}>
      <Trash2 className="h-4 w-4" />
    </Button>
  )
}

export default function UsersSettingsPage() {
  const { t } = useTranslation(['settings', 'common', 'nav'])
  const currentUser = useAuthStore((s) => s.user)
  const loc = useLocation()
  // Back from a user row lands on the same scroll position in the same filtered list.
  useScrollRestore(loc.pathname)
  /**
   * Phase 18 FE-18B — the URL is the only copy of every filter (docs/PHASE_18_LIST_STATE.md), so Back, a
   * reload and a copied link show the same users in the same order. `role` / `isActive` are validated here
   * because `GET /users` answers 400 for a value outside its enums — a typo'd link lands on the plain list.
   */
  const f = useListUrlState(['q', 'role', 'isActive', 'sort', 'order', 'page'])
  const urlQ = f.get('q')
  const rawRole = f.get('role')
  const role = (ROLES as readonly string[]).includes(rawRole) ? rawRole : ''
  const rawActive = f.get('isActive')
  const active = rawActive === 'true' || rawActive === 'false' ? rawActive : ''
  const page = Math.max(1, Number(f.get('page')) || 1)
  const setPage = (p: number) => f.set({ page: p > 1 ? p : '' })
  const { sort, order, toggle } = useSort('createdAt', 'desc')
  /** The box keeps the operator's characters; only the settled value is written, and page goes back to 1 with it. */
  const [q, setQ] = useState(urlQ)
  const dq = useDebouncedValue(q)
  useEffect(() => { if (dq !== urlQ) f.set({ q: dq, page: '' }) }, [dq]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (urlQ !== dq) setQ(urlQ) }, [urlQ]) // eslint-disable-line react-hooks/exhaustive-deps
  const list = useUsers({
    q: dq || undefined,
    role: role || undefined,
    isActive: active === '' ? undefined : active === 'true',
    ...sortParams(sort, order),
    page,
    pageSize: 25,
  })

  const [form, setForm] = useState<User | 'new' | null>(null)
  const [resetUser, setResetUser] = useState<User | null>(null)
  const [message, setMessage] = useState<{ kind: 'info' | 'warn'; text: string } | null>(null)

  const colName = t('common:name')
  const colUsername = t('users.username')
  const colRole = t('users.role')
  const colCreated = t('users.created')

  return (
    <>
      <PageHeader
        title={t('users.title')}
        subtitle={t('users.subtitle')}
        actions={<Button variant="primary" onClick={() => setForm('new')}><Plus className="h-4 w-4" /> {t('users.newUser')}</Button>}
      />
      {message && (
        <div className={`mb-4 flex items-center gap-2 rounded-lg border px-4 py-3 text-xs ${message.kind === 'warn' ? 'border-red-200 bg-red-50 text-red-900' : 'border-emerald-200 bg-emerald-50 text-emerald-900'}`}>
          {message.text}
          <button className="ms-auto text-slate-400 hover:text-slate-600" onClick={() => setMessage(null)} aria-label={t('common:dismiss')}>✕</button>
        </div>
      )}
      <div className="card mb-4 grid gap-3 p-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="relative sm:col-span-2">
          <Search className="pointer-events-none absolute start-3 top-2.5 h-4 w-4 text-slate-400" />
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('users.searchPlaceholder')} className="ps-9" maxLength={100} aria-label={t('users.searchAria')} />
        </div>
        <Select value={role} onChange={(e) => f.set({ role: e.target.value, page: '' })} aria-label={t('users.roleFilterAria')}>
          <option value="">{t('users.anyRole')}</option>
          {ROLES.map((r) => <option key={r} value={r}>{roleLabel(t, r)}</option>)}
        </Select>
        <Select value={active} onChange={(e) => f.set({ isActive: e.target.value, page: '' })} aria-label={t('users.statusFilterAria')}>
          <option value="">{t('users.anyStatus')}</option>
          <option value="true">{t('users.active')}</option>
          <option value="false">{t('users.inactive')}</option>
        </Select>
      </div>
      <div className="card overflow-hidden">
        {list.isLoading ? <Spinner label={t('common:loading')} /> : list.isError ? (
          <div className="p-4"><FailState error={list.error} onRetry={() => list.refetch()} /></div>
        ) : !list.data?.items.length ? (
          <EmptyState title={t('users.noUsers')} action={<Button variant="secondary" size="sm" onClick={() => setForm('new')}><Plus className="h-4 w-4" /> {t('users.newUser')}</Button>} />
        ) : (
          <>
            <TableWrap>
              <thead className="bg-slate-50">
                <tr>
                  <SortTh label={colName} title={sortTitle(t, colName)} sortKey="fullName" sort={sort} order={order} onSort={toggle} />
                  <SortTh label={colUsername} title={sortTitle(t, colUsername)} sortKey="username" sort={sort} order={order} onSort={toggle} />
                  <SortTh label={colRole} title={sortTitle(t, colRole)} sortKey="role" sort={sort} order={order} onSort={toggle} />
                  <th className="th">{t('common:room')}</th><th className="th">{t('common:status')}</th><th className="th">{t('users.lastLogin')}</th>
                  <SortTh label={colCreated} title={sortTitle(t, colCreated)} sortKey="createdAt" sort={sort} order={order} onSort={toggle} />
                  <th className="th">{t('common:actions')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {list.data.items.map((u) => (
                  <tr key={u.id} className="hover:bg-slate-50">
                    <td className="td font-medium text-slate-900">{u.fullName}{u.id === currentUser?.id && <span className="ms-1 text-xs text-slate-400">{t('users.you')}</span>}</td>
                    <td className="td code text-xs">{u.username}</td>
                    <td className="td"><Badge tone="blue">{roleLabel(t, u.role)}</Badge></td>
                    <td className="td">{u.room?.code ?? '—'}</td>
                    <td className="td">{u.isActive === false ? <Badge>{t('users.inactive')}</Badge> : <Badge tone="green">{t('users.active')}</Badge>}</td>
                    <td className="td">{fmtDate(u.lastLoginAt, true)}</td>
                    <td className="td whitespace-nowrap text-xs">{u.createdAt ? fmtDate(u.createdAt) : '—'}</td>
                    <td className="td">
                      <div className="flex gap-1">
                        <Button size="sm" variant="ghost" onClick={() => setForm(u)} aria-label={t('users.editAria', { name: u.fullName })}><Pencil className="h-4 w-4" /></Button>
                        <Button size="sm" variant="ghost" onClick={() => setResetUser(u)} aria-label={t('users.resetAria', { name: u.fullName })} title={t('users.resetTitle')}><KeyRound className="h-4 w-4" /></Button>
                        <DeleteUserButton user={u} currentUserId={currentUser?.id} onMessage={setMessage} />
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </TableWrap>
            <Pager page={list.data.page} pageSize={list.data.pageSize} total={list.data.total} onChange={setPage} />
          </>
        )}
      </div>
      {form && <UserFormModal user={form === 'new' ? null : form} onClose={() => setForm(null)} currentUserId={currentUser?.id} />}
      {resetUser && <ResetPasswordModal user={resetUser} onClose={() => setResetUser(null)} />}
    </>
  )
}
