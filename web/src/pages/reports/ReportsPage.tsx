import { useSearchParams } from 'react-router-dom'
import { Trans, useTranslation } from 'react-i18next'
import { Download } from 'lucide-react'
import { useCategories, useDepartments, useExportReport, useReport, useRooms } from '@/api/hooks'
import { CONDITIONS, REPORT_SLUGS, type ExportFormat, type ReportFilters, type ReportSlug } from '@/api/types'
import { useAuthStore } from '@/store/auth'
import { errorText } from '@/api/client'
import { isAdmin } from '@/lib/permissions'
import { Button, EmptyState, PageHeader, SearchableSelect, Select, Spinner, TableWrap } from '@/components/ui'
import { FailState, Pager, enumLabel } from '@/pages/settings/settingsUi'
import { buildReportColumns } from './reportColumns'

const PAGE_SIZE = 25

export default function ReportsPage() {
  const { t } = useTranslation(['settings', 'common'])
  const user = useAuthStore((s) => s.user)
  const isLeader = user?.role === 'TEAM_LEADER'
  const canExport = isAdmin(user) || user?.role === 'MANAGER'

  const [sp, setSp] = useSearchParams()
  const report = (REPORT_SLUGS as readonly string[]).includes(sp.get('report') ?? '')
    ? (sp.get('report') as ReportSlug)
    : 'who-has-what'

  const scope = sp.get('scope') ?? 'room'
  const roomId = sp.get('roomId') ?? ''
  const departmentTeamId = sp.get('departmentTeamId') ?? ''
  const categoryId = sp.get('categoryId') ?? ''
  const status = sp.get('status') ?? ''
  const days = sp.get('days') ?? ''
  const page = Number(sp.get('page') ?? 1)
  const format = (sp.get('format') as ExportFormat) === 'xlsx' ? 'xlsx' : 'csv'

  const set = (patch: Record<string, string>) => {
    const next = new URLSearchParams(sp)
    for (const [k, v] of Object.entries(patch)) (v ? next.set(k, v) : next.delete(k))
    if (!('page' in patch)) next.delete('page')
    setSp(next, { replace: true })
  }

  // Lookup data for the scope pickers (ADMIN/MANAGER only).
  const rooms = useRooms()
  const departments = useDepartments()
  const categories = useCategories()

  // Build the query filters for the active report. TEAM_LEADER sends no scope filters — the server
  // enforces their own-room scope (contract §11, R3).
  const filters: ReportFilters = { page, pageSize: PAGE_SIZE }
  if (!isLeader) {
    if (report === 'who-has-what') {
      filters.scope = scope
      if (scope === 'room' && roomId) filters.roomId = roomId
      if (scope === 'team' && departmentTeamId) filters.departmentTeamId = departmentTeamId
      if (scope === 'category' && categoryId) filters.categoryId = categoryId
    } else if (report === 'condition') {
      if (categoryId) filters.categoryId = categoryId
      if (status) filters.status = status
    } else if (report === 'backup-staleness' || report === 'outstanding-assignments') {
      if (days) filters.days = Number(days)
    } else if (report === 'room-composition') {
      if (roomId) filters.roomId = roomId
    }
  }

  const list = useReport(report, filters)
  const exportMutation = useExportReport()
  const columns = buildReportColumns(t)[report]

  const roomsPlaceholder = t('reports.roomSearchPlaceholder')
  const teamPlaceholder = t('reports.teamSearchPlaceholder')
  const categoryPlaceholder = t('reports.categorySearchPlaceholder')

  const doExport = () => {
    exportMutation.mutate({ slug: report, filters, format })
  }

  const exported = exportMutation.isSuccess
  const exportError = exportMutation.isError

  return (
    <>
      <PageHeader
        title={t('reports.title')}
        subtitle={t('reports.subtitle')}
        actions={canExport && (
          <div className="flex items-center gap-2">
            <div className="flex overflow-hidden rounded-lg border border-slate-300 text-xs">
              {(['csv', 'xlsx'] as ExportFormat[]).map((f) => (
                <button
                  key={f}
                  onClick={() => set({ format: f })}
                  className={format === f ? 'bg-brand-600 px-2.5 py-1.5 font-medium text-white' : 'bg-white px-2.5 py-1.5 text-slate-600 hover:bg-slate-50'}
                >{f.toUpperCase()}</button>
              ))}
            </div>
            <Button size="sm" onClick={doExport} loading={exportMutation.isPending}>
              <Download className="h-4 w-4" /> {t('reports.export', { format: format.toUpperCase() })}
            </Button>
          </div>
        )}
      />

      {exported && (
        <p role="status" className="mb-4 flex items-center gap-2 rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-800">
          {/* The file name is data: it stays left-to-right inside the Arabic sentence. */}
          <Trans ns="settings" i18nKey="reports.exported" values={{ file: exportMutation.data ?? '' }}
            components={{ file: <span dir="ltr" className="code" /> }} />
          <button className="ms-auto text-emerald-600" onClick={() => exportMutation.reset()} aria-label={t('common:dismiss')}>✕</button>
        </p>
      )}
      {exportError && (
        <p role="alert" className="mb-4 flex items-center gap-2 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">
          {t('reports.exportFailed', { message: errorText(exportMutation.error, t) })}
          <button className="ms-auto text-red-500" onClick={() => exportMutation.reset()} aria-label={t('common:dismiss')}>✕</button>
        </p>
      )}

      {/* Report picker (segmented control) */}
      <div className="mb-4 flex flex-wrap gap-1 rounded-lg border border-slate-200 bg-white p-1" role="tablist" aria-label={t('reports.pickerAria')}>
        {REPORT_SLUGS.map((slug) => (
          <button
            key={slug}
            role="tab"
            aria-selected={report === slug}
            onClick={() => set({ report: slug })}
            className={report === slug
              ? 'rounded-md bg-brand-600 px-3 py-1.5 text-sm font-medium text-white'
              : 'rounded-md px-3 py-1.5 text-sm font-medium text-slate-600 hover:bg-slate-100'}
          >{t(`reports.titles.${slug}`)}</button>
        ))}
      </div>

      <p className="mb-4 text-sm text-slate-500">{t(`reports.descriptions.${report}`)}</p>

      {isLeader && (
        <div className="mb-4 rounded-lg border border-sky-200 bg-sky-50 px-4 py-2.5 text-sm text-sky-800">
          {/* The room code stays LTR inside the Arabic sentence. */}
          <Trans ns="settings" i18nKey="reports.leaderNote" values={{ room: user?.room?.code ?? '—' }}
            components={{ room: <span dir="ltr" className="font-semibold" /> }} />
        </div>
      )}

      {/* Scope filters (hidden for TEAM_LEADER) */}
      {!isLeader && (
        <div className="card mb-4 grid gap-3 p-4 sm:grid-cols-2 lg:grid-cols-4">
          {report === 'who-has-what' && (
            <>
              <Select value={scope} onChange={(e) => set({ scope: e.target.value })} aria-label={t('reports.scope')}>
                <option value="room">{t('reports.byRoom')}</option>
                <option value="team">{t('reports.byTeam')}</option>
                <option value="category">{t('reports.byCategory')}</option>
              </Select>
              {scope === 'room' && (
                <SearchableSelect ariaLabel={t('common:room')} options={(rooms.data ?? []).map((r) => ({ value: r.id, label: r.code }))} value={roomId} onChange={(v) => set({ roomId: v })} placeholder={roomsPlaceholder} selectPlaceholder={t('reports.allRooms')} notFound={t('common:notFound')} />
              )}
              {scope === 'team' && (
                <SearchableSelect ariaLabel={t('reports.team')} options={(departments.data ?? []).map((d) => ({ value: d.id, label: d.name }))} value={departmentTeamId} onChange={(v) => set({ departmentTeamId: v })} placeholder={teamPlaceholder} selectPlaceholder={t('reports.allTeams')} notFound={t('common:notFound')} />
              )}
              {scope === 'category' && (
                <SearchableSelect ariaLabel={t('common:category')} options={(categories.data ?? []).map((c) => ({ value: c.id, label: c.name }))} value={categoryId} onChange={(v) => set({ categoryId: v })} placeholder={categoryPlaceholder} selectPlaceholder={t('reports.allCategories')} notFound={t('common:notFound')} />
              )}
            </>
          )}

          {report === 'condition' && (
            <>
              <SearchableSelect ariaLabel={t('common:category')} options={(categories.data ?? []).map((c) => ({ value: c.id, label: c.name }))} value={categoryId} onChange={(v) => set({ categoryId: v })} placeholder={categoryPlaceholder} selectPlaceholder={t('reports.allCategories')} notFound={t('common:notFound')} />
              <Select value={status} onChange={(e) => set({ status: e.target.value })} aria-label={t('common:status')}>
                <option value="">{t('reports.anyStatus')}</option>
                {CONDITIONS.map((c) => <option key={c} value={c}>{enumLabel(t, 'condition', c)}</option>)}
              </Select>
            </>
          )}

          {(report === 'backup-staleness' || report === 'outstanding-assignments') && (
            <label className="flex flex-col gap-1">
              <span className="label">{t('reports.daysOverride')}</span>
              <input
                type="number"
                min={0}
                value={days}
                onChange={(e) => set({ days: e.target.value })}
                placeholder={report === 'backup-staleness' ? t('reports.daysDefault') : t('reports.daysAnyOverdue')}
                className="input code"
                aria-label={t('reports.daysOverride')}
              />
            </label>
          )}

          {report === 'room-composition' && (
            <SearchableSelect ariaLabel={t('common:room')} options={(rooms.data ?? []).map((r) => ({ value: r.id, label: r.code }))} value={roomId} onChange={(v) => set({ roomId: v })} placeholder={roomsPlaceholder} selectPlaceholder={t('reports.allRooms')} notFound={t('common:notFound')} />
          )}
        </div>
      )}

      <div className="card overflow-hidden">
        {list.isLoading ? <Spinner label={t('common:loading')} /> : list.isError ? (
          <div className="p-4"><FailState error={list.error} onRetry={() => list.refetch()} /></div>
        ) : !list.data?.items.length ? (
          <EmptyState title={t('reports.noRows')} hint={t('reports.noRowsHint')} />
        ) : (
          <>
            <TableWrap>
              <thead className="bg-slate-50">
                <tr>{columns.map((c) => <th key={c.key} className="th">{c.header}</th>)}</tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {list.data.items.map((row, i) => (
                  <tr key={i} className="hover:bg-slate-50">
                    {columns.map((c) => <td key={c.key} className="td">{c.render(row)}</td>)}
                  </tr>
                ))}
              </tbody>
            </TableWrap>
            <Pager page={list.data.page} pageSize={list.data.pageSize} total={list.data.total} onChange={(p) => set({ page: String(p) })} />
          </>
        )}
      </div>
    </>
  )
}
