import { useEffect, useState } from 'react'
import { useLocation } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { SortTh, sortParams, useSort } from '@/components/SortHeader'
import { Search } from 'lucide-react'
import { useAuditLogs, useUsers } from '@/api/hooks'
import type { AuditLogEntry } from '@/api/types'
import { useDebouncedValue, useListUrlState, useScrollRestore } from '@/hooks/listUrlState'
import { fmtDate } from '@/lib/utils'
import { Badge, Button, EmptyState, Field, Input, PageHeader, SearchableSelect, Spinner, TableWrap } from '@/components/ui'
import { FailState, Pager, actionLabel, sortTitle, targetLabel } from './settingsUi'

const PAGE_SIZE = 25

/** `GET /audit-logs` wants a UUID for `actorId`; a typo'd deep link drops the filter instead of answering 400. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const asUuid = (v: string) => (UUID_RE.test(v.trim()) ? v.trim() : '')

/** Collapsible JSON "meta" cell — stays unstyled/pre so deep payloads are readable. */
function MetaCell({ entry }: { entry: AuditLogEntry }) {
  const { t } = useTranslation(['settings', 'common'])
  const [open, setOpen] = useState(false)
  if (entry.meta) {
    return (
      <>
        <Button size="sm" variant="ghost" className="text-xs text-brand-700" onClick={() => setOpen((o) => !o)}>
          {open ? t('logs.hideMeta') : t('logs.showMeta')}
        </Button>
        {open && <pre className="mt-2 max-h-56 overflow-auto rounded-lg bg-slate-900 p-3 text-[11px] text-slate-100" dir="ltr">{JSON.stringify(entry.meta, null, 2)}</pre>}
      </>
    )
  }
  return <span className="text-slate-400">—</span>
}

export default function LogsPage() {
  const { t } = useTranslation(['settings', 'common'])
  const loc = useLocation()
  // Back from anywhere lands on the same scroll position in the same filtered trail.
  useScrollRestore(loc.pathname)
  /**
   * Phase 18 FE-18B — the URL is the only copy of every filter (docs/PHASE_18_LIST_STATE.md): a reload (F5)
   * while filtered, Back from a target page and a copied link all reproduce the same rows.
   */
  const f = useListUrlState(['q', 'actorId', 'action', 'from', 'to', 'sort', 'order', 'page'])
  const urlQ = f.get('q')
  const urlAction = f.get('action')
  const actorId = asUuid(f.get('actorId'))
  const from = f.get('from')
  const to = f.get('to')
  const page = Math.max(1, Number(f.get('page')) || 1)
  const setPage = (p: number) => f.set({ page: p > 1 ? p : '' })
  const { sort, order, toggle } = useSort('createdAt', 'desc')

  /** Both text boxes keep the operator's characters; only the settled value is written, with page back to 1. */
  const [q, setQ] = useState(urlQ)
  const dq = useDebouncedValue(q)
  const [action, setAction] = useState(urlAction)
  const dAction = useDebouncedValue(action)
  useEffect(() => { if (dq !== urlQ) f.set({ q: dq, page: '' }) }, [dq]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (urlQ !== dq) setQ(urlQ) }, [urlQ]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (dAction !== urlAction) f.set({ action: dAction, page: '' }) }, [dAction]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (urlAction !== dAction) setAction(urlAction) }, [urlAction]) // eslint-disable-line react-hooks/exhaustive-deps

  // Actor dropdown is built from the (ADMIN-only) users list.
  const users = useUsers({ pageSize: 100 })
  const list = useAuditLogs({
    actorId: actorId || undefined,
    action: dAction || undefined,
    q: dq || undefined,
    from: from || undefined,
    to: to || undefined,
    ...sortParams(sort, order),
    page,
    pageSize: PAGE_SIZE,
  })

  const colTime = t('logs.time')
  const colActor = t('logs.actor')
  const colAction = t('logs.action')

  return (
    <>
      <PageHeader
        title={t('logs.title')}
        subtitle={t('logs.subtitle')}
      />
      <div className="card mb-4 grid gap-3 p-4 sm:grid-cols-2 lg:grid-cols-5">
        <div className="relative sm:col-span-2 lg:col-span-1">
          <Search className="pointer-events-none absolute start-3 top-2.5 h-4 w-4 text-slate-400" />
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('logs.searchPlaceholder')} className="ps-9" maxLength={100} aria-label={t('logs.searchAria')} />
        </div>
        <SearchableSelect
          ariaLabel={t('logs.actor')}
          options={(users.data?.items ?? []).map((u) => ({ value: u.id, label: `${u.fullName} (@${u.username})` }))}
          value={actorId}
          onChange={(v) => f.set({ actorId: v, page: '' })}
          placeholder={t('logs.actorPlaceholder')}
          selectPlaceholder={t('logs.allActors')}
          notFound={t('common:notFound')}
        />
        <Input value={action} onChange={(e) => setAction(e.target.value)} placeholder={t('logs.actionPlaceholder')} maxLength={100} aria-label={t('logs.actionAria')} />
        <Field label={t('logs.from')}>
          <Input type="date" value={from} onChange={(e) => f.set({ from: e.target.value, page: '' })} aria-label={t('logs.fromAria')} />
        </Field>
        <Field label={t('logs.to')}>
          <Input type="date" value={to} onChange={(e) => f.set({ to: e.target.value, page: '' })} aria-label={t('logs.toAria')} />
        </Field>
      </div>

      <div className="card overflow-hidden">
        {list.isLoading ? <Spinner label={t('common:loading')} /> : list.isError ? (
          <div className="p-4"><FailState bare error={list.error} onRetry={() => list.refetch()} /></div>
        ) : !list.data?.items.length ? (
          <EmptyState title={t('logs.empty')} hint={t('logs.emptyHint')} />
        ) : (
          <>
            <TableWrap>
              <thead className="bg-slate-50">
                <tr>
                  <SortTh label={colTime} title={sortTitle(t, colTime)} sortKey="createdAt" sort={sort} order={order} onSort={toggle} />
                  <SortTh label={colActor} title={sortTitle(t, colActor)} sortKey="actor" sort={sort} order={order} onSort={toggle} />
                  <SortTh label={colAction} title={sortTitle(t, colAction)} sortKey="action" sort={sort} order={order} onSort={toggle} />
                  <th className="th">{t('logs.target')}</th><th className="th">{t('logs.meta')}</th><th className="th">{t('logs.ip')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {list.data.items.map((e) => (
                  <tr key={e.id} className="align-top hover:bg-slate-50">
                    <td className="td whitespace-nowrap text-xs">{fmtDate(e.createdAt, true)}</td>
                    <td className="td">
                      {e.actor
                        ? <><div className="font-medium text-slate-900">{e.actor.fullName}</div><div className="code text-xs text-slate-400">@{e.actor.username}</div></>
                        : <span className="text-slate-400">{t('logs.systemActor')}</span>}
                    </td>
                    <td className="td"><Badge tone="blue">{actionLabel(t, e.action)}</Badge></td>
                    <td className="td text-xs">
                      {e.targetType && <div className="text-slate-700">{targetLabel(t, e.targetType)}</div>}
                      {e.targetId && <div className="code text-slate-400">{e.targetId.slice(0, 8)}…</div>}
                    </td>
                    <td className="td"><MetaCell entry={e} /></td>
                    <td className="td code text-xs text-slate-500">{e.ip ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </TableWrap>
            <Pager page={list.data.page} pageSize={list.data.pageSize} total={list.data.total} onChange={setPage} />
          </>
        )}
      </div>
    </>
  )
}
