import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { Boxes, ClipboardList, KeyRound, Plus, QrCode, Users, type LucideIcon } from 'lucide-react'
import { useAccounts, useAssets, useEmployees } from '@/api/hooks'
import { errorText } from '@/api/client'
import { useAuthStore } from '@/store/auth'
import { can, type RouteKey } from '@/lib/permissions'
import { PageHeader, ConditionBadge, StatusBadge, Spinner } from '@/components/ui'
import { fmtNum } from '@/lib/utils'
import ScanPanel from '@/components/ScanPanel'
import AttentionPanel from '@/components/AttentionPanel'

function Stat({ label, value, icon: Icon, to, loading, error }: { label: string; value?: number; icon: LucideIcon; to: string; loading: boolean; error: boolean }) {
  return (
    <Link to={to} className="card flex items-center gap-4 p-5 transition hover:border-brand-300 hover:shadow-md">
      <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-brand-50 text-brand-700"><Icon className="h-5 w-5" /></div>
      <div>
        {/* Latin digits in every language — an Arabic page still prints 12, never ١٢ (Phase 13). */}
        <p className="text-2xl font-semibold text-slate-900">{loading ? '…' : error || value === undefined ? '—' : fmtNum(value)}</p>
        <p className="text-xs font-medium uppercase tracking-wide text-slate-500">{label}</p>
      </div>
    </Link>
  )
}

export default function DashboardPage() {
  const { t } = useTranslation(['dashboard', 'common'])
  const user = useAuthStore((s) => s.user)
  const role = user?.role
  const assets = useAssets({ pageSize: 8 })
  const available = useAssets({ status: 'AVAILABLE', pageSize: 1 })
  const assigned = useAssets({ status: 'ASSIGNED', pageSize: 1 })
  const employees = useEmployees({ pageSize: 1 })
  const accountsAllowed = can(role, 'accounts')
  const accounts = useAccounts({ pageSize: 1 }, accountsAllowed)

  const actions: { to: string; labelKey: string; icon: LucideIcon; access: RouteKey }[] = [
    { to: '/assets/new', labelKey: 'registerAsset', icon: Plus, access: 'assets.new' },
    { to: '/assets', labelKey: 'browseAssets', icon: Boxes, access: 'assets' },
    { to: '/employees', labelKey: 'employeeDirectory', icon: Users, access: 'employees' },
  ]

  return (
    <>
      <PageHeader
        title={t('welcome', { name: user?.fullName?.split(' ')[0] ?? '' })}
        subtitle={role === 'TEAM_LEADER' && user?.room ? t('scopedSubtitle', { room: user.room.code }) : t('subtitle')}
      />

      {/* Phase 15 FE-W2 — "Needs attention" sits above everything: it is the reason to open the dashboard. */}
      <AttentionPanel />

      {/* Scan first: on a phone the dashboard IS the scanner (Phase 11). The /scan route still exists. */}
      <section className="card mb-6 p-4 sm:p-5" aria-label={t('scanAria')}>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h2 className="flex items-center gap-2 text-sm font-semibold text-slate-900">
            <QrCode className="h-4 w-4 text-brand-600" aria-hidden /> {t('scanSticker')}
          </h2>
          <Link to="/scan" className="text-xs font-medium text-brand-700 hover:underline">{t('openScanner')}</Link>
        </div>
        <ScanPanel heading={false} autoFocus={false} className="max-w-none" />
      </section>

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label={t('totalAssets')} value={assets.data?.total} icon={Boxes} to="/assets" loading={assets.isLoading} error={assets.isError} />
        <Stat label={t('available')} value={available.data?.total} icon={Boxes} to="/assets?status=AVAILABLE" loading={available.isLoading} error={available.isError} />
        <Stat label={t('assigned')} value={assigned.data?.total} icon={ClipboardList} to="/assignments" loading={assigned.isLoading} error={assigned.isError} />
        <Stat label={t('employees')} value={employees.data?.total} icon={Users} to="/employees" loading={employees.isLoading} error={employees.isError} />
        {accountsAllowed && <Stat label={t('accounts')} value={accounts.data?.total} icon={KeyRound} to="/accounts" loading={accounts.isLoading} error={accounts.isError} />}
      </div>

      <div className="mt-6 grid gap-6 lg:grid-cols-3">
        <div className="card lg:col-span-2">
          <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3">
            <h2 className="text-sm font-semibold text-slate-900">{t('recentAssets')}</h2>
            <Link to="/assets" className="text-xs font-medium text-brand-700 hover:underline">{t('viewAll')}</Link>
          </div>
          {assets.isLoading ? <Spinner label={t('common:loading')} /> : assets.isError ? <p className="p-5 text-sm text-slate-500">{errorText(assets.error, t)}</p> : (
            <ul className="divide-y divide-slate-100">
              {assets.data?.items.map((a) => (
                <li key={a.id}>
                  <Link to={`/assets/${a.id}`} className="flex flex-wrap items-center justify-between gap-2 px-5 py-3 hover:bg-slate-50">
                    <div><p className="text-sm font-medium text-slate-900">{a.name}</p><p className="font-mono text-xs text-slate-500" dir="ltr">{a.code}</p></div>
                    <div className="flex gap-2"><ConditionBadge value={a.condition} /><StatusBadge value={a.status} /></div>
                  </Link>
                </li>
              ))}
              {!assets.data?.items.length && <li className="p-5 text-sm text-slate-500">{t('noAssets')}</li>}
            </ul>
          )}
        </div>
        <div className="card p-5">
          <h2 className="mb-3 text-sm font-semibold text-slate-900">{t('quickActions')}</h2>
          <div className="space-y-2">
            {actions.filter((a) => can(role, a.access)).map((a) => (
              <Link key={a.to} to={a.to} className="flex items-center gap-3 rounded-lg border border-slate-200 px-3 py-2.5 text-sm font-medium text-slate-700 transition hover:border-brand-300 hover:bg-brand-50">
                <a.icon className="h-4 w-4 text-brand-700" /> {t(a.labelKey)}
              </Link>
            ))}
          </div>
        </div>
      </div>
    </>
  )
}
