import { useRef, useState } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { ArrowLeft, Archive, Camera, Pencil, Printer, Search } from 'lucide-react'
import { useAsset, useAssetHandoverHistory, useAssetTimeline, useCategories, useDeleteAsset, useLabelSettings, useUploadAssetPhotos } from '@/api/hooks'
import AssignmentDrawer from './AssignmentDrawer'
import QrLabel, { QrLabelPreviewFrame, assetLabelLines } from '@/components/QrLabel'
import PhotoLightbox from '@/components/PhotoLightbox'
import { assetToken } from '@/lib/qr'
import type { Asset, HandoverChange, HandoverHistoryRow, LastConditionCheck, PhotoHistoryEntry, TimelineEntry } from '@/api/types'
import { useAuthStore } from '@/store/auth'
import { can } from '@/lib/permissions'
import { useDebounce } from '@/lib/useDebounce'
import { useBackToList } from '@/hooks/listUrlState'
import { fmtDate, titleCase } from '@/lib/utils'
import {
  Badge, Button, EmptyState, Input, Select, Spinner, Tabs,
} from '@/components/ui'
import { AssetError, ConditionLabel, Pager, StatusLabel, enumLabel } from './assetUi'

const PHOTO_TYPES = ['FRONT', 'BACK', 'CONDITION', 'GENERAL'] as const
const ACCEPT = 'image/jpeg,image/png,image/webp'
const MAX_MB = 5 // server default MAX_UPLOAD_MB=5 (server/.env)

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-3 gap-2 py-2.5 text-sm">
      <dt className="text-slate-500">{label}</dt>
      <dd className="col-span-2 break-words text-slate-900">{children || '—'}</dd>
    </div>
  )
}

function PhotosPanel({ asset, canUpload }: { asset: Asset; canUpload: boolean }) {
  const { t } = useTranslation(['assets', 'common'])
  const upload = useUploadAssetPhotos(asset.id)
  const inputRef = useRef<HTMLInputElement>(null)
  const [type, setType] = useState<(typeof PHOTO_TYPES)[number]>('GENERAL')
  const [error, setError] = useState<string | null>(null)
  const [preview, setPreview] = useState<number | null>(null)

  const onFiles = (list: FileList | null) => {
    setError(null)
    const files = Array.from(list ?? [])
    if (!files.length) return
    const bad = files.find((f) => !ACCEPT.split(',').includes(f.type))
    if (bad) return setError(t('form.uploadNotImage', { name: bad.name }))
    const big = files.find((f) => f.size > MAX_MB * 1024 * 1024)
    if (big) return setError(t('form.uploadTooLarge', { name: big.name, max: MAX_MB }))
    upload.mutate({ files, type }, { onError: (e) => setError((e as Error).message) })
    if (inputRef.current) inputRef.current.value = ''
  }

  return (
    <div className="card p-5">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-slate-900">{t('detail.photosTitle')}</h2>
        {canUpload && (
          <div className="flex items-center gap-2">
            <Select value={type} onChange={(e) => setType(e.target.value as typeof type)} className="!w-auto !py-1.5 text-xs" aria-label={t('detail.photoTypeAria')}>
              {PHOTO_TYPES.map((pt) => <option key={pt} value={pt}>{enumLabel(t, 'photoType', pt)}</option>)}
            </Select>
            <input ref={inputRef} type="file" accept={ACCEPT} multiple capture="environment" className="hidden" onChange={(e) => onFiles(e.target.files)} />
            <Button size="sm" variant="secondary" loading={upload.isPending} onClick={() => inputRef.current?.click()}>
              <Camera className="h-4 w-4" /> {t('detail.photosUpload')}
            </Button>
          </div>
        )}
      </div>
      {error && <div role="alert" className="mb-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-500/30 dark:bg-red-500/15 dark:text-red-300">{error}</div>}
      {asset.photos.length === 0 ? (
        <EmptyState title={t('detail.photosEmptyTitle')} hint={canUpload ? t('detail.photosEmptyHint') : undefined} />
      ) : (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          {asset.photos.map((p, i) => (
            <button key={p.id} onClick={() => setPreview(i)} className="group relative overflow-hidden rounded-lg border border-slate-200 bg-slate-100">
              <img src={p.url} alt={t('detail.photoAlt', { type: enumLabel(t, 'photoType', p.type), code: asset.code })} loading="lazy" className="aspect-square w-full object-cover transition group-hover:scale-105" />
              <span className="absolute bottom-1 start-1"><Badge>{enumLabel(t, 'photoType', p.type)}</Badge></span>
            </button>
          ))}
        </div>
      )}
      {preview !== null && (
        <PhotoLightbox
          items={asset.photos.map((p) => ({
            url: p.url,
            alt: t('detail.photoAlt', { type: enumLabel(t, 'photoType', p.type), code: asset.code }),
            caption: `${enumLabel(t, 'photoType', p.type)} · ${asset.code}`,
          }))}
          index={preview}
          onIndex={setPreview}
          onClose={() => setPreview(null)}
        />
      )}
    </div>
  )
}

