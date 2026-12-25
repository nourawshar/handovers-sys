import { useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { ArrowLeft, ArrowRight, CheckCircle2, FileText, Printer, TriangleAlert } from 'lucide-react'
import { useResolveUnreturned, useReturnRecord } from '@/api/hooks'
import { useBackToList } from '@/hooks/listUrlState'
import { errorText } from '@/api/client'
import type { ComparisonField, Photo, ReturnRecord, UnreturnedEntry } from '@/api/types'
import { CONDITIONS } from '@/api/types'
import { useAuthStore } from '@/store/auth'
import { can } from '@/lib/permissions'
import { fmtDate } from '@/lib/utils'
import { Badge, Button, Dialog, EmptyState, ErrorState, Field, Select, Spinner, Textarea } from '@/components/ui'
import { comparisonChanged, groupComparison } from '@/lib/comparisonGroups'
import PhotoLightbox from '@/components/PhotoLightbox'
import { AssignmentCondition, comparisonLabel, comparisonValue, conditionLabel, photoTypeLabel, roleLabel, severityLabel } from '@/components/AssignmentLabels'

const severityTone: Record<string, 'red' | 'amber' | 'slate'> = { CRITICAL: 'red', WARNING: 'amber', INFO: 'slate' }

/** Rank best → worst; a higher number is a worse condition. */
export const conditionRank = (c?: string | null): number => (c ? (CONDITIONS as readonly string[]).indexOf(c.toUpperCase()) : -1)

/** worse = red, better = green, same/unknown = slate. */
export function conditionChange(from?: string | null, to?: string | null): 'worse' | 'better' | 'same' | 'unknown' {
  const a = conditionRank(from)
  const b = conditionRank(to)
  if (a < 0 || b < 0) return 'unknown'
  return b > a ? 'worse' : b < a ? 'better' : 'same'
}

export const changeColour = { worse: 'text-red-600 dark:text-red-400', better: 'text-emerald-600 dark:text-emerald-400', same: 'text-slate-500', unknown: 'text-slate-400' } as const

function ConditionArrow({ from, to }: { from?: string | null; to?: string | null }) {
  const { t } = useTranslation('assignments')
  const ch = conditionChange(from, to)
  return (
    <span className="inline-flex items-center gap-1.5" data-change={ch}>
      {from ? conditionLabel(t, from) : '—'}
      <ArrowRight className={`h-3.5 w-3.5 ${changeColour[ch]} rtl:rotate-180`} aria-hidden="true" />
      <span className={`font-medium ${ch === 'worse' ? 'text-red-600 dark:text-red-400' : ch === 'better' ? 'text-emerald-600 dark:text-emerald-400' : 'text-slate-900'}`}>{to ? conditionLabel(t, to) : '—'}</span>
      {ch === 'worse' && <span className="sr-only">{t('record.worseSr')}</span>}
      {ch === 'better' && <span className="sr-only">{t('record.betterSr')}</span>}
    </span>
  )
}

function Section({ title, children, right }: { title: string; children: React.ReactNode; right?: React.ReactNode }) {
  return (
    <div className="card overflow-hidden">
      <div className="flex items-center justify-between border-b border-slate-200 bg-slate-50 px-4 py-2 text-xs font-semibold uppercase tracking-wide text-slate-500">
        <span>{title}</span>{right}
      </div>
      {children}
    </div>
  )
}

function PhotoGroup({ heading, photos, record }: { heading: string; photos: Photo[]; record: ReturnRecord }) {
  const { t } = useTranslation('assignments')
  const label = (p: Photo) => {
    if (!p.assetId) return t('record.wholeAssignment')
    const it = record.items.find((i) => i.assetId === p.assetId)
    return it ? `${it.code} · ${it.name}` : t('record.itemFallback')
  }
  const [open, setOpen] = useState<number | null>(null)
  const items = photos.map((p) => ({
    url: p.url,
    alt: t('record.photoAlt', { heading, type: photoTypeLabel(t, p.type) }),
    caption: `${heading} · ${photoTypeLabel(t, p.type)} · ${label(p)}`,
  }))
  return (
    <div>
      <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">{heading}</h3>
      {photos.length === 0 ? <p className="text-xs text-slate-400">{t('common:none')}</p> : (
        <div className="grid grid-cols-2 gap-3">
          {photos.map((p, i) => (
            <button
              key={p.id}
              type="button"
              onClick={() => setOpen(i)}
              className="overflow-hidden rounded-lg border border-slate-200 bg-slate-100 text-start"
            >
              <img src={p.url} alt={t('record.photoAlt', { heading, type: photoTypeLabel(t, p.type) })} loading="lazy" className="aspect-square w-full object-cover" />
              <span className="block px-2 pt-1 text-xs font-medium text-slate-600">{photoTypeLabel(t, p.type)}</span>
              <span className="block truncate px-2 pb-1 text-xs text-slate-500">{label(p)}</span>
            </button>
          ))}
        </div>
      )}
      {open !== null && <PhotoLightbox items={items} index={open} onIndex={setOpen} onClose={() => setOpen(null)} />}
    </div>
  )
}

/** Mark as returned / lost modal. The condition select only applies to a returned ASSET. */
function ResolveModal({ assignmentId, entry, resolution, onClose }: {
  assignmentId: string
  entry: UnreturnedEntry
  resolution: 'RETURNED' | 'LOST'
  onClose: () => void
}) {
  const { t } = useTranslation(['assignments', 'common'])
  const resolve = useResolveUnreturned(assignmentId)
  const [condition, setCondition] = useState('')
  const [notes, setNotes] = useState('')
  const showCondition = resolution === 'RETURNED' && entry.kind === 'ASSET'
  const submit = () => {
    resolve.mutate(
      {
        ...(entry.assetId ? { assetId: entry.assetId } : { accountId: entry.accountId! }),
        resolution,
        ...(showCondition && condition ? { condition } : {}),
        ...(notes.trim() ? { notes: notes.trim() } : {}),
      },
      { onSuccess: onClose },
    )
  }
  const title = resolution === 'RETURNED' ? t('record.markReturned') : t('record.markLost')
  return (
    <Dialog
      title={title}
      onClose={onClose}
      width="max-w-md"
      footer={<>
        <Button type="button" variant="secondary" onClick={onClose}>{t('common:cancel')}</Button>
        <Button type="button" onClick={submit} loading={resolve.isPending} disabled={resolve.isPending}>{title}</Button>
      </>}
    >
        <p className="mb-4 text-sm text-slate-600"><span className="font-mono text-xs font-semibold" dir="ltr">{entry.code}</span> · {entry.name}</p>
        {resolution === 'LOST' && (
          <p className="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/15 dark:text-amber-300">
            {entry.kind === 'ASSET' ? t('record.lostAssetWarning') : t('record.lostAccountWarning')}
          </p>
        )}
        <div className="grid gap-4">
          {showCondition && (
            <Field label={t('record.conditionNow')} hint={t('record.conditionNowHint')}>
              <Select value={condition} onChange={(e) => setCondition(e.target.value)} aria-label={t('record.conditionNow')}>
                <option value="">{t('record.keepCondition')}</option>
                {CONDITIONS.map((c) => <option key={c} value={c}>{conditionLabel(t, c)}</option>)}
              </Select>
            </Field>
          )}
          <Field label={t('common:notes')}>
            <Textarea value={notes} maxLength={1000} onChange={(e) => setNotes(e.target.value)} placeholder={t('record.notesPlaceholder')} />
          </Field>
          {resolve.isError && <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700 dark:border-red-500/30 dark:bg-red-500/15 dark:text-red-300">{errorText(resolve.error, t)}</div>}
        </div>
    </Dialog>
  )
}

function UnreturnedPanel({ record, canEdit }: { record: ReturnRecord; canEdit: boolean }) {
  const { t } = useTranslation(['assignments', 'common'])
  const [target, setTarget] = useState<{ entry: UnreturnedEntry; resolution: 'RETURNED' | 'LOST' } | null>(null)
  const open = record.unreturned.filter((u) => u.status === 'OPEN')
  if (record.unreturned.length === 0) return null
  return (
    <Section
      title={t('record.unreturnedItems')}
      right={open.length > 0 ? <Badge tone="amber">{t('record.openCount', { count: open.length })}</Badge> : <Badge tone="green">{t('record.allSettled')}</Badge>}
    >
      <ul className="divide-y divide-slate-100 text-sm" data-testid="unreturned-list">
        {record.unreturned.map((u) => {
          const key = u.assetId ?? u.accountId ?? u.code
          return (
            <li key={key} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-xs font-semibold text-slate-700" dir="ltr">{u.code}</span>
                  <span className="text-slate-700">{u.name}</span>
                  <Badge>{roleLabel(t, u.role || u.kind)}</Badge>
                  {u.status === 'OPEN'
                    ? <Badge tone="amber">{t('record.notReturned')}</Badge>
                    : <Badge tone={u.resolution?.kind === 'LOST' ? 'red' : 'green'}>{u.resolution?.kind === 'LOST' ? t('record.lost') : t('record.returnedLate')}</Badge>}
                </div>
                {u.status === 'RESOLVED' && u.resolution && (
                  <p className="mt-1 text-xs text-slate-500">
                    {u.resolution.by ? t('record.resolvedBy', { name: u.resolution.by.fullName, date: fmtDate(u.resolution.at, true) }) : fmtDate(u.resolution.at, true)}
                    {u.resolution.condition ? ` ${t('record.resolvedCondition', { condition: conditionLabel(t, u.resolution.condition) })}` : ''}
                    {u.resolution.notes ? ` · ${u.resolution.notes}` : ''}
                  </p>
                )}
              </div>
              {u.status === 'OPEN' && canEdit && (
                <div className="flex gap-2">
                  <Button type="button" size="sm" variant="secondary" onClick={() => setTarget({ entry: u, resolution: 'RETURNED' })}>{t('record.markReturned')}</Button>
                  <Button type="button" size="sm" variant="secondary" onClick={() => setTarget({ entry: u, resolution: 'LOST' })}>{t('record.markLost')}</Button>
                </div>
              )}
            </li>
          )
        })}
      </ul>
      {target && <ResolveModal assignmentId={record.assignmentId} entry={target.entry} resolution={target.resolution} onClose={() => setTarget(null)} />}
    </Section>
  )
}

function ComparisonTable({ comparison }: { comparison: ComparisonField[] }) {
  const { t } = useTranslation(['assignments', 'common'])
  // Grouped so the report reads top-to-bottom like the handover: device + SIMs, WhatsApp 1, WhatsApp 2,
  // then accounts and chargers — with a separator row per block instead of one flat list.
  const groups = groupComparison(comparison)
  const groupTitle = (k: string) => t(`record.group.${k}`)
  return (
    <Section title={t('back.comparison')}>
      <div className="overflow-x-auto">
        <table className="min-w-full divide-y divide-slate-200">
          <thead className="bg-slate-50">
            <tr><th className="th">{t('back.field')}</th><th className="th">{t('back.atHandover')}</th><th className="th">{t('back.atReturn')}</th><th className="th">{t('back.severity')}</th></tr>
          </thead>
          {groups.map((g) => (
            <tbody key={g.key} className="divide-y divide-slate-100">
              <tr className="bg-slate-100/70 dark:bg-slate-800/40">
                <td colSpan={4} className="px-3 py-1.5 text-xs font-semibold uppercase tracking-wide text-slate-600">{groupTitle(g.key)}</td>
              </tr>
              {g.rows.map((c) => {
                const changed = comparisonChanged(c.valueAtHandover, c.valueAtReturn)
                return (
                  <tr key={c.fieldKey} className={c.isDiscrepancy ? 'bg-amber-50/40 dark:bg-amber-500/10' : ''}>
                    <td className="td font-medium text-slate-900">
                      {comparisonLabel(t, c.fieldKey, c.label)}
                      {changed && !c.isDiscrepancy && <span className="ms-2 text-[11px] font-normal text-slate-500">({t('record.changed')})</span>}
                    </td>
                    <td className="td">{comparisonValue(t, c.valueAtHandover)}</td>
                    <td className={`td ${changed ? 'font-semibold text-slate-900' : ''}`}>{comparisonValue(t, c.valueAtReturn)}</td>
                    <td className="td"><Badge tone={severityTone[c.severity] ?? 'slate'}>{severityLabel(t, c.severity)}</Badge></td>
                  </tr>
                )
              })}
            </tbody>
          ))}
        </table>
      </div>
    </Section>
  )
}

export default function ReturnRecordPage() {
  const { t } = useTranslation(['assignments', 'common'])
  const { id } = useParams()
  const user = useAuthStore((s) => s.user)
  const { data, isLoading, isError, error, refetch } = useReturnRecord(id)
  const canEdit = can(user?.role, 'assets.new')
  const backToAssignments = useBackToList('/assignments')

  if (isLoading) return <Spinner label={t('common:loading')} />
  if (isError || !data) {
    const status = (error as { status?: number } | null)?.status
    return (
      <>
        <Link to={`/assignments/${id}`} className="mb-3 inline-flex items-center gap-1 text-sm text-slate-500 hover:text-slate-800">
          <ArrowLeft className="h-4 w-4 rtl:rotate-180" /> {t('backToAssignment')}
        </Link>
        {status === 404
          ? <div className="card"><EmptyState title={t('record.noRecord')} hint={t('record.noRecordHint')} /></div>
          : <ErrorState error={error} onRetry={() => refetch()} />}
      </>
    )
  }
  const r = data
  const openCount = r.unreturned.filter((u) => u.status === 'OPEN').length
  const discrepancies = r.comparison.filter((c) => c.isDiscrepancy).length

  return (
    <>
      <button
        type="button"
        onClick={backToAssignments}
        className="mb-3 inline-flex items-center gap-1 text-sm text-slate-500 hover:text-slate-800"
      >
        <ArrowLeft className="h-4 w-4 rtl:rotate-180" /> {t('backToAssignments')}
      </button>
      <div className="mb-6 flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="font-mono text-xs font-semibold text-brand-700" dir="ltr">{r.assignmentCode}</p>
          <h1 className="text-xl font-semibold text-slate-900 sm:text-2xl">{t('record.title')}</h1>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <Badge tone="violet">{t('record.returnBadge')}</Badge>
            {r.hasDiscrepancies
              ? <Badge tone="red"><TriangleAlert className="me-1 h-3 w-3" /> {t('record.discrepancies', { count: discrepancies })}</Badge>
              : <Badge tone="green"><CheckCircle2 className="me-1 h-3 w-3" /> {t('record.noDiscrepancies')}</Badge>}
            {openCount > 0 && <Badge tone="amber">{t('record.unreturnedBadge', { count: openCount })}</Badge>}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Link to={`/assignments/${r.assignmentId}/return-receipt`}><Button type="button" variant="secondary"><Printer className="h-4 w-4" /> {t('record.printReceipt')}</Button></Link>
          <Link to={`/assignments/${r.assignmentId}`}><Button type="button" variant="secondary"><FileText className="h-4 w-4" /> {t('record.viewDelivery')}</Button></Link>
        </div>
      </div>

      <div className="space-y-4">
        <div className="card p-5">
          <dl className="grid gap-x-8 gap-y-3 text-sm sm:grid-cols-2 lg:grid-cols-3">
            {([
              [t('common:employee'), r.employee?.fullName],
              [t('common:department'), r.employee?.department?.name],
              [t('common:room'), r.employee?.room?.code],
              [t('field.workIdentity'), r.workIdentity?.name],
              [t('record.returnedBy'), r.returnedBy?.fullName],
              [t('record.returnedOn'), fmtDate(r.returnedAt, true)],
            ] as [string, string | null | undefined][]).map(([k, v]) => (
              <div key={k}><dt className="text-xs text-slate-500">{k}</dt><dd className="font-medium text-slate-900">{v || '—'}</dd></div>
            ))}
          </dl>
        </div>

        <UnreturnedPanel record={r} canEdit={canEdit} />

        <Section title={t('record.itemsTitle', { count: r.items.length })}>
          <div className="overflow-x-auto">
            <table className="min-w-full divide-y divide-slate-200">
              <thead className="bg-slate-50">
                <tr><th className="th">{t('record.item')}</th><th className="th">{t('record.roleColumn')}</th><th className="th">{t('record.serial')}</th><th className="th">{t('record.conditionArrow')}</th><th className="th">{t('record.returnedColumn')}</th></tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {r.items.map((i) => (
                  <tr key={i.assetId} className={i.returned ? '' : 'bg-amber-50/40 dark:bg-amber-500/10'}>
                    <td className="td"><Link to={`/assets/${i.assetId}`} className="font-mono text-xs font-semibold text-brand-700 hover:underline" dir="ltr">{i.code}</Link> <span className="text-slate-700">{i.name}</span></td>
                    <td className="td">{roleLabel(t, i.role)}</td>
                    <td className="td font-mono text-xs" dir="ltr">{i.serialNumber ?? '—'}</td>
                    <td className="td">{i.returned ? <ConditionArrow from={i.conditionAtHandover} to={i.returnCondition} /> : <span className="text-slate-500">{i.conditionAtHandover ? conditionLabel(t, i.conditionAtHandover) : '—'} <ArrowRight className="inline h-3.5 w-3.5 text-slate-400 rtl:rotate-180" /> {t('record.notRecorded')}</span>}</td>
                    <td className="td">{i.returned ? <Badge tone="green">{t('common:yes')}</Badge> : <Badge tone="amber">{t('common:no')}</Badge>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Section>

        {r.comparison.length > 0 && <ComparisonTable comparison={r.comparison} />}

        {(r.returnNotes || r.returnCondition) && (
          <Section title={t('record.returnNotes')}>
            <div className="space-y-2 p-4 text-sm">
              {r.returnCondition && <p><span className="text-slate-500">{t('record.overallCondition')} </span><AssignmentCondition value={r.returnCondition} /></p>}
              {r.returnNotes && <p className="whitespace-pre-wrap text-slate-900">{r.returnNotes}</p>}
            </div>
          </Section>
        )}

        <Section title={t('field.photos')}>
          <div className="grid gap-4 p-4 sm:grid-cols-2">
            <PhotoGroup heading={t('record.atHandover')} photos={r.photos.handover} record={r} />
            <PhotoGroup heading={t('record.atReturn')} photos={r.photos.return} record={r} />
          </div>
        </Section>
      </div>
    </>
  )
}
