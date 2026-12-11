import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { ArrowRightLeft, X } from 'lucide-react'
import { useAssignmentDetail, useAssignmentTimeline } from '@/api/hooks'
import { AssignmentPhotos, ItemBlocks, PhoneDetailPanel } from '@/components/AssignmentItems'
import { useAuthStore } from '@/store/auth'
import { can } from '@/lib/permissions'
import { fmtDate } from '@/lib/utils'
import { Badge, Button, EmptyState, Spinner } from '@/components/ui'
import { AssetError, Pager, StatusLabel, enumLabel } from './assetUi'

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-3 gap-2 py-2.5 text-sm">
      <dt className="text-slate-500">{label}</dt>
      <dd className="col-span-2 break-words text-slate-900">{children || '—'}</dd>
    </div>
  )
}

const eventTone: Record<string, 'green' | 'blue' | 'amber' | 'red' | 'violet' | 'slate'> = {
  ASSIGNED: 'blue', RETURNED: 'green', REASSIGNED: 'violet', UPDATED: 'slate', DISCREPANCY: 'red', NOTE: 'amber',
}

function TimelineItem({ e }: { e: { id: string; eventType: string; createdAt?: string; createdBy?: { fullName: string } | null; snapshot?: Record<string, unknown> | null } }) {
  const { t } = useTranslation('assets')
  const [open, setOpen] = useState(false)
  return (
    <li className="relative">
      <span className="absolute -start-[31px] top-1 h-3 w-3 rounded-full border-2 border-white bg-brand-500 ring-2 ring-brand-200" />
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={eventTone[e.eventType] ?? 'slate'}>{enumLabel(t, 'eventType', e.eventType)}</Badge>
        <span className="text-xs text-slate-500">{fmtDate(e.createdAt, true)}</span>
        {e.createdBy && <span className="text-xs text-slate-400">{t('detail.by', { name: e.createdBy.fullName })}</span>}
      </div>
      {e.snapshot && (
        <>
          <button onClick={() => setOpen((o) => !o)} className="mt-1 text-xs font-medium text-brand-700 hover:underline">{open ? t('detail.hideSnapshot') : t('detail.showSnapshot')}</button>
          {open && <pre className="mt-2 max-h-72 overflow-auto rounded-lg bg-slate-900 p-3 text-xs text-slate-100" dir="ltr">{JSON.stringify(e.snapshot, null, 2)}</pre>}
        </>
      )}
    </li>
  )
}

interface AssignmentDrawerProps {
  assignmentId: string
  onClose: () => void
}

/**
 * The assignment slide-over opened from the asset timeline.
 *
 * Phase 13: its own chrome comes from the `assets` namespace (this file lives in `pages/assets`, the
 * card that owns it). The panels it embeds — `AssignmentPhotos`, `ItemBlocks`, `PhoneDetailPanel` —
 * belong to the assignments card and are not touched here.
 */