/**
 * Phase 11: the small QR preview. The token — not a URL — is what the sticker encodes, so this
 * block doubles as the "what will be printed" check before pressing Print label.
 *
 * Phase 12: it renders the real sticker at 1:1 mm from the shared design (`GET /settings/label`), so
 * this preview can never disagree with the sheet `/assets/labels` prints.
 */
function AssetQrCard({ asset }: { asset: Asset }) {
  const { t } = useTranslation(['assets', 'common'])
  const token = assetToken(asset.id)
  const settings = useLabelSettings()
  return (
    <div className="card p-5">
      <div className="mb-3 flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-slate-900">{t('detail.labelTitle')}</h2>
        <Link to={`/assets/labels?ids=${asset.id}`} className="text-xs font-medium text-brand-700 hover:underline">
          {t('common:print')}
        </Link>
      </div>
      <div className="flex items-center justify-center overflow-auto rounded-lg border border-slate-200 bg-slate-100 p-3">
        <QrLabelPreviewFrame settings={settings}>
          <QrLabel
            variant="asset"
            token={token}
            code={asset.code}
            settings={settings}
            lines={assetLabelLines(asset, settings)}
          />
        </QrLabelPreviewFrame>
      </div>
      <div className="mt-3 min-w-0">
        <p className="font-mono text-sm font-bold text-slate-900" dir="ltr">{asset.code}</p>
        <p className="mt-1 break-all font-mono text-[11px] leading-snug text-slate-500" data-testid="qr-token" dir="ltr">{token}</p>
        <p className="mt-2 text-xs leading-snug text-slate-500">
          {t('detail.labelDimensions', { width: settings.paper.widthMm, height: settings.paper.heightMm })}{' '}
          {t('detail.labelBody')}
        </p>
      </div>
    </div>
  )
}

/** "Condition last recorded: Fair — at return · A-000012 · 12 Nov 2026" (R4/R5). */
export function LastConditionLine({ check }: { check?: LastConditionCheck | null }) {
  const { t } = useTranslation('assets')
  if (!check) return null
  return (
    <p className="mt-3 text-xs text-slate-500">
      {t('detail.lastCondition')} <b className="text-slate-700">{enumLabel(t, 'condition', check.condition)}</b>
      {' — '}{enumLabel(t, 'source', check.source)}
      {check.assignmentCode ? <> · <span className="font-mono" dir="ltr">{check.assignmentCode}</span></> : null}
      {check.at ? <> · {fmtDate(check.at)}</> : null}
    </p>
  )
}

function ThumbRow({ label, photos, code, onPreview }: { label: string; photos: Asset['photos']; code: string; onPreview: (photos: Asset['photos'], index: number) => void }) {
  const { t } = useTranslation('assets')
  if (photos.length === 0) return null
  return (
    <div className="mt-3">
      <p className="mb-1.5 text-xs font-medium uppercase tracking-wide text-slate-500">{label}</p>
      <div className="flex flex-wrap gap-2">
        {photos.map((p, i) => (
          <button key={p.id} onClick={() => onPreview(photos, i)} className="group relative h-20 w-20 overflow-hidden rounded-lg border border-slate-200 bg-slate-100" aria-label={`${enumLabel(t, 'photoType', p.type)} · ${label}`}>
            <img src={p.url} alt={t('detail.photoAlt', { type: enumLabel(t, 'photoType', p.type), code })} loading="lazy" className="h-full w-full object-cover transition group-hover:scale-105" />
            <span className="absolute bottom-0.5 start-0.5"><Badge>{enumLabel(t, 'photoType', p.type)}</Badge></span>
          </button>
        ))}
      </div>
    </div>
  )
}

