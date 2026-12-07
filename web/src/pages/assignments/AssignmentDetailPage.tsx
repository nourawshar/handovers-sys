import { useMemo, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { ArrowLeft, ArrowRightLeft, FileText, Printer, QrCode, TriangleAlert } from 'lucide-react'
import { useAssignmentDetail, useAssignmentTimeline, useReturnRecord } from '@/api/hooks'
import { AssignmentPhotos, ItemBlocks, PhoneDetailPanel } from '@/components/AssignmentItems'
import { useAuthStore } from '@/store/auth'
import { can } from '@/lib/permissions'
import { fmtDate, titleCase } from '@/lib/utils'
import { Badge, Button, EmptyState, ErrorState, Pagination, Spinner, StatusBadge, Tabs } from '@/components/ui'

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-3 gap-2 py-2.5 text-sm">
      <dt className="text-slate-500">{label}</dt>
      <dd className="col-span-2 break-words text-slate-900">{children || '—'}</dd>
    </div>
  )
}

/** Safely convert an unknown value to a display string. */
function fmtVal(v: unknown): string {
  if (v === null || v === undefined) return '—'
  return String(v)
}

/** Shape of the `returnState` captured in a RETURNED timeline entry snapshot. */
interface ReturnStateData {
  condition?: string | null
  returnCondition?: string | null
  wa1ChatNormalCount?: unknown
  wa1ChatArchivedCount?: unknown
  wa1BackupDate?: string | null
  wa1BackupUsedGB?: unknown
  wa1BackupTotalGB?: unknown
  wa2ChatNormalCount?: unknown
  wa2ChatArchivedCount?: unknown
  wa2BackupDate?: string | null
  wa2BackupUsedGB?: unknown
  wa2BackupTotalGB?: unknown
  sim1Number?: string | null
  sim2Number?: string | null
  bitrixAccountId?: string | null
  chargerCableAssetId?: string | null
  chargerAdapterAssetId?: string | null
}

const eventTone: Record<string, 'green' | 'blue' | 'amber' | 'red' | 'violet' | 'slate'> = {
  ASSIGNED: 'blue', RETURNED: 'green', REASSIGNED: 'violet', UPDATED: 'slate', DISCREPANCY: 'red', NOTE: 'amber',
}

type TimelineRow = {
  id: string
  eventType: string
  createdAt?: string
  createdBy?: { fullName: string } | null
  snapshot?: Record<string, unknown> | null
}

/**
 * Same-event bucket key. The server stamps every entry of one transaction with the same timestamp,
 * so `eventType` + the timestamp cut at the seconds identifies "one event, several assets" (R3).
 */
function groupKey(e: TimelineRow): string {
  return `${e.eventType}|${e.createdAt ? e.createdAt.slice(0, 19) : ''}`
}

/**
 * R3: a handover writes one ASSIGNED entry per handed-over asset with the SAME snapshot (a phone +
 * cable + adapter produced four identical rows), and a return writes one RETURNED entry per item plus
 * the summary. Group neighbouring entries that share eventType AND the same second into ONE row;
 * a different type or a different second always stays its own row.
 */
function groupTimeline(items: TimelineRow[]): TimelineRow[][] {
  const groups: TimelineRow[][] = []
  for (const e of items) {
    const last = groups[groups.length - 1]
    if (last && groupKey(last[0]) === groupKey(e)) last.push(e)
    else groups.push([e])
  }
  return groups
}

/** Asset ids carried by a timeline snapshot (handover `items`, return `returnItems`, primary `assetId`). */
function snapshotAssetIds(snapshot: Record<string, unknown> | null | undefined): string[] {
  if (!snapshot) return []
  const ids: string[] = []
  const push = (v: unknown) => { if (typeof v === 'string' && v) ids.push(v) }
  push(snapshot.assetId)
  for (const key of ['items', 'returnItems'] as const) {
    const list = snapshot[key]
    if (!Array.isArray(list)) continue
    for (const row of list) if (row && typeof row === 'object') push((row as Record<string, unknown>).assetId)
  }
  return [...new Set(ids)]
}