export default function AssignmentDrawer({ assignmentId, onClose }: AssignmentDrawerProps) {
  const { t } = useTranslation(['assets', 'common'])
  const user = useAuthStore((s) => s.user)
  const { data, isLoading, isError, error, refetch } = useAssignmentDetail(assignmentId)
  const [tlPage, setTlPage] = useState(1)
  const tl = useAssignmentTimeline(assignmentId, tlPage)
  const isAdmin = can(user?.role, 'assets.new')

  // Lock background scroll while the drawer is open so the phone timeline keeps its position.
  useEffect(() => {
    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => { document.body.style.overflow = prev }
  }, [])

  // Close on Escape, mirroring an accessible dialog.
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => { if (ev.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  return (
    <div className="fixed inset-0 z-50" role="dialog" aria-modal="true" aria-label={t('drawer.assignmentAria')}>
      <div
        className="absolute inset-0 bg-slate-900/50"
        onClick={onClose}
        aria-hidden="true"
      />
      <div className="absolute inset-y-0 end-0 flex w-full max-w-xl flex-col bg-white shadow-2xl">
        <div className="flex items-start justify-between gap-3 border-b border-slate-200 p-5">
          <div className="min-w-0">
            {isLoading ? <Spinner label={t('common:loading')} /> : isError || !data ? (
              <AssetError error={error} onRetry={() => refetch()} />
            ) : (
              <>
                <p className="font-mono text-xs font-semibold text-brand-700" dir="ltr">{data.assignmentCode}</p>
                <h2 className="text-lg font-semibold text-slate-900">{data.asset?.name ?? t('drawer.assignmentTitle')}</h2>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <Badge>{enumLabel(t, 'type', data.type)}</Badge><StatusLabel value={data.status} />
                  {data.employee && <span className="text-sm text-slate-600">{data.employee.fullName}</span>}
                  {data.workIdentity && <span className="text-sm text-slate-500">· {data.workIdentity.name}</span>}
                </div>
                {isAdmin && data.status === 'ACTIVE' && (
                  <Link to={`/assignments/${data.id}/return`} className="mt-3 inline-block">
                    <Button size="sm"><ArrowRightLeft className="h-4 w-4 rtl:rotate-180" /> {t('drawer.return')}</Button>
                  </Link>
                )}
              </>
            )}
          </div>
          <button
            onClick={onClose}
            className="shrink-0 rounded-md p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
            aria-label={t('common:close')}
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {isLoading ? (
          <div className="p-5"><Spinner label={t('common:loading')} /></div>
        ) : isError || !data ? (
          <div className="p-5"><AssetError bare error={error} onRetry={() => refetch()} /></div>
        ) : (
          <div className="flex-1 space-y-6 overflow-y-auto p-5">
            <div className="card p-5">
              <h2 className="mb-1 text-sm font-semibold text-slate-900">{t('detail.sectionInformation')}</h2>
              <dl className="divide-y divide-slate-100">
                <Row label={t('common:employee')}>{data.employee?.fullName}</Row>
                <Row label={t('common:department')}>{data.employee?.department?.name}</Row>
                <Row label={t('common:room')}><span dir="ltr">{data.employee?.room?.code}</span></Row>
                <Row label={t('drawer.rowWorkIdentity')}>{data.workIdentity?.name}</Row>
                <Row label={t('drawer.rowAsset')}>{data.asset ? <Link to={`/assets/${data.asset.id}`} className="text-brand-700 hover:underline"><span className="font-mono" dir="ltr">{data.asset.code}</span> · {data.asset.name}</Link> : '—'}</Row>
                <Row label={t('common:assigned')}>{fmtDate(data.assignedAt, true)}</Row>
                <Row label={t('drawer.rowExpectedReturn')}>{fmtDate(data.expectedReturnAt)}</Row>
                <Row label={t('common:returned')}>{fmtDate(data.returnedAt, true)}</Row>
                <Row label={t('common:notes')}>{data.notes}</Row>
              </dl>
            </div>

            {data.phoneDetail && <PhoneDetailPanel pd={data.phoneDetail} />}

            <ItemBlocks a={data} />

            <AssignmentPhotos a={data} />

            <div className="card p-5">
              <h2 className="mb-3 text-sm font-semibold text-slate-900">{t('drawer.timelineTitle')}</h2>
              {tl.isLoading ? <Spinner label={t('common:loading')} /> : tl.isError ? <AssetError bare error={tl.error} onRetry={() => tl.refetch()} /> : tl.data?.items.length === 0 ? (
                <EmptyState title={t('drawer.assignmentEmptyTitle')} hint={t('drawer.assignmentEmptyHint')} />
              ) : (
                <>
                  <ol className="relative ms-2 space-y-5 border-s border-slate-200 ps-6">
                    {tl.data?.items.map((e) => <TimelineItem key={e.id} e={e} />)}
                  </ol>
                  <Pager page={tl.data?.page ?? 1} pageSize={tl.data?.pageSize ?? 20} total={tl.data?.total ?? 0} onChange={setTlPage} />
                </>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