/** Per-assignment photo timeline (R5). `onOpenAssignment` is optional (the drawer has none). */
export function PhotoHistory({ history, assetCode, onOpenAssignment }: { history: PhotoHistoryEntry[]; assetCode: string; onOpenAssignment?: (assignmentId: string) => void }) {
  const { t } = useTranslation(['assets', 'common'])
  const [preview, setPreview] = useState<{ photos: Asset['photos']; index: number } | null>(null)
  return (
    <div className="card p-5">
      <h2 className="mb-3 text-sm font-semibold text-slate-900">{t('detail.historyTitle')}</h2>
      {history.length === 0 ? (
        <EmptyState title={t('detail.historyEmptyTitle')} hint={t('detail.historyEmptyHint')} />
      ) : (
        <ol className="space-y-4">
          {history.map((h) => (
            <li key={h.assignmentId} className="rounded-lg border border-slate-200 p-3">
              <div className="flex flex-wrap items-center gap-2">
                {onOpenAssignment
                  ? <button onClick={() => onOpenAssignment(h.assignmentId)} className="font-mono text-sm font-semibold text-brand-700 hover:underline" dir="ltr">{h.assignmentCode}</button>
                  : <span className="font-mono text-sm font-semibold text-brand-700" dir="ltr">{h.assignmentCode}</span>}
                <StatusLabel value={h.status} />
                {h.role && <Badge>{enumLabel(t, 'role', h.role)}</Badge>}
              </div>
              <p className="mt-1 text-sm text-slate-700">{h.employeeName || '—'}</p>
              <p className="text-xs text-slate-500">
                {t('detail.assignedOn', { date: fmtDate(h.assignedAt) })} → {h.returnedAt ? t('detail.returnedOn', { date: fmtDate(h.returnedAt) }) : t('detail.stillWithEmployee')}
              </p>
              <ThumbRow label={t('detail.atHandover')} photos={h.handover} code={assetCode} onPreview={(photos, index) => setPreview({ photos, index })} />
              <ThumbRow label={t('detail.atReturn')} photos={h.return} code={assetCode} onPreview={(photos, index) => setPreview({ photos, index })} />
            </li>
          ))}
        </ol>
      )}
      {preview && (
        <PhotoLightbox
          items={preview.photos.map((p) => ({
            url: p.url,
            alt: t('detail.photoAlt', { type: enumLabel(t, 'photoType', p.type), code: assetCode }),
            caption: `${enumLabel(t, 'photoType', p.type)} · ${assetCode}`,
          }))}
          index={preview.index}
          onIndex={(i) => setPreview((prev) => (prev ? { ...prev, index: i } : prev))}
          onClose={() => setPreview(null)}
        />
      )}
    </div>
  )
}

export function TimelineList({ assetId, embedded, onOpenAssignment }: { assetId: string; embedded?: TimelineEntry[] | null; onOpenAssignment: (assignmentId: string) => void }) {
  const { t } = useTranslation(['assets', 'common'])
  const [page, setPage] = useState(1)
  const [q, setQ] = useState('')
  const dq = useDebounce(q)
  const tl = useAssetTimeline(assetId, page, dq)

  // Prefer the dedicated, paginated endpoint; fall back to a timeline embedded in the asset detail.
  const notImplemented = tl.isError && (tl.error as { status?: number })?.status === 404
  const useEmbedded = notImplemented || (tl.isError && !!embedded?.length)
  const needle = dq.trim().toLowerCase()
  const entries = useEmbedded
    ? (embedded ?? []).filter((e) => !needle || JSON.stringify(e).toLowerCase().includes(needle))
    : tl.data?.items ?? []

  return (
    <div className="card p-5">
      <div className="relative mb-4 max-w-sm">
        <Search className="pointer-events-none absolute start-3 top-2.5 h-4 w-4 text-slate-400" />
        <Input value={q} onChange={(e) => { setQ(e.target.value); setPage(1) }} placeholder={t('detail.timelineSearchPlaceholder')} className="ps-9" aria-label={t('detail.timelineSearchAria')} />
      </div>
      {tl.isLoading ? <Spinner label={t('common:loading')} /> : tl.isError && !useEmbedded ? <AssetError error={tl.error} onRetry={() => tl.refetch()} /> : entries.length === 0 ? (
        <EmptyState title={t('detail.timelineEmptyTitle')} hint={t('detail.timelineEmptyHint')} />
      ) : (
        <ol className="relative ms-2 space-y-5 border-s border-slate-200 ps-6">
          {entries.map((e) => <TimelineItem key={e.id} e={e} onOpenAssignment={onOpenAssignment} />)}
        </ol>
      )}
      {tl.data && !useEmbedded && <Pager page={tl.data.page} pageSize={tl.data.pageSize} total={tl.data.total} onChange={setPage} />}
    </div>
  )
}