function TimelineItem({ entries, assetCodes }: { entries: TimelineRow[]; assetCodes: string[] }) {
  const [open, setOpen] = useState(false)
  // Every grouped entry carries the same snapshot (that is why it was written several times), so the
  // first one is the primary entry for the body.
  const e = entries[0]
  const merged = entries.length > 1
  return (
    <li className="relative" data-testid="timeline-row">
      <span className="absolute -left-[31px] top-1 h-3 w-3 rounded-full border-2 border-white bg-brand-500 ring-2 ring-brand-200" />
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={eventTone[e.eventType] ?? 'slate'}>{titleCase(e.eventType)}</Badge>
        <span className="text-xs text-slate-500">{fmtDate(e.createdAt, true)}</span>
        {e.createdBy && <span className="text-xs text-slate-400">by {e.createdBy.fullName}</span>}
        {merged && <span className="text-xs text-slate-400">· {entries.length} entries</span>}
      </div>
      {merged && assetCodes.length > 0 && (
        <p className="mt-1 text-sm text-slate-700">· {assetCodes.join(', ')}</p>
      )}
      {e.snapshot && (
        <>
          <button onClick={() => setOpen((o) => !o)} className="mt-1 text-xs font-medium text-brand-700 hover:underline">{open ? 'Hide' : 'Show'} snapshot</button>
          {open && <pre className="mt-2 max-h-72 overflow-auto rounded-lg bg-slate-900 p-3 text-xs text-slate-100">{JSON.stringify(e.snapshot, null, 2)}</pre>}
        </>
      )}
    </li>
  )
}

