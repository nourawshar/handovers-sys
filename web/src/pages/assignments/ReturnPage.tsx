import { useMemo, useRef, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { ArrowLeft, Camera, CheckCircle2, FileText, Printer, TriangleAlert, X } from 'lucide-react'
import { useAssignmentDetail, useAssignmentReturnForm, useSubmitPhoneReturn, useUploadReturnPhotos } from '@/api/hooks'
import type { AssetConditionChange, ComparisonField, Photo, ReturnOutState, ReturnSubmitUnreturned, SelectOption } from '@/api/types'
import { CONDITIONS } from '@/api/types'
import { fmtDate, titleCase } from '@/lib/utils'
import { Badge, Button, EmptyState, ErrorState, Field, Input, SearchableSelect, Select, Spinner, Textarea } from '@/components/ui'
import { ApiErrorBanner } from '@/components/ApiErrorBanner'

/* ------------------------------------------------------------------ */
/* Return-state form model (string-based inputs)                       */
/* ------------------------------------------------------------------ */

interface ReturnFormState {
  returnCondition: string
  returnNotes: string
  wa1ChatNormalCount: string
  wa1ChatArchivedCount: string
  wa1BackupDate: string
  wa1BackupUsedGB: string
  wa1BackupTotalGB: string
  wa2ChatNormalCount: string
  wa2ChatArchivedCount: string
  wa2BackupDate: string
  wa2BackupUsedGB: string
  wa2BackupTotalGB: string
  sim1Number: string
  sim2Number: string
  bitrixAccountId: string
  chargerCableAssetId: string
  chargerAdapterAssetId: string
}

const fromOut = (o: ReturnOutState): ReturnFormState => ({
  returnCondition: o.condition ?? '',
  returnNotes: '',
  wa1ChatNormalCount: o.wa1ChatNormalCount?.toString() ?? '',
  wa1ChatArchivedCount: o.wa1ChatArchivedCount?.toString() ?? '',
  wa1BackupDate: o.wa1BackupDate?.slice(0, 10) ?? '',
  wa1BackupUsedGB: o.wa1BackupUsedGB?.toString() ?? '',
  wa1BackupTotalGB: o.wa1BackupTotalGB?.toString() ?? '',
  wa2ChatNormalCount: o.wa2ChatNormalCount?.toString() ?? '',
  wa2ChatArchivedCount: o.wa2ChatArchivedCount?.toString() ?? '',
  wa2BackupDate: o.wa2BackupDate?.slice(0, 10) ?? '',
  wa2BackupUsedGB: o.wa2BackupUsedGB?.toString() ?? '',
  wa2BackupTotalGB: o.wa2BackupTotalGB?.toString() ?? '',
  sim1Number: o.sim1Number ?? '',
  sim2Number: o.sim2Number ?? '',
  bitrixAccountId: o.bitrixAccountId ?? '',
  chargerCableAssetId: o.chargerCableAssetId ?? '',
  chargerAdapterAssetId: o.chargerAdapterAssetId ?? '',
})

const toNum = (v: string): number | null => (v === '' ? null : Number(v))
const toStr = (v: string): string | null => (v === '' ? null : v)

/** A handover value exists (0 and false are real values, '' / null / undefined are not). */
const hasValue = (v: unknown): boolean => v !== null && v !== undefined && v !== ''

/**
 * Builds the §8.2 return body from the pre-filled out-state.
 *
 * A key is sent **only when the delivery carried one** (the out snapshot has a value for it): the
 * server copies the handover value for omitted keys, and the form must never invent keys — or
 * fabricate a "null at return" — for facts that were never on the handover (e.g. a second SIM).
 * When the handover had a value, the submitted one (even an emptied field → null) is sent so a
 * removed value shows up in the comparison.
 */
function buildReturnPayload(
  f: ReturnFormState,
  out: ReturnOutState,
  itemConditions?: { assetId: string; condition: string }[],
) {
  const ret: Record<string, string | number | null> = { condition: f.returnCondition }
  const put = (key: keyof ReturnFormState, value: string | number | null, handover: unknown) => {
    if (hasValue(handover)) ret[key] = value
  }
  put('wa1ChatNormalCount', toNum(f.wa1ChatNormalCount), out.wa1ChatNormalCount)
  put('wa1ChatArchivedCount', toNum(f.wa1ChatArchivedCount), out.wa1ChatArchivedCount)
  put('wa1BackupDate', toStr(f.wa1BackupDate), out.wa1BackupDate)
  put('wa1BackupUsedGB', toNum(f.wa1BackupUsedGB), out.wa1BackupUsedGB)
  put('wa1BackupTotalGB', toNum(f.wa1BackupTotalGB), out.wa1BackupTotalGB)
  put('wa2ChatNormalCount', toNum(f.wa2ChatNormalCount), out.wa2ChatNormalCount)
  put('wa2ChatArchivedCount', toNum(f.wa2ChatArchivedCount), out.wa2ChatArchivedCount)
  put('wa2BackupDate', toStr(f.wa2BackupDate), out.wa2BackupDate)
  put('wa2BackupUsedGB', toNum(f.wa2BackupUsedGB), out.wa2BackupUsedGB)
  put('wa2BackupTotalGB', toNum(f.wa2BackupTotalGB), out.wa2BackupTotalGB)
  put('sim1Number', toStr(f.sim1Number), out.sim1Number)
  put('sim2Number', toStr(f.sim2Number), out.sim2Number)
  put('bitrixAccountId', toStr(f.bitrixAccountId), out.bitrixAccountId)
  put('chargerCableAssetId', toStr(f.chargerCableAssetId), out.chargerCableAssetId)
  put('chargerAdapterAssetId', toStr(f.chargerAdapterAssetId), out.chargerAdapterAssetId)

  return {
    returnCondition: f.returnCondition,
    returnNotes: toStr(f.returnNotes) ?? undefined,
    itemConditions: itemConditions && itemConditions.length ? itemConditions : undefined,
    return: ret,
  }
}

/* ------------------------------------------------------------------ */
/* Dropdown option helpers (readable labels from BE-1 `out.options`)   */
/* ------------------------------------------------------------------ */

/** Human label for an id value; falls back to the raw value if no matching option is known. */
function optionLabel(value: string | null | undefined, options: SelectOption[]): string {
  if (!value) return '—'
  return options.find((o) => o.value === value)?.label ?? value
}

/**
 * Build the selectable option list for an id field.
 *
 * BE-1 resolves the *handover* value to a human label in `out` (e.g. Bitrix → email,
 * charger → `code — name`), so the pre-selected value is already readable. Keying the options
 * by that same label keeps the dropdown pre-selected and prevents any raw id from leaking into
 * the form or the submitted payload (which keeps BE-1's comparison clean). If the handover value
 * is not among the known options (older backend), prepend it so it is never blanked.
 */
function idFieldOptions(base: SelectOption[], current: string | null): SelectOption[] {
  const seen = new Set<string>()
  const list: SelectOption[] = []
  for (const o of base ?? []) {
    const lab = o.label || o.value
    if (seen.has(lab)) continue
    seen.add(lab)
    list.push({ value: lab, label: lab })
  }
  if (current && !seen.has(current)) list.unshift({ value: current, label: current })
  return list
}

/* ------------------------------------------------------------------ */
/* Comparison result rendering                                         */
/* ------------------------------------------------------------------ */

const severityTone: Record<string, 'red' | 'amber' | 'slate'> = { CRITICAL: 'red', WARNING: 'amber', INFO: 'slate' }

function fmtVal(v: unknown): string {
  if (v === null || v === undefined || v === '') return '—'
  if (typeof v === 'boolean') return v ? 'Yes' : 'No'
  return String(v)
}

function ComparisonTable({ comparison }: { comparison: ComparisonField[] }) {
  return (
    <div className="card overflow-hidden">
      <div className="border-b border-slate-200 bg-slate-50 px-4 py-2 text-xs font-semibold uppercase tracking-wide text-slate-500">Comparison</div>
      <div className="overflow-x-auto">
        <table className="min-w-full divide-y divide-slate-200">
          <thead className="bg-slate-50">
            <tr>
              <th className="th">Field</th><th className="th">At handover</th><th className="th">At return</th><th className="th">Severity</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {comparison.map((c) => (
              <tr key={c.fieldKey} className={c.isDiscrepancy ? 'bg-amber-50/40' : ''}>
                <td className="td font-medium text-slate-900">{c.label}</td>
                <td className="td">{fmtVal(c.valueAtHandover)}</td>
                <td className="td">{fmtVal(c.valueAtReturn)}</td>
                <td className="td"><Badge tone={severityTone[c.severity] ?? 'slate'}>{c.severity}</Badge></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

/** Old (handover) vs new (return) photos, front and back side by side. */
function PhotoComparison({ oldPhotos, newPhotos }: { oldPhotos: Photo[]; newPhotos: Photo[] }) {
  const tile = (t: 'FRONT' | 'BACK', list: Photo[], tone: 'blue' | 'green') => {
    const p = list.find((x) => x.type?.toUpperCase() === t)
    const isHandover = tone === 'blue'
    return p
      ? <div className="relative aspect-square w-full rounded-lg border border-slate-200">
          <img src={p.url} alt={`${titleCase(t)} ${p.type}`} className="aspect-square w-full rounded-lg object-cover" />
          <span className={"absolute bottom-1 right-1 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-600"}>{isHandover ? 'At handover' : 'At return'}</span>
        </div>
      : <div key={t} className="flex aspect-square w-full items-center justify-center rounded-lg border-2 border-dashed text-xs text-slate-400">{titleCase(t)}</div>
  }
  const side = (heading: string, list: Photo[], tone: 'blue' | 'green') => (
    <div>
      <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">{heading}</p>
      <div className="grid grid-cols-2 gap-2">
        {(['FRONT', 'BACK'] as const).map((t) => tile(t, list, tone))}
      </div>
    </div>
  )
  return (
    <div className="card overflow-hidden">
      <div className="border-b border-slate-200 bg-slate-50 px-4 py-2 text-xs font-semibold uppercase tracking-wide text-slate-500">Photos</div>
      <div className="grid gap-4 p-4 sm:grid-cols-2">
        {side('At handover', oldPhotos, 'blue')}
        {side('At return', newPhotos, 'green')}
      </div>
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* Return photos (re-photograph at return) — pick + upload             */
/* ------------------------------------------------------------------ */

const ACCEPT = 'image/jpeg,image/png,image/webp'
const MAX_MB = 5

type ReturnPick = { type: 'FRONT' | 'BACK'; file: File; url: string }

function ReturnPhotoPicker({ photos, uploading, error, onPick, onRemove }: {
  photos: ReturnPick[]
  uploading: boolean
  error: string | null
  onPick: (list: FileList | null) => void
  onRemove: (type: 'FRONT' | 'BACK') => void
}) {
  const inputRef = useRef<HTMLInputElement>(null)
  return (
    <div className="space-y-3">
      <p className="text-sm text-slate-500">Re-photograph the phone: add a front and a back photo.</p>
      {error && <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">{error}</div>}
      {uploading && <p className="text-xs text-slate-500">Uploading…</p>}
      <input ref={inputRef} type="file" accept={ACCEPT} capture="environment" className="hidden"
        onChange={(e) => { onPick(e.target.files); e.target.value = '' }} />
      <div className="grid cursor-pointer gap-4 sm:grid-cols-2" onClick={() => inputRef.current?.click()}>
        {(['FRONT', 'BACK'] as const).map((t) => {
          const pick = photos.find((p) => p.type === t)
          return (
            <div key={t} className={`relative flex aspect-square flex-col items-center justify-center gap-2 overflow-hidden rounded-xl border-2 border-dashed text-sm transition ${pick ? 'border-emerald-400 bg-emerald-50/40' : 'border-slate-300 text-slate-400 hover:border-slate-400'}`}>
              {pick ? (
                <>
                  <img src={pick.url} alt={`${titleCase(t)} photo`} className="h-full w-full object-cover" />
                  <button type="button" onClick={(ev) => { ev.stopPropagation(); onRemove(t) }}
                    aria-label={`Remove ${t} photo`}
                    className="absolute right-2 top-2 rounded-full bg-red-600 p-1 text-white shadow hover:bg-red-700">
                    <X className="h-4 w-4" />
                  </button>
                </>
              ) : (
                <><Camera className="h-8 w-8" /><span>{titleCase(t)} photo</span></>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* The page                                                            */
/* ------------------------------------------------------------------ */

interface ReturnResultState {
  comparison: ComparisonField[]
  hasDiscrepancies: boolean
  assignmentCode: string
  oldPhotos: Photo[]
  newPhotos: Photo[]
  assetConditions: AssetConditionChange[]
  unreturnedItems: ReturnSubmitUnreturned[]
}

function IdSelect({ value, label, options, onChange }: {
  value: string
  label: string
  options: SelectOption[]
  onChange: (v: string) => void
}) {
  return (
    <Field label={label}>
      <SearchableSelect ariaLabel={label} options={options} value={value} onChange={onChange} placeholder="Type to filter…" selectPlaceholder="— none —" />
    </Field>
  )
}

/** A field the delivery never carried: visible for the record, but nothing to return and nothing to submit. */
function NotHandedOver({ label, testId }: { label: string; testId?: string }) {
  return (
    <Field label={label}>
      <p data-testid={testId} className="rounded-lg border border-dashed border-slate-300 bg-slate-50 px-3 py-2 text-sm text-slate-500">
        Not handed over
      </p>
    </Field>
  )
}

/** How an AssignmentItem role reads in the item-condition list. */
const ROLE_LABELS: Record<string, string> = {
  BUNDLED: 'bundled',
  BUNDLED_ITEM: 'bundled',
  CHARGER_CABLE: 'charger cable',
  CHARGER_ADAPTER: 'charger adapter',
  SIM1: 'SIM 1',
  SIM2: 'SIM 2',
}

export default function ReturnPage() {
  const { id } = useParams()
  const { data, isLoading, isError, error, refetch } = useAssignmentReturnForm(id)
  const submit = useSubmitPhoneReturn(id ?? '')
  const upload = useUploadReturnPhotos(id ?? '')
  const [form, setForm] = useState<ReturnFormState | null>(null)
  const [result, setResult] = useState<ReturnResultState | null>(null)
  const [returnPhotos, setReturnPhotos] = useState<ReturnPick[]>([])
  const [persistedPhotos, setPersistedPhotos] = useState<Photo[]>([])
  const [photoErr, setPhotoErr] = useState<string | null>(null)
  // Every asset the delivery carried besides the phone itself (accessories, SIMs, charger cable /
  // adapter). Each one travels back with the phone and can come back in its own condition — the
  // server accepts an `itemConditions` entry for any asset involved in the assignment.
  const detail = useAssignmentDetail(id)
  const returnItems = useMemo(
    () => (detail.data?.items ?? []).filter((i) => i.role !== 'PRIMARY' && i.asset),
    [detail.data],
  )
  const [itemConds, setItemConds] = useState<Record<string, string>>({})
  const itemCondFor = (assetId: string, handover?: string | null) => itemConds[assetId] ?? handover ?? 'GOOD'
  const out = data?.out
  const formState = useMemo(() => (out ? fromOut(out) : null), [out])
  const active = form ?? formState

  // The delivery's second line: these blocks exist only when the handover actually had them.
  const hasSim2 = hasValue(out?.sim2Number)
  const hasSecondWhatsApp =
    hasValue(out?.wa2ChatNormalCount) ||
    hasValue(out?.wa2ChatArchivedCount) ||
    hasValue(out?.wa2BackupDate) ||
    hasValue(out?.wa2BackupUsedGB) ||
    hasValue(out?.wa2BackupTotalGB) ||
    hasValue(out?.wa2BackupEmail)

  const bitrixOpts = useMemo(() => idFieldOptions(out?.options?.bitrixAccounts ?? [], out?.bitrixAccountId ?? null), [out])
  const cableOpts = useMemo(() => idFieldOptions(out?.options?.chargerCables ?? [], out?.chargerCableAssetId ?? null), [out])
  const adapterOpts = useMemo(() => idFieldOptions(out?.options?.chargerAdapters ?? [], out?.chargerAdapterAssetId ?? null), [out])

  if (isLoading) return <Spinner />
  if (isError || !data || !out) {
    const status = (error as { status?: number })?.status
    return (
      <>
        <Link to="/assignments" className="mb-3 inline-flex items-center gap-1 text-sm text-slate-500 hover:text-slate-800"><ArrowLeft className="h-4 w-4" /> Assignments</Link>
        {status === 409 ? (
          <div className="card"><EmptyState title="This assignment is not active" hint="Only active assignments can be returned." /></div>
        ) : (
          <ErrorState error={error} onRetry={() => refetch()} />
        )}
      </>
    )
  }

  const set = (patch: Partial<ReturnFormState>) => setForm({ ...(form ?? formState!), ...patch })

  const addPhoto = (list: FileList | null) => {
    setPhotoErr(null)
    const files = Array.from(list ?? [])
    if (!files.length) return
    const bad = files.find((f) => !ACCEPT.split(',').includes(f.type))
    if (bad) return setPhotoErr(`“${bad.name}” is not a JPEG/PNG/WebP image.`)
    const big = files.find((f) => f.size > MAX_MB * 1024 * 1024)
    if (big) return setPhotoErr(`“${big.name}” is larger than ${MAX_MB} MB.`)
    const t: 'FRONT' | 'BACK' = returnPhotos.some((p) => p.type === 'FRONT') ? 'BACK' : 'FRONT'
    const picks = files.map((f) => ({ type: t, file: f, url: URL.createObjectURL(f) }))
    setReturnPhotos([...returnPhotos.filter((p) => p.type !== t), ...picks])
    upload.mutate({ files, type: t }, {
      onSuccess: (up) => setPersistedPhotos((prev) => [...prev.filter((p) => p.type !== t), ...up]),
      onError: () => setPhotoErr('Saved locally, but the upload to the server failed — this photo will not appear in the comparison.'),
    })
  }

  const removePhoto = (t: 'FRONT' | 'BACK') => {
    const p = returnPhotos.find((x) => x.type === t)
    if (p) URL.revokeObjectURL(p.url)
    setReturnPhotos(returnPhotos.filter((x) => x.type !== t))
    setPersistedPhotos((prev) => prev.filter((x) => x.type !== t))
  }

  const doSubmit = () => {
    // Only send accessories/items whose condition the user actually changed from the handover.
    const changedItems = returnItems
      .filter((i) => itemConds[i.asset!.id] && itemConds[i.asset!.id] !== i.conditionAtHandover)
      .map((i) => ({ assetId: i.asset!.id, condition: itemConds[i.asset!.id] }))
    submit.mutate(buildReturnPayload(form ?? formState!, out, changedItems), {
      onSuccess: (r) => setResult({
        comparison: r.comparison,
        hasDiscrepancies: r.hasDiscrepancies,
        assignmentCode: r.assignmentCode,
        assetConditions: r.assetConditions ?? [],
        unreturnedItems: r.unreturnedItems ?? [],
        oldPhotos: (r.photos?.handover?.length ? r.photos.handover : data?.handoverPhotos) ?? [],
        newPhotos: r.photos?.return?.length
          ? r.photos.return
          : persistedPhotos.length
            ? persistedPhotos
            : returnPhotos.map((p) => ({ id: p.url, type: p.type, url: p.url, fileName: p.file.name })),
      }),
    })
  }

  if (result) {
    return (
      <>
        <Link to={`/assignments/${id}`} className="mb-3 inline-flex items-center gap-1 text-sm text-slate-500 hover:text-slate-800"><ArrowLeft className="h-4 w-4" /> Back to assignment</Link>
        <div className="mb-6 flex flex-wrap items-start justify-between gap-3">
          <div>
            <p className="font-mono text-xs font-semibold text-brand-700">{result.assignmentCode}</p>
            <h1 className="text-xl font-semibold text-slate-900 sm:text-2xl">Return complete</h1>
          </div>
          {result.hasDiscrepancies ? (
            <Badge tone="red"><TriangleAlert className="mr-1 h-3 w-3" /> {result.comparison.filter((c) => c.isDiscrepancy).length} discrepancies</Badge>
          ) : (
            <Badge tone="green"><CheckCircle2 className="mr-1 h-3 w-3" /> No discrepancies</Badge>
          )}
        </div>
        <div className="mb-4 flex flex-wrap items-center gap-2">
          <Link to={`/assignments/${id}/return-receipt`}><Button type="button"><Printer className="h-4 w-4" /> Print return receipt</Button></Link>
          <Link to={`/assignments/${id}/return-record`}><Button type="button" variant="secondary"><FileText className="h-4 w-4" /> View return record</Button></Link>
        </div>
        {result.unreturnedItems.length > 0 && (
          <div role="alert" className="mb-4 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900" data-testid="unreturned-warning">
            <p className="flex items-center gap-2 font-semibold"><TriangleAlert className="h-4 w-4" /> {result.unreturnedItems.length} item{result.unreturnedItems.length === 1 ? '' : 's'} not returned</p>
            <ul className="mt-2 list-disc pl-6">
              {result.unreturnedItems.map((u) => (
                <li key={`${u.kind}-${u.code}`}><span className="font-mono text-xs font-semibold">{u.code}</span> · {u.name} <span className="text-xs text-amber-700">({titleCase(u.kind)})</span></li>
              ))}
            </ul>
            <p className="mt-2"><Link to={`/assignments/${id}/return-record`} className="font-medium text-amber-900 underline">Open the return record</Link> to mark them returned or lost later.</p>
          </div>
        )}
        <div className="space-y-4">
          {result.assetConditions.length > 0 && (
            <div className="card overflow-hidden" data-testid="asset-conditions">
              <div className="border-b border-slate-200 bg-slate-50 px-4 py-2 text-xs font-semibold uppercase tracking-wide text-slate-500">Asset condition</div>
              <ul className="divide-y divide-slate-100 text-sm">
                {result.assetConditions.map((c) => (
                  <li key={c.assetId} className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
                    <span>
                      <span className="font-mono text-xs font-semibold text-slate-700">{c.code}</span>
                      <span className="ml-2 text-slate-600">{c.name}</span>
                    </span>
                    <span className="text-slate-900">
                      Asset condition is now: <strong>{c.to ? titleCase(c.to) : '—'}</strong>
                      {c.changed
                        ? <span className="ml-2 text-xs text-amber-700">({c.from ? titleCase(c.from) : '—'} → {c.to ? titleCase(c.to) : '—'})</span>
                        : <span className="ml-2 text-xs text-slate-500">(unchanged)</span>}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          <ComparisonTable comparison={result.comparison} />
          <PhotoComparison oldPhotos={result.oldPhotos} newPhotos={result.newPhotos} />
        </div>
      </>
    )
  }

  return (
    <>
      <Link to={`/assignments/${id}`} className="mb-3 inline-flex items-center gap-1 text-sm text-slate-500 hover:text-slate-800"><ArrowLeft className="h-4 w-4" /> Back to assignment</Link>
      <div className="mb-6">
        <p className="font-mono text-xs font-semibold text-brand-700">{data.assignmentCode}</p>
        <h1 className="text-xl font-semibold text-slate-900 sm:text-2xl">Return / handback</h1>
        <p className="mt-1 text-sm text-slate-500">{out.employeeFullName} · {out.workIdentityName} · {out.assetCode} {out.assetName}</p>
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        {/* Handover (out) — read-only */}
        <div className="card p-5">
          <h2 className="mb-3 text-sm font-semibold text-slate-900">Handover</h2>
          <dl className="divide-y divide-slate-100 text-sm">
            <Row label="Condition">{titleCase(out.condition)}</Row>
            <Row label="Chats (normal)">{out.wa1ChatNormalCount ?? '—'}</Row>
            <Row label="Chats (archived)">{out.wa1ChatArchivedCount ?? '—'}</Row>
            <Row label="Backup date">{out.wa1BackupDate ? fmtDate(out.wa1BackupDate) : '—'}</Row>
            <Row label="Backup size">{out.wa1BackupUsedGB ?? '—'} GB of {out.wa1BackupTotalGB ?? '—'} GB</Row>
            {hasSecondWhatsApp && (
              <>
                <Row label="Chats 2 (normal)">{out.wa2ChatNormalCount ?? '—'}</Row>
                <Row label="Chats 2 (archived)">{out.wa2ChatArchivedCount ?? '—'}</Row>
                <Row label="Backup date 2">{out.wa2BackupDate ? fmtDate(out.wa2BackupDate) : '—'}</Row>
                <Row label="Backup size 2">{out.wa2BackupUsedGB ?? '—'} GB of {out.wa2BackupTotalGB ?? '—'} GB</Row>
              </>
            )}
            <Row label="SIM 1">{out.sim1Number}</Row>
            {hasSim2 && <Row label="SIM 2">{out.sim2Number}</Row>}
            <Row label="Bitrix">{out.bitrixAccountId ? optionLabel(out.bitrixAccountId, bitrixOpts) : '—'}</Row>
            <Row label="Charger cable">{out.chargerCableAssetId ? optionLabel(out.chargerCableAssetId, cableOpts) : '—'}</Row>
            <Row label="Charger adapter">{out.chargerAdapterAssetId ? optionLabel(out.chargerAdapterAssetId, adapterOpts) : '—'}</Row>
          </dl>
        </div>

        {/* Return — editable */}
        <div className="card p-5">
          <h2 className="mb-3 text-sm font-semibold text-slate-900">Return</h2>
          <div className="space-y-4">
            <Field label="Condition" required>
              <Select value={active!.returnCondition} onChange={(e) => set({ returnCondition: e.target.value })}>
                {CONDITIONS.map((c) => <option key={c} value={c}>{titleCase(c)}</option>)}
              </Select>
            </Field>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Chats (normal)">
                <Input type="number" min={0} value={active!.wa1ChatNormalCount} onChange={(e) => set({ wa1ChatNormalCount: e.target.value })} />
              </Field>
              <Field label="Chats (archived)">
                <Input type="number" min={0} value={active!.wa1ChatArchivedCount} onChange={(e) => set({ wa1ChatArchivedCount: e.target.value })} />
              </Field>
              <Field label="Backup date">
                <Input type="date" value={active!.wa1BackupDate} onChange={(e) => set({ wa1BackupDate: e.target.value })} />
              </Field>
              <Field label="Backup used (GB)">
                <Input type="number" min={0} step="0.1" value={active!.wa1BackupUsedGB} onChange={(e) => set({ wa1BackupUsedGB: e.target.value })} />
              </Field>
              <Field label="Backup total (GB)">
                <Input type="number" min={0} step="0.1" value={active!.wa1BackupTotalGB} onChange={(e) => set({ wa1BackupTotalGB: e.target.value })} />
              </Field>
            </div>
            {hasSecondWhatsApp && (
              <div className="rounded-xl border border-slate-200 p-4" data-testid="second-whatsapp-block">
                <h3 className="mb-1 text-sm font-semibold text-slate-900">Second WhatsApp</h3>
                <p className="mb-3 text-xs text-slate-500">This delivery carried a second WhatsApp account — record its figures at return.</p>
                <div className="grid gap-4 sm:grid-cols-2">
                  <Field label="Chats 2 (normal)">
                    <Input type="number" min={0} value={active!.wa2ChatNormalCount} onChange={(e) => set({ wa2ChatNormalCount: e.target.value })} />
                  </Field>
                  <Field label="Chats 2 (archived)">
                    <Input type="number" min={0} value={active!.wa2ChatArchivedCount} onChange={(e) => set({ wa2ChatArchivedCount: e.target.value })} />
                  </Field>
                  <Field label="Backup date 2">
                    <Input type="date" value={active!.wa2BackupDate} onChange={(e) => set({ wa2BackupDate: e.target.value })} />
                  </Field>
                  <Field label="Backup used 2 (GB)">
                    <Input type="number" min={0} step="0.1" value={active!.wa2BackupUsedGB} onChange={(e) => set({ wa2BackupUsedGB: e.target.value })} />
                  </Field>
                  <Field label="Backup total 2 (GB)">
                    <Input type="number" min={0} step="0.1" value={active!.wa2BackupTotalGB} onChange={(e) => set({ wa2BackupTotalGB: e.target.value })} />
                  </Field>
                </div>
              </div>
            )}
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="SIM 1">
                <Input value={active!.sim1Number} onChange={(e) => set({ sim1Number: e.target.value })} />
              </Field>
              {hasSim2 && (
                <Field label="SIM 2">
                  <Input value={active!.sim2Number} onChange={(e) => set({ sim2Number: e.target.value })} />
                </Field>
              )}
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              {/* Accessories the delivery did not carry keep their place as a read-only "not handed over"
                  row — nothing to return, and buildReturnPayload never sends those keys. */}
              {hasValue(out.bitrixAccountId) ? (
                <IdSelect label="Bitrix account" value={active!.bitrixAccountId} options={bitrixOpts} onChange={(v) => set({ bitrixAccountId: v })} />
              ) : (
                <NotHandedOver label="Bitrix account" testId="not-handed-over-bitrix" />
              )}
              {hasValue(out.chargerCableAssetId) ? (
                <IdSelect label="Charger cable" value={active!.chargerCableAssetId} options={cableOpts} onChange={(v) => set({ chargerCableAssetId: v })} />
              ) : (
                <NotHandedOver label="Charger cable" testId="not-handed-over-cable" />
              )}
              {hasValue(out.chargerAdapterAssetId) ? (
                <IdSelect label="Charger adapter" value={active!.chargerAdapterAssetId} options={adapterOpts} onChange={(v) => set({ chargerAdapterAssetId: v })} />
              ) : (
                <NotHandedOver label="Charger adapter" testId="not-handed-over-adapter" />
              )}
            </div>
            {returnItems.length > 0 && (
              <div className="rounded-xl border border-slate-200 p-4" data-testid="return-item-conditions">
                <h3 className="mb-1 text-sm font-semibold text-slate-900">Items at return — condition</h3>
                <p className="mb-3 text-xs text-slate-500">
                  Every item the delivery carried comes back with the phone. Set the condition of any that came back worse — only changed ones are sent.
                </p>
                <div className="space-y-2">
                  {returnItems.map((i) => (
                    <div key={i.id} className="grid items-center gap-2 sm:grid-cols-[1fr_10rem]">
                      <span className="text-sm text-slate-800">
                        <span className="font-mono text-xs font-semibold">{i.asset!.code}</span> {i.asset!.name}
                        <span className="ml-2 text-xs text-slate-500">
                          ({ROLE_LABELS[i.role] ?? titleCase(String(i.role))} · at handover: {i.conditionAtHandover ? titleCase(i.conditionAtHandover) : '—'})
                        </span>
                      </span>
                      <Select aria-label={`Condition at return of ${i.asset!.code}`} value={itemCondFor(i.asset!.id, i.conditionAtHandover)}
                        onChange={(e) => setItemConds({ ...itemConds, [i.asset!.id]: e.target.value })}>
                        {CONDITIONS.map((c) => <option key={c} value={c}>{titleCase(c)}</option>)}
                      </Select>
                    </div>
                  ))}
                </div>
              </div>
            )}
            <div className="rounded-xl border border-slate-200 p-4">
              <h3 className="mb-1 text-sm font-semibold text-slate-900">Photos</h3>
              <ReturnPhotoPicker photos={returnPhotos} uploading={upload.isPending} error={photoErr} onPick={addPhoto} onRemove={removePhoto} />
            </div>
            <Field label="Return notes">
              <Textarea value={active!.returnNotes} onChange={(e) => set({ returnNotes: e.target.value })} placeholder="e.g. Charger cable missing" />
            </Field>
            {submit.isError && (
              <ApiErrorBanner error={submit.error} onDismiss={() => submit.reset()} title="The return was not saved" />
            )}
            <Button onClick={doSubmit} loading={submit.isPending} disabled={submit.isPending} className="w-full sm:w-auto">
              Submit return
            </Button>
          </div>
        </div>
      </div>
    </>
  )
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-3 gap-2 py-2.5">
      <dt className="text-slate-500">{label}</dt>
      <dd className="col-span-2 break-words text-slate-900">{children || '—'}</dd>
    </div>
  )
}