const eventTone: Record<string, 'green' | 'blue' | 'amber' | 'red' | 'violet' | 'slate'> = {
  ASSIGNED: 'blue', RETURNED: 'green', REASSIGNED: 'violet', UPDATED: 'slate', DISCREPANCY: 'red', NOTE: 'amber',
}

function TimelineItem({ e, onOpenAssignment }: { e: TimelineEntry; onOpenAssignment: (assignmentId: string) => void }) {
  const { t } = useTranslation(['assets', 'common'])
  const [open, setOpen] = useState(false)
  // The server only sends ids: a name is present when the snapshot carries one. Never print a bare
  // "Employee" or a dangling "·".
  const employeeName = e.employee?.fullName?.trim() || ''
  const identityName = e.workIdentity?.name?.trim() || ''
  const hasWho = !!employeeName || !!identityName || !!e.assignmentId
  return (
    <li className="relative">
      <span className="absolute -start-[31px] top-1 h-3 w-3 rounded-full border-2 border-white bg-brand-500 ring-2 ring-brand-200" />
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={eventTone[e.eventType] ?? 'slate'}>{enumLabel(t, 'eventType', e.eventType)}</Badge>
        <span className="text-xs text-slate-500">{fmtDate(e.createdAt, true)}</span>
        {e.createdBy && <span className="text-xs text-slate-400">{t('detail.by', { name: e.createdBy.fullName })}</span>}
      </div>
      {hasWho && (
        <p className="mt-1 text-sm text-slate-700">
          {employeeName ? <>{t('common:employee')} <b>{employeeName}</b></> : null}
          {identityName ? <>{employeeName ? ' · ' : ''}{t('detail.identityLabel')} <b>{identityName}</b></> : null}
          {e.assignmentId ? (
            <>{employeeName || identityName ? ' · ' : ''}<button onClick={() => onOpenAssignment(e.assignmentId!)} className="text-brand-700 hover:underline">{t('detail.assignmentLink')}</button></>
          ) : null}
        </p>
      )}
      {e.eventType === 'UPDATED' && e.snapshot?.field === 'condition' && (
        <p className="mt-1 text-sm text-slate-800">
          {(e.snapshot.assignmentCode
            ? t('detail.conditionChangedAt', {
                from: enumLabel(t, 'condition', String(e.snapshot.from ?? '')),
                to: enumLabel(t, 'condition', String(e.snapshot.to ?? '')),
                reason: enumLabel(t, 'source', e.snapshot.reason === 'handover' || e.snapshot.reason === 'delivery' ? 'delivery' : 'return'),
                code: String(e.snapshot.assignmentCode),
              })
            : t('detail.conditionChanged', {
                from: enumLabel(t, 'condition', String(e.snapshot.from ?? '')),
                to: enumLabel(t, 'condition', String(e.snapshot.to ?? '')),
              }))}
        </p>
      )}
      {e.snapshot && (
        <>
          <button onClick={() => setOpen((o) => !o)} className="mt-1 text-xs font-medium text-brand-700 hover:underline">{open ? t('detail.hideSnapshot') : t('detail.showSnapshot')}</button>
          {open && <pre className="mt-2 max-h-72 overflow-auto rounded-lg bg-slate-900 p-3 text-xs text-slate-100" dir="ltr">{JSON.stringify(e.snapshot, null, 2)}</pre>}
        </>
      )}
    </li>
  )
}

const CHANGE_STYLE: Record<HandoverChange, { icon: string; cls: string }> = {
  worse: { icon: '▼', cls: 'text-red-600 dark:text-red-400' },
  better: { icon: '▲', cls: 'text-emerald-600 dark:text-emerald-400' },
  same: { icon: '=', cls: 'text-slate-500' },
  unknown: { icon: '—', cls: 'text-slate-400' },
}