export default function AssignmentDetailPage() {
  const { id } = useParams()
  const user = useAuthStore((s) => s.user)
  const { data, isLoading, isError, error, refetch } = useAssignmentDetail(id)
  const [tab, setTab] = useState<'details' | 'timeline'>('details')
  const [tlPage, setTlPage] = useState(1)
  const tl = useAssignmentTimeline(id, tlPage)
  const isAdmin = can(user?.role, 'assets.new')
  const rr = useReturnRecord(data?.status === 'RETURNED' ? id : undefined)
  const unreturnedOpen = rr.data?.unreturned.filter((u) => u.status === 'OPEN').length ?? 0

  // assetId → code for every asset of this assignment (timeline rows only carry ids). Computed before
  // the early returns so the hook order never changes between renders.
  const codeById = useMemo(() => {
    const m = new Map<string, string>()
    if (data?.asset) m.set(data.asset.id, data.asset.code)
    for (const it of data?.items ?? []) if (it.asset) m.set(it.asset.id, it.asset.code)
    return m
  }, [data])
  // One row per event: entries sharing eventType + the same second collapse into a single group (C4).
  const timelineGroups = useMemo(() => groupTimeline((tl.data?.items ?? []) as TimelineRow[]), [tl.data])

  if (isLoading) return <Spinner />
  if (isError || !data) return <ErrorState error={error} onRetry={() => refetch()} />
  const a = data

  // Find the latest RETURNED timeline entry to show the return record (delivery + return data).
  const retEntry = tl.data?.items?.find((e) => e.eventType === 'RETURNED') ?? null
  const retState: ReturnStateData | null = retEntry?.snapshot
    ? ((retEntry.snapshot as Record<string, unknown>).returnState as ReturnStateData)
    : null

  /** Codes of the assets a merged row covers (empty for a single-entry row: nothing was merged). */
  const assetCodesFor = (entries: TimelineRow[]): string[] => {
    if (entries.length < 2) return []
    const ids = snapshotAssetIds(entries[0].snapshot)
    return [...new Set(ids.map((assetId) => codeById.get(assetId)))].filter((c): c is string => !!c)
  }

  /** Safely convert an unknown value to a display string. */

  return (
    <>
      <Link to="/assignments" className="mb-3 inline-flex items-center gap-1 text-sm text-slate-500 hover:text-slate-800"><ArrowLeft className="h-4 w-4" /> Assignments</Link>
      <div className="mb-6 flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="font-mono text-xs font-semibold text-brand-700">{a.assignmentCode}</p>
          <h1 className="text-xl font-semibold text-slate-900 sm:text-2xl">{a.asset?.name ?? 'Assignment'}</h1>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <Badge>{titleCase(a.type)}</Badge><StatusBadge value={a.status} />
            {a.status === 'RETURNED' && unreturnedOpen > 0 && (
              <Link to={`/assignments/${a.id}/return-record`}><Badge tone="amber"><TriangleAlert className="mr-1 h-3 w-3" /> {unreturnedOpen} item{unreturnedOpen === 1 ? '' : 's'} not returned</Badge></Link>
            )}
            {a.employee && <span className="text-sm text-slate-600">{a.employee.fullName}</span>}
            {a.workIdentity && <span className="text-sm text-slate-500">· {a.workIdentity.name}</span>}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Link to={`/assignments/${a.id}/receipt`}><Button variant="secondary"><Printer className="h-4 w-4" /> Print receipt</Button></Link>
          <Link to={`/assignments/${a.id}/label`}><Button variant="secondary"><QrCode className="h-4 w-4" /> Print QR sticker</Button></Link>
          {a.status === 'RETURNED' && (
            <>
              <Link to={`/assignments/${a.id}/return-record`}><Button variant="secondary"><FileText className="h-4 w-4" /> View return record</Button></Link>
              <Link to={`/assignments/${a.id}/return-receipt`}><Button variant="secondary"><Printer className="h-4 w-4" /> Print return receipt</Button></Link>
            </>
          )}
          {isAdmin && a.status === 'ACTIVE' && (
            <Link to={`/assignments/${a.id}/return`}><Button><ArrowRightLeft className="h-4 w-4" /> Return device</Button></Link>
          )}
        </div>
      </div>

      <Tabs
        tabs={[{ id: 'details', label: 'Details' }, { id: 'timeline', label: 'Timeline' }]}
        value={tab}
        onChange={setTab}
      />

      {tab === 'timeline' ? (
        <div className="card p-5">
          {tl.isLoading ? <Spinner /> : tl.isError ? <ErrorState error={tl.error} onRetry={() => tl.refetch()} /> : tl.data?.items.length === 0 ? (
            <EmptyState title="No history yet" hint="Assignment events will appear here." />
          ) : (
            <>
              <ol className="relative ml-2 space-y-5 border-l border-slate-200 pl-6">
                {timelineGroups.map((entries) => (
                  <TimelineItem
                    key={entries[0].id}
                    entries={entries}
                    assetCodes={assetCodesFor(entries)}
                  />
                ))}
              </ol>
              <Pagination page={tl.data?.page ?? 1} pageSize={tl.data?.pageSize ?? 20} total={tl.data?.total ?? 0} onChange={setTlPage} />
            </>
          )}
        </div>
      ) : (
        <div className="grid gap-6 lg:grid-cols-5">
          <div className="space-y-6 lg:col-span-3">
            <div className="card p-5">
              <h2 className="mb-1 text-sm font-semibold text-slate-900">Information</h2>
              <dl className="divide-y divide-slate-100">
                <Row label="Employee">{a.employee?.fullName}</Row>
                <Row label="Department">{a.employee?.department?.name}</Row>
                <Row label="Room">{a.employee?.room?.code}</Row>
                <Row label="Work identity">{a.workIdentity?.name}</Row>
                <Row label="Asset">{a.asset ? <Link to={`/assets/${a.asset.id}`} className="text-brand-700 hover:underline">{a.asset.code} · {a.asset.name}</Link> : '—'}</Row>
                <Row label="Assigned">{fmtDate(a.assignedAt, true)}</Row>
                <Row label="Expected return">{fmtDate(a.expectedReturnAt)}</Row>
                <Row label="Returned">{fmtDate(a.returnedAt, true)}</Row>
                <Row label="Notes">{a.notes}</Row>
              </dl>
            </div>
            {a.phoneDetail && <PhoneDetailPanel pd={a.phoneDetail} />}
            <ItemBlocks a={a} />
            {a.status === 'RETURNED' && retState && (
              <div className="card p-5">
                <h2 className="mb-1 text-sm font-semibold text-slate-900">Return record</h2>
                <dl className="divide-y divide-slate-100 text-sm">
                  <Row label="Condition">{retEntry?.snapshot ? (retEntry.snapshot as Record<string, unknown>).returnCondition ? titleCase(String((retEntry.snapshot as Record<string, unknown>).returnCondition)) : '—' : '—'}</Row>
                  <Row label="Chats 1 (normal)">{fmtVal(retState?.wa1ChatNormalCount as string)}</Row>
                  <Row label="Chats 1 (archived)">{fmtVal(retState?.wa1ChatArchivedCount as string)}</Row>
                  <Row label="Backup date 1">{retState?.wa1BackupDate ? fmtDate(retState.wa1BackupDate as string) : '—'}</Row>
                  <Row label="Backup size 1">{fmtVal(retState?.wa1BackupUsedGB as string)} GB of {fmtVal(retState?.wa1BackupTotalGB as string)} GB</Row>
                  <Row label="Chats 2 (normal)">{fmtVal(retState?.wa2ChatNormalCount as string)}</Row>
                  <Row label="Chats 2 (archived)">{fmtVal(retState?.wa2ChatArchivedCount as string)}</Row>
                  <Row label="Backup date 2">{retState?.wa2BackupDate ? fmtDate(retState.wa2BackupDate as string) : '—'}</Row>
                  <Row label="Backup size 2">{fmtVal(retState?.wa2BackupUsedGB as string)} GB of {fmtVal(retState?.wa2BackupTotalGB as string)} GB</Row>
                  <Row label="SIM 1">{fmtVal(retState?.sim1Number as string)}</Row>
                  <Row label="SIM 2">{fmtVal(retState?.sim2Number as string)}</Row>
                  <Row label="Bitrix">{fmtVal(retState?.bitrixAccountId as string)}</Row>
                  <Row label="Charger cable">{fmtVal(retState?.chargerCableAssetId as string)}</Row>
                  <Row label="Charger adapter">{fmtVal(retState?.chargerAdapterAssetId as string)}</Row>
                </dl>
              </div>
            )}
          </div>
          <div className="lg:col-span-2">
            <AssignmentPhotos a={a} />
          </div>
        </div>
      )}
    </>
  )
}
