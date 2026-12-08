import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { Construction, ShieldOff, Compass } from 'lucide-react'
import { Button, PageHeader } from '@/components/ui'

export function ComingSoon({ title, phase, note }: { title: string; phase: string; note?: string }) {
  return (
    <>
      <PageHeader title={title} />
      <div className="card flex flex-col items-center gap-3 px-6 py-16 text-center">
        <Construction className="h-10 w-10 text-slate-300" />
        <p className="text-sm font-medium text-slate-700">Scheduled for {phase}</p>
        <p className="max-w-md text-xs text-slate-500">{note ?? 'The route and access rules are in place; the screen ships with its backend module.'}</p>
      </div>
    </>
  )
}

export function Forbidden() {
  const { t } = useTranslation(['common', 'nav'])
  return (
    <div className="card mx-auto mt-10 flex max-w-md flex-col items-center gap-3 px-6 py-14 text-center">
      <ShieldOff className="h-10 w-10 text-red-400" />
      <h1 className="text-lg font-semibold text-slate-900">{t('accessDenied')}</h1>
      <p className="text-sm text-slate-500">{t('accessDeniedBody')}</p>
      <Link to="/dashboard"><Button variant="secondary">{t('backToDashboard')}</Button></Link>
    </div>
  )
}

export function NotFound() {
  const { t } = useTranslation('common')
  return (
    <div className="card mx-auto mt-10 flex max-w-md flex-col items-center gap-3 px-6 py-14 text-center">
      <Compass className="h-10 w-10 text-slate-300" />
      <h1 className="text-lg font-semibold text-slate-900">{t('pageNotFound')}</h1>
      <Link to="/dashboard"><Button variant="secondary">{t('backToDashboard')}</Button></Link>
    </div>
  )
}