function ReturnCondition({ row }: { row: HandoverHistoryRow }) {
  const { t } = useTranslation('assets')
  const st = CHANGE_STYLE[row.change]
  if (!row.returnCondition) return <span className="text-slate-400" aria-label={t('detail.notRecorded')}>—</span>
  return (
    <span className={`inline-flex items-center gap-1 font-medium${st.cls}`}>
      <span aria-hidden="true">{st.icon}</span>
      {enumLabel(t, 'condition', row.returnCondition)}
      <span className="sr-only">({enumLabel(t, 'change', row.change)})</span>
    </span>
  )
}

/** Third tab: condition at each handover/return of this asset (Phase 9 P5b). */
export function ConditionHistory({ assetId }: { assetId: string }) {
  const { t } = useTranslation(['assets', 'common'])
  const nav = useNavigate()
  const q = useAssetHandoverHistory(assetId)
  if (q.isLoading) return <div className="card p-5"><Spinner label={t('common:loading')} /></div>
  if (q.isError || !q.data) return <div className="card p-5"><AssetError bare error={q.error} onRetry={() => q.refetch()} /></div>
  const { current, rows } = q.data
  const open = (id: string) => nav(`/assignments/${id}`)
  return (
    <div className="card p-5">
      {current && (
        <p className="mb-4 text-sm text-slate-600">
          {t('detail.conditionsNow', { condition: enumLabel(t, 'condition', current.condition) })}
          {' — '}{enumLabel(t, 'source', current.source)}
          {current.assignmentCode ? <> · <span className="font-mono" dir="ltr">{current.assignmentCode}</span></> : null}
          {current.at ? <> · {fmtDate(current.at)}</> : null}
        </p>
      )}
      {rows.length === 0 ? (
        <EmptyState title={t('detail.conditionsEmptyTitle')} />
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-start text-sm">
            <thead className="text-xs uppercase tracking-wide text-slate-500">
              <tr className="border-b border-slate-200">
                <th className="px-2 py-2 font-medium">{t('detail.colAssignment')}</th>
                <th className="px-2 py-2 font-medium">{t('detail.colEmployee')}</th>
                <th className="px-2 py-2 font-medium">{t('detail.colAssignedReturned')}</th>
                <th className="px-2 py-2 font-medium">{t('detail.colRole')}</th>
                <th className="px-2 py-2 font-medium">{t('detail.colAtHandover')}</th>
                <th className="px-2 py-2 font-medium">{t('detail.colAtReturn')}</th>
                <th className="px-2 py-2 font-medium">{t('detail.colReturnNotes')}</th>
                <th className="px-2 py-2 font-medium">{t('detail.colFlags')}</th>
                <th className="px-2 py-2 text-end font-medium">{t('detail.colPhotos')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr
                  key={r.assignmentId}
                  tabIndex={0}
                  onClick={() => open(r.assignmentId)}
                  onKeyDown={(e) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); open(r.assignmentId) } }}
                  className={`cursor-pointer border-b border-slate-100 align-top focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 dark:border-slate-700 ${r.change === 'worse' ? 'bg-red-50 hover:bg-red-100 dark:bg-red-500/10 dark:hover:bg-red-500/20' : 'hover:bg-slate-50'}`}
                >
                  <td className="px-2 py-2.5">
                    <Link to={`/assignments/${r.assignmentId}`} onClick={(e) => e.stopPropagation()} className="font-mono font-semibold text-brand-700 hover:underline" dir="ltr">{r.assignmentCode}</Link>
                  </td>
                  <td className="px-2 py-2.5 text-slate-900">{r.employee?.fullName || '—'}</td>
                  <td className="whitespace-nowrap px-2 py-2.5 text-slate-700">{fmtDate(r.assignedAt)} → {r.returnedAt ? fmtDate(r.returnedAt) : t('detail.stillWithEmployee')}</td>
                  <td className="px-2 py-2.5">{r.role ? <Badge>{enumLabel(t, 'role', r.role)}</Badge> : '—'}</td>
                  <td className="px-2 py-2.5">{r.conditionAtHandover ? <ConditionLabel value={r.conditionAtHandover} /> : '—'}</td>
                  <td className="px-2 py-2.5"><ReturnCondition row={r} /></td>
                  <td className="max-w-[16rem] break-words px-2 py-2.5 text-slate-600">{r.returnNotes || '—'}</td>
                  <td className="px-2 py-2.5">
                    <div className="flex flex-wrap gap-1">
                      {r.discrepancyCount > 0 && <Badge tone="red">{t('detail.discrepancy', { count: r.discrepancyCount })}</Badge>}
                      {r.unreturnedOpen && <Badge tone="amber">{t('detail.notReturned')}</Badge>}
                      {r.discrepancyCount === 0 && !r.unreturnedOpen && <span className="text-slate-400">—</span>}
                    </div>
                  </td>
                  <td className="px-2 py-2.5 text-end text-slate-700">{r.photoCount}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

export default function AssetDetailPage({ timelineOnly = false }: { timelineOnly?: boolean }) {
  const { t } = useTranslation(['assets', 'common'])
  const { id } = useParams()
  const nav = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const backToAssets = useBackToList('/assets')
  const user = useAuthStore((s) => s.user)
  const { data, isLoading, isError, error, refetch } = useAsset(id)
  const categories = useCategories()
  const [baseTab, setTab] = useState<'details' | 'timeline'>(timelineOnly ? 'timeline' : 'details')
  const tab: 'details' | 'timeline' | 'conditions' = searchParams.get('tab') === 'conditions' && !timelineOnly ? 'conditions' : baseTab
  const deleteAsset = useDeleteAsset(id ?? '')
  const [archiveMsg, setArchiveMsg] = useState<{ kind: 'info' | 'warn'; text: string } | null>(null)

  const drawerId = searchParams.get('assignment')
  const openDrawer = (assignmentId: string) => {
    // Keep the route on /assets/:id/timeline — only the query param changes, so the
    // phone timeline scroll position is preserved while the drawer is open.
    const next = new URLSearchParams(searchParams)
    next.set('assignment', assignmentId)
    setSearchParams(next, { replace: true })
  }
  const closeDrawer = () => {
    const next = new URLSearchParams(searchParams)
    next.delete('assignment')
    setSearchParams(next, { replace: true })
  }

  if (isLoading) return <Spinner label={t('common:loading')} />
  if (isError || !data) return <AssetError error={error} onRetry={() => refetch()} />
  const a = data.asset
  const cat = a.category?.name ?? categories.data?.find((c) => c.id === a.categoryId)?.name
  const labelFor = (k: string) => a.fieldDefinitions?.find((f) => f.key === k)?.label ?? k
  const customEntries = Object.entries(a.customFields).filter(([, v]) => v !== null && v !== '' && v !== undefined)
  const isAdmin = can(user?.role, 'assets.edit')

  const handleArchive = async () => {
    const disposed = enumLabel(t, 'status', 'DISPOSED')
    if (!window.confirm(t('delete.confirm', { name: a.name, code: a.code, status: disposed }))) return
    setArchiveMsg(null)
    try {
      await deleteAsset.mutateAsync()
      const msg = { kind: 'info' as const, text: t('delete.archived', { code: a.code, status: disposed }) }
      setArchiveMsg(msg)
      nav('/assets', { state: { notice: msg }, replace: true })
    } catch (err) {
      const status = (err as { status?: number }).status
      setArchiveMsg(status === 409
        ? { kind: 'warn', text: t('delete.blockedDetail', { code: a.code }) }
        : { kind: 'warn', text: t('delete.failed', { message: (err as Error).message }) })
    }
  }

  return (
    <>
      <button
        type="button"
        onClick={backToAssets}
        className="mb-3 inline-flex items-center gap-1 text-sm text-slate-500 hover:text-slate-800"
      >
        <ArrowLeft className="h-4 w-4 rtl:rotate-180" /> {t('detail.backToAssets')}
      </button>
      {archiveMsg && (
        <div className={`mb-4 flex items-center gap-2 rounded-lg border px-4 py-3 text-xs ${archiveMsg.kind === 'warn' ? 'border-red-200 bg-red-50 text-red-900 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-200' : 'border-emerald-200 bg-emerald-50 text-emerald-900 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-200'}`}>
          {archiveMsg.text}
          <button className="ms-auto text-slate-400 hover:text-slate-600" onClick={() => setArchiveMsg(null)} aria-label={t('common:dismiss')}>✕</button>
        </div>
      )}
      <div className="mb-6 flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="font-mono text-xs font-semibold text-brand-700" dir="ltr">{a.code}</p>
          <h1 className="text-xl font-semibold text-slate-900 sm:text-2xl">{a.name}</h1>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            {cat && <Badge>{cat}</Badge>}<ConditionLabel value={a.condition} /><StatusLabel value={a.status} />
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Link to={`/assets/labels?ids=${a.id}`}>
            <Button variant="secondary"><Printer className="h-4 w-4" /> {t('detail.printLabel')}</Button>
          </Link>
          {isAdmin && (
            <>
              <Button variant="secondary" onClick={handleArchive} loading={deleteAsset.isPending} title={t('delete.action')}>
                <Archive className="h-4 w-4 text-amber-600 dark:text-amber-400" /> {t('delete.action')}
              </Button>
              <Button variant="secondary" onClick={() => nav(`/assets/${a.id}/edit`)}><Pencil className="h-4 w-4" /> {t('common:edit')}</Button>
            </>
          )}
        </div>
      </div>

      <Tabs
        tabs={[{ id: 'details', label: t('detail.tabDetails') }, { id: 'timeline', label: t('detail.tabTimeline') }, { id: 'conditions', label: t('detail.tabConditions') }]}
        value={tab}
        onChange={(nextTab) => {
          if (nextTab === 'conditions') { nav(`/assets/${a.id}?tab=conditions`, { replace: true }); return }
          setTab(nextTab)
          nav(nextTab === 'timeline' ? `/assets/${a.id}/timeline` : `/assets/${a.id}`, { replace: true })
        }}
      />

      {tab === 'conditions' ? <ConditionHistory assetId={a.id} /> : tab === 'timeline' ? <TimelineList assetId={a.id} embedded={data.timeline} onOpenAssignment={openDrawer} /> : (
        <div className="grid gap-6 lg:grid-cols-5">
          <div className="space-y-6 lg:col-span-3">
            <div className="card p-5">
              <h2 className="mb-1 text-sm font-semibold text-slate-900">{t('detail.sectionInformation')}</h2>
              <dl className="divide-y divide-slate-100">
                <Row label={t('detail.rowImei')}>{a.imei && <span className="font-mono" dir="ltr">{a.imei}</span>}</Row>
                {a.phone && <>
                  <Row label={t('detail.rowMakeModel')}>{[a.phone.make, a.phone.model].filter(Boolean).join(' ')}</Row>
                  <Row label={t('detail.rowColor')}>{a.phone.color}</Row>
                  <Row label={t('detail.rowStorage')}>{a.phone.storage}</Row>
                  <Row label={t('detail.rowAppBinary')}>{a.phone.appBinary && titleCase(a.phone.appBinary)}</Row>
                </>}
                <Row label={t('detail.rowSerial')}>{a.serialNumber && <span className="font-mono" dir="ltr">{a.serialNumber}</span>}</Row>
                <Row label={t('detail.rowQuantity')}>{a.qty}</Row>
                <Row label={t('common:room')}>{a.room?.code}</Row>
                <Row label={t('detail.rowHolder')}>{a.currentHolder ? <Link to={`/employees`} className="text-brand-700 hover:underline">{a.currentHolder.fullName}</Link> : null}</Row>
                <Row label={t('common:notes')}>{a.notes}</Row>
                <Row label={t('detail.rowCreated')}>{fmtDate(a.createdAt, true)}</Row>
                <Row label={t('detail.rowUpdated')}>{fmtDate(a.updatedAt, true)}</Row>
              </dl>
              <LastConditionLine check={a.lastConditionCheck} />
            </div>
            {customEntries.length > 0 && (
              <div className="card p-5">
                <h2 className="mb-1 text-sm font-semibold text-slate-900">{t('form.sectionCategoryDetails')}</h2>
                <dl className="divide-y divide-slate-100">
                  {customEntries.map(([k, v]) => <Row key={k} label={labelFor(k)}>{typeof v === 'boolean' ? (v ? t('common:yes') : t('common:no')) : String(v)}</Row>)}
                </dl>
              </div>
            )}
          </div>
          <div className="space-y-6 lg:col-span-2">
            <AssetQrCard asset={a} />
            <PhotosPanel asset={a} canUpload={isAdmin} />
            <PhotoHistory history={a.photoHistory ?? []} assetCode={a.code} onOpenAssignment={openDrawer} />
          </div>
        </div>
      )}
      {drawerId && <AssignmentDrawer assignmentId={drawerId} onClose={closeDrawer} />}
    </>
  )
}
