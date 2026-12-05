import { useMemo, useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { ArrowLeft, Camera, ChevronLeft, ChevronRight, Check, Loader2, Search, X } from 'lucide-react'
import { z } from 'zod'
import { api } from '@/api/client'
import { useAccounts, useAsset, useAssets, useCategories, useCreatePhoneAssignment, useDepartments, useEmployees, useRooms } from '@/api/hooks'
import type { Account, PhoneAssignmentPayload, WaVariant, WorkIdentityInput } from '@/api/types'
import { WA_VARIANTS } from '@/api/types'
import { useDebounce } from '@/lib/useDebounce'
import { fmtDate, titleCase } from '@/lib/utils'
import { Badge, Button, EmptyState, ErrorState, Field, Input, PageHeader, SearchableSelect, Select, Spinner } from '@/components/ui'
import { WorkIdentityFields, workIdentityFromEmployee, workIdentityIsCallCenter, type WorkIdentityValue } from '@/pages/assignments/WorkIdentityFields'
import { ConditionHint, handoverConditions } from '@/pages/assignments/GenericAssignPage'

/* ------------------------------------------------------------------ */
/* Draft state (form-shaped) + per-step Zod validation + payload       */
/* ------------------------------------------------------------------ */

export interface WaState {
  business: boolean
  phoneNumber: string
  backupEmail: string
  backupDate: string
  backupUsedGB: string
  backupTotalGB: string
  chatNormalCount: string
  chatArchivedCount: string
  appVariant: WaVariant | ''
}

export interface PhotoPick { type: 'FRONT' | 'BACK'; file: File; url: string }

export interface WizardDraft {
  employeeId: string
  workIdentity: WorkIdentityValue
  phoneAssetId: string
  /** Code of the chosen phone (review step). */
  phoneCode: string
  /** Condition of the phone at handover — prefilled from the asset; a change is written back to it. */
  phoneCondition: string
  imei: string
  /** "This phone has a SIM / WhatsApp" — OFF means no SIM/WhatsApp data is required or sent. */
  hasSim: boolean
  sim1Number: string
  sim1AssetId: string
  wa1: WaState
  includeSim2: boolean
  sim2Number: string
  sim2AssetId: string
  wa2: WaState
  bitrixAccountId: string
  chargerCableAssetId: string
  chargerAdapterAssetId: string
  notes: string
}

const emptyWa = (): WaState => ({
  business: true, phoneNumber: '', backupEmail: '', backupDate: '', backupUsedGB: '',
  backupTotalGB: '', chatNormalCount: '', chatArchivedCount: '', appVariant: 'BUSINESS',
})

export const emptyDraft = (): WizardDraft => ({
  employeeId: '', workIdentity: { name: '', departmentTeamId: '', roomId: '' }, phoneAssetId: '', phoneCode: '', phoneCondition: '', imei: '',
  hasSim: true, sim1Number: '', sim1AssetId: '', wa1: emptyWa(),
  includeSim2: false, sim2Number: '', sim2AssetId: '', wa2: emptyWa(),
  bitrixAccountId: '', chargerCableAssetId: '', chargerAdapterAssetId: '', notes: '',
})

const reqInt = (label: string) => z.string().trim().min(1, `${label} is required`).refine((v) => /^\d+$/.test(v), `${label} must be a whole number`)
const optInt = () => z.string().trim().refine((v) => v === '' || /^\d+$/.test(v), 'Must be a whole number')
const optEmail = () => z.string().trim().refine((v) => v === '' || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v), 'Enter a valid email')
const dateOrEmpty = () => z.string().trim().refine((v) => v === '' || !Number.isNaN(new Date(`${v}T00:00:00`).getTime()), 'Enter a valid date')

const waSchema = (required: boolean) => ({
  business: z.boolean(),
  phoneNumber: required ? z.string().trim().min(1, 'Phone number is required') : z.string(),
  backupEmail: required ? optEmail().refine((v) => v !== '', 'Backup email is required') : optEmail(),
  backupDate: required ? dateOrEmpty().refine((v) => v !== '', 'Backup date is required') : dateOrEmpty(),
  backupUsedGB: required ? reqInt('Backup used (GB)') : optInt(),
  backupTotalGB: required ? reqInt('Backup total (GB)') : optInt(),
  chatNormalCount: required ? reqInt('Normal chat count') : optInt(),
  chatArchivedCount: required ? reqInt('Archived chat count') : optInt(),
  appVariant: z.enum(WA_VARIANTS),
})

export const stepSchemas: z.ZodTypeAny[] = [
  // 1. Employee + work identity (manual name + department; name/room validated in `next` for call-centers)
  z.object({
    employeeId: z.string().min(1, 'Select an employee'),
    workIdentity: z.object({
      name: z.string().trim(),
      departmentTeamId: z.string().min(1, 'Select a department'),
      roomId: z.string(),
    }),
  }),
  // 2. Phone
  z.object({ phoneAssetId: z.string().min(1, 'Select a phone'), phoneCondition: z.string().min(1, 'Select the phone condition at handover') }),
  // 3. SIM1 + WhatsApp main — everything optional (a phone can go out with no SIM, SIM only, or SIM + WhatsApp).
  //    Cross-field rules live in validateSimStep().
  z.object({
    hasSim: z.boolean(),
    sim1Number: z.string(),
    sim1AssetId: z.string(),
    wa1: z.object(waSchema(false)),
  }),
  // 4. SIM2 + WhatsApp secondary (optional)
  z.object({
    includeSim2: z.boolean(),
    sim2Number: z.string(),
    wa2: z.object(waSchema(false)),
  }),
  // 5. Bitrix + chargers (all optional)
  z.object({
    bitrixAccountId: z.string(), chargerCableAssetId: z.string(), chargerAdapterAssetId: z.string(),
  }),
  // 6. Photos — both optional, need at least one front for a visible record
  z.object({}),
  // 7. Review — no additional validation
  z.object({}),
]

export function validateStep(schema: z.ZodTypeAny, draft: WizardDraft): Record<string, string> {
  const res = schema.safeParse(draft)
  if (res.success) return {}
  const out: Record<string, string> = {}
  for (const issue of res.error.issues) {
    const key = issue.path.join('.')
    if (!(key in out)) out[key] = issue.message
  }
  return out
}

/** True when the user typed any WhatsApp detail beyond the auto-filled number/variant. */
export const waHasDetails = (w: WaState): boolean =>
  [w.backupEmail, w.backupDate, w.backupUsedGB, w.backupTotalGB, w.chatNormalCount, w.chatArchivedCount].some((v) => v.trim() !== '')

/** Step-3 rules: everything optional, but any WhatsApp detail needs a SIM and a matching number. */
export function validateSimStep(draft: WizardDraft): Record<string, string> {
  if (!draft.hasSim) return {}
  const out = validateStep(stepSchemas[2], draft)
  if (waHasDetails(draft.wa1)) {
    const sim = draft.sim1Number.trim()
    const wn = draft.wa1.phoneNumber.trim()
    if (!sim) out.sim1Number = 'Select the SIM card for this WhatsApp account (or clear the WhatsApp details)'
    else if (wn && wn !== sim) out['wa1.phoneNumber'] = 'WhatsApp number must equal the SIM 1 number'
  }
  return out
}

const toNum = (v: string): number | null => (v === '' ? null : Number(v))
const toStr = (v: string): string | null => (v === '' ? null : v)

/** Builds the §7.6 request body from the draft + selected phone (CHANGE 4: workIdentity instead of workIdentityId). */
export function buildPhonePayload(draft: WizardDraft, isCallCenter: boolean): PhoneAssignmentPayload {
  const w1 = draft.wa1
  const hasSim = draft.hasSim
  const hasWa = hasSim && waHasDetails(w1)
  const useSim2 = hasSim && draft.includeSim2
  const w2 = draft.wa2
  const wi = draft.workIdentity
  const payload: PhoneAssignmentPayload = {
    employeeId: draft.employeeId,
    workIdentityId: undefined,
    phoneAssetId: draft.phoneAssetId,
    phoneCondition: draft.phoneCondition || undefined,
    imei: draft.imei || null,
    sim1Number: hasSim ? toStr(draft.sim1Number) : null,
    sim1AssetId: hasSim ? toStr(draft.sim1AssetId) : null,
    // WhatsApp is only sent when the user filled something in; otherwise nulls.
    wa1Business: hasWa ? w1.business : false,
    wa1PhoneNumber: hasWa ? toStr(w1.phoneNumber) : null,
    wa1BackupEmail: hasWa ? toStr(w1.backupEmail) : null,
    wa1BackupDate: hasWa ? toStr(w1.backupDate) : null,
    wa1BackupUsedGB: hasWa ? toNum(w1.backupUsedGB) : null,
    wa1BackupTotalGB: hasWa ? toNum(w1.backupTotalGB) : null,
    wa1ChatNormalCount: hasWa ? toNum(w1.chatNormalCount) : null,
    wa1ChatArchivedCount: hasWa ? toNum(w1.chatArchivedCount) : null,
    wa1AppVariant: hasWa ? (w1.appVariant as WaVariant) : null,
    sim2Number: useSim2 ? toStr(draft.sim2Number) : null,
    sim2AssetId: useSim2 ? toStr(draft.sim2AssetId) ?? undefined : null,
    wa2Business: w2.business,
    wa2PhoneNumber: useSim2 ? toStr(w2.phoneNumber) : null,
    wa2BackupEmail: useSim2 ? toStr(w2.backupEmail) : null,
    wa2BackupDate: useSim2 ? toStr(w2.backupDate) : null,
    wa2BackupUsedGB: useSim2 ? toNum(w2.backupUsedGB) : null,
    wa2BackupTotalGB: useSim2 ? toNum(w2.backupTotalGB) : null,
    wa2ChatNormalCount: useSim2 ? toNum(w2.chatNormalCount) : null,
    wa2ChatArchivedCount: useSim2 ? toNum(w2.chatArchivedCount) : null,
    wa2AppVariant: w2.appVariant as WaVariant | null,
    bitrixAccountId: toStr(draft.bitrixAccountId) ?? undefined,
    chargerCableAssetId: toStr(draft.chargerCableAssetId) ?? undefined,
    chargerAdapterAssetId: toStr(draft.chargerAdapterAssetId) ?? undefined,
    notes: toStr(draft.notes) ?? undefined,
  }
  if (isCallCenter) {
    // C5 — effective department/room: the employee's own ids while locked to the record, the operator's
    // overridden ids once unlocked. Empty strings are never sent (the API validates them as UUIDs).
    payload.workIdentity = {
      name: wi.name.trim(),
      ...(wi.departmentTeamId ? { departmentTeamId: wi.departmentTeamId } : {}),
      ...(wi.roomId ? { roomId: wi.roomId } : {}),
    }
  } else {
    // C5/BE-1 — explicit `workIdentity: null` = "this handover declares no seat", which lets the server
    // enforce the seat rule for a Call Center employee (types.ts still omits null; one documented cast).
    ;(payload as { workIdentity?: WorkIdentityInput | null }).workIdentity = null
  }
  return payload
}

/* ------------------------------------------------------------------ */
/* Small presentational helpers                                        */
/* ------------------------------------------------------------------ */

/**
 * C6 — Bitrix picker options: only accounts that are NOT bound to another active assignment.
 * Taken and inactive accounts are HIDDEN (not shown disabled); the label is the account identifier.
 */
export const bitrixAccountOptions = (accounts?: Account[] | null): { value: string; label: string }[] =>
  (accounts ?? [])
    .filter((a) => !a.currentAssignmentId && a.isActive !== false)
    .map((a) => ({ value: a.id, label: a.identifier || a.email || a.id }))

/** C6 — WhatsApp backup-email options: same free-account rule, keyed by the email itself. */
export const backupEmailOptions = (accounts?: Account[] | null): { value: string; label: string }[] =>
  (accounts ?? [])
    .filter((a) => !a.currentAssignmentId)
    .map((a) => ({ value: a.email || a.identifier, label: a.email || a.identifier }))

const STEP_TITLES = [
  'Employee & identity', 'Phone', 'SIM 1 + WhatsApp', 'SIM 2 + WhatsApp', 'Bitrix & chargers', 'Photos', 'Review',
]

const ACCEPT = 'image/jpeg,image/png,image/webp'
const MAX_MB = 5

export function WaFields({ wa, onChange, required, title, backupEmailOptions = [] }: {
  wa: WaState; onChange: (w: WaState) => void; required: boolean; title: string; backupEmailOptions?: { value: string; label: string }[]
}) {
  const set = (patch: Partial<WaState>) => onChange({ ...wa, ...patch })
  return (
    <fieldset className="space-y-4 rounded-lg border border-slate-200 p-4">
      <legend className="px-1 text-sm font-semibold text-slate-900">{title}</legend>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Backup Gmail" hint="Gmail account used for WhatsApp backup" required={required}>
          <SearchableSelect
            options={backupEmailOptions}
            value={wa.backupEmail}
            onChange={(v) => set({ backupEmail: v })}
            placeholder="Type to filter emails…"
            selectPlaceholder="— select backup Gmail —"
          />
          <p className="mt-1 text-xs text-slate-500">
            Not in the list? Add the email on the <Link to="/accounts" className="text-brand-700 underline">Accounts page</Link> first.
          </p>
        </Field>
        <Field label="Backup date" required={required}>
          <Input type="date" value={wa.backupDate} onChange={(e) => set({ backupDate: e.target.value })} />
        </Field>
        <Field label="Backup used (GB)" required={required}>
          <Input type="number" min={0} step="0.1" value={wa.backupUsedGB} onChange={(e) => set({ backupUsedGB: e.target.value })} placeholder="12" />
        </Field>
        <Field label="Backup total (GB)" required={required}>
          <Input type="number" min={0} step="0.1" value={wa.backupTotalGB} onChange={(e) => set({ backupTotalGB: e.target.value })} placeholder="15" />
        </Field>
        <Field label="Chat count (normal)" required={required}>
          <Input type="number" min={0} value={wa.chatNormalCount} onChange={(e) => set({ chatNormalCount: e.target.value })} placeholder="4500" />
        </Field>
        <Field label="Chat count (archived)" required={required}>
          <Input type="number" min={0} value={wa.chatArchivedCount} onChange={(e) => set({ chatArchivedCount: e.target.value })} placeholder="210" />
        </Field>
        <Field label="App variant" required={required} className="sm:col-span-2">
          <Select value={wa.appVariant} onChange={(e) => {
            const v = e.target.value as WaVariant
            // Business flag is derived from the app variant (Business/Normal).
            set({ appVariant: v, business: v === 'BUSINESS' })
          }}>
            <option value="">—</option>
            {WA_VARIANTS.map((v) => <option key={v} value={v}>{titleCase(v)}</option>)}
          </Select>
        </Field>
      </div>
    </fieldset>
  )
}

/** "12 GB of 15 GB" style string from used/total. */
export const backupSummary = (used: string, total: string, isWa2 = false) => {
  const label = isWa2 ? 'SIM 2 backup' : 'SIM 1 backup'
  if (!used && !total) return `${label}: not recorded`
  return `${label}: ${used || '—'} GB of ${total || '—'} GB`
}

/* ------------------------------------------------------------------ */
/* The wizard                                                          */
/* ------------------------------------------------------------------ */

function PhonePicker({ draft, setDraft, errors }: {
  draft: WizardDraft; setDraft: (d: WizardDraft) => void; errors: Record<string, string>
}) {
  const categories = useCategories()
  const phoneCat = categories.data?.find((c) => !c.parentId && /^phones$/i.test(c.name))
  const [q, setQ] = useState('')
  const dq = useDebounce(q)
  const list = useAssets(
    {
      q: dq || undefined, categoryId: phoneCat?.id, status: 'AVAILABLE', pageSize: 100,
    },
    !!phoneCat,
  )
  const phones = list.data?.items ?? []
  const selected = phones.find((p) => p.id === draft.phoneAssetId)

  return (
    <div className="space-y-4">
      <div className="relative">
        <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-400" />
        <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search available phones by code, IMEI or name…" className="pl-9" aria-label="Search phones" />
      </div>
      {list.isLoading ? <Spinner /> : list.isError ? <ErrorState error={list.error} /> : phones.length === 0 ? (
        <EmptyState title="No available phones" hint="Create an available phone under Assets before assigning it." action={<Link to="/assets/new"><Button size="sm" variant="secondary">New asset</Button></Link>} />
      ) : (
        <div className="grid gap-2 sm:grid-cols-2">
          {phones.map((p) => (
            <label key={p.id} className={`flex cursor-pointer items-center gap-3 rounded-lg border p-3 text-sm transition ${draft.phoneAssetId === p.id ? 'border-brand-600 bg-brand-50' : 'border-slate-200 hover:bg-slate-50'}`}>
              <input type="radio" name="phone" className="accent-brand-600" checked={draft.phoneAssetId === p.id}
                onChange={() => setDraft({ ...draft, phoneAssetId: p.id, phoneCode: p.code, phoneCondition: p.condition, imei: p.imei ?? '' })} />
              <span className="flex-1">
                <span className="block font-medium text-slate-900">{p.name}</span>
                <span className="block font-mono text-xs text-slate-500">{p.code} · {p.imei ?? 'no IMEI'}</span>
              </span>
              {p.phone && <Badge>{[p.phone.make, p.phone.model].filter(Boolean).join(' ')}</Badge>}
            </label>
          ))}
        </div>
      )}
      {errors.phoneAssetId && <p className="text-xs text-red-600">{errors.phoneAssetId}</p>}
      {selected && (
        <div className="space-y-3 rounded-lg bg-slate-50 p-3 text-sm">
          <div>
            <p className="font-semibold text-slate-900">Selected: {selected.code} · {selected.name}</p>
            <p className="mt-0.5 font-mono text-xs text-slate-500">IMEI {selected.imei ?? '—'} · {selected.phone?.storage ?? '—'} · {selected.condition}</p>
          </div>
          <Field label="Phone condition at handover" required className="sm:max-w-xs">
            <Select value={draft.phoneCondition} onChange={(e) => setDraft({ ...draft, phoneCondition: e.target.value })}>
              {handoverConditions(draft.phoneCondition).map((c) => <option key={c} value={c}>{titleCase(c)}</option>)}
            </Select>
            <ConditionHint assetId={selected.id} fallbackCondition={selected.condition} chosen={draft.phoneCondition} />
          </Field>
        </div>
      )}
    </div>
  )
}

function PhotoStep({ photos, setPhotos }: {
  photos: PhotoPick[]; setPhotos: (p: PhotoPick[]) => void
}) {
  const inputRef = useRef<HTMLInputElement>(null)
  const [localErr, setLocalErr] = useState<string | null>(null)

  const add = (type: 'FRONT' | 'BACK', list: FileList | null) => {
    setLocalErr(null)
    const files = Array.from(list ?? [])
    if (!files.length) return
    const bad = files.find((f) => !ACCEPT.split(',').includes(f.type))
    if (bad) return setLocalErr(`“${bad.name}” is not a JPEG/PNG/WebP image.`)
    const big = files.find((f) => f.size > MAX_MB * 1024 * 1024)
    if (big) return setLocalErr(`“${big.name}” is larger than ${MAX_MB} MB.`)
    const picks = files.map((f) => ({ type, file: f, url: URL.createObjectURL(f) }))
    setPhotos([...photos.filter((p) => p.type !== type), ...picks])
    if (inputRef.current) inputRef.current.value = ''
  }

  const remove = (url: string) => {
    const p = photos.find((x) => x.url === url)
    if (p) URL.revokeObjectURL(p.url)
    setPhotos(photos.filter((x) => x.url !== url))
  }

  return (
    <div className="space-y-4">
      <p className="text-sm text-slate-500">Add a front and a back photo of the phone. They upload to the assignment after it is created.</p>
      {localErr && <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">{localErr}</div>}
      <input ref={inputRef} type="file" accept={ACCEPT} capture="environment" className="hidden"
        onChange={(e) => add(photos.length ? (photos[0].type === 'FRONT' ? 'BACK' : 'FRONT') : 'FRONT', e.target.files)} />
      <div className="grid cursor-pointer gap-4 sm:grid-cols-2" onClick={() => inputRef.current?.click()}>
        {(['FRONT', 'BACK'] as const).map((t) => {
          const pick = photos.find((p) => p.type === t)
          return (
            <div key={t} className={`flex aspect-square flex-col items-center justify-center gap-2 overflow-hidden rounded-xl border-2 border-dashed text-sm transition ${pick ? 'border-emerald-400 bg-emerald-50/40' : 'border-slate-300 text-slate-400 hover:border-slate-400'}`}>
              {pick ? (
                <img src={pick.url} alt={`${titleCase(t)} photo`} className="h-full w-full object-cover" />
              ) : (
                <><Camera className="h-8 w-8" /><span>{titleCase(t)} photo</span></>)
              }
            </div>
          )
        })}
      </div>
      {photos.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {photos.map((p) => (
            <div key={p.url} className="flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs">
              <Badge>{p.type}</Badge><span className="text-slate-600">{p.file.name}</span>
              <button type="button" onClick={() => remove(p.url)} aria-label={`Remove ${p.type}`} className="text-slate-400 hover:text-red-600"><X className="h-4 w-4" /></button>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

export default function PhoneAssignPage() {
  const nav = useNavigate()
  const [step, setStep] = useState(0)
  const [draft, setDraft] = useState<WizardDraft>(emptyDraft)
  const [photos, setPhotos] = useState<PhotoPick[]>([])
  const [errors, setErrors] = useState<Record<string, string>>({})
  /** C5 — department & room are locked to the employee record until the operator clicks "Change". */
  const [identityLocked, setIdentityLocked] = useState(true)

  const employees = useEmployees({ pageSize: 100 })
  const departments = useDepartments()
  const rooms = useRooms()
  const categories = useCategories()
  const chargerCats = useMemo(() => {
    const c = categories.data ?? []
    const charger = c.find((x) => !x.parentId && /charger/i.test(x.name))
    if (!charger) return { cable: [], adapter: [] }
    return {
      cable: c.filter((x) => x.parentId === charger.id && /cable/i.test(x.name)),
      adapter: c.filter((x) => x.parentId === charger.id && /adapter/i.test(x.name)),
    }
  }, [categories.data])
  const cableCat = chargerCats.cable[0]
  const adapterCat = chargerCats.adapter[0]
  const cables = useAssets({ categoryId: cableCat?.id, status: 'AVAILABLE', pageSize: 100 }, !!cableCat)
  const adapters = useAssets({ categoryId: adapterCat?.id, status: 'AVAILABLE', pageSize: 100 }, !!adapterCat)
  const accounts = useAccounts({ kind: 'BITRIX', pageSize: 100 })
  const selectedPhone = useAsset(draft.phoneAssetId || undefined)

  // SIM-card assets (single number source) + Gmail backup accounts (dropdowns).
  const simCat = categories.data?.find((c) => !c.parentId && /sim/i.test(c.name))
  const sims = useAssets({ categoryId: simCat?.id, status: 'AVAILABLE', pageSize: 100 }, !!simCat)
  const gmailBackups = useAccounts({ kind: 'GMAIL', isActive: true, pageSize: 100 })

  /* C6 — only accounts that are not bound to another ACTIVE assignment may be picked. Used ones are
     hidden (not shown disabled): the picker shows the identifier and nothing else. */
  const bitrixOptions = bitrixAccountOptions(accounts.data?.items)
  const gmailOptions = backupEmailOptions(gmailBackups.data?.items)
  const simNumber = (a: { customFields: Record<string, unknown> } | undefined): string => {
      const v = a?.customFields?.phone_number
      if (typeof v === 'string') return v
      if (typeof v === 'number') return String(v)
      return ''
    }

  const employee = employees.data?.items.find((e) => e.id === draft.employeeId) ?? null
  const isCallCenter = workIdentityIsCallCenter(draft.workIdentity, departments.data, employee)

  const pickEmployee = (employeeId: string) => {
    const emp = employees.data?.items.find((e) => e.id === employeeId)
    setDraft({
      ...draft,
      employeeId,
      // C5 — choosing an employee prefills BOTH department and room from their record and re-locks them.
      workIdentity: { ...workIdentityFromEmployee(emp), name: employeeId === draft.employeeId ? draft.workIdentity.name : '' },
    })
    setIdentityLocked(true)
    setErrors({})
  }

  const next = () => {
    const e = step === 2 ? validateSimStep(draft) : validateStep(stepSchemas[step], draft)
    // C5 — the seat block follows the EFFECTIVE department (employee record or unlocked override).
    if (step === 0) {
      if (!draft.workIdentity.departmentTeamId && employee) e['workIdentity.departmentTeamId'] = 'This employee has no department on their record — use “Change” and pick one'
      if (isCallCenter) {
        if (!draft.workIdentity.name.trim()) e['workIdentity.name'] = 'Work identity name is required for call-center'
        if (!draft.workIdentity.roomId) {
          e['workIdentity.roomId'] = identityLocked
            ? 'No room on the employee record — click “Change” and pick a room'
            : 'Select a room for call-center identity'
        }
      }
    }
    setErrors(e)
    if (Object.keys(e).length) return
    setStep((s) => Math.min(s + 1, 6))
  }
  const back = () => setStep((s) => Math.max(s - 1, 0))

  const create = useCreatePhoneAssignment()

  const submit = async () => {
    create.mutate(buildPhonePayload(draft, isCallCenter), {
      onSuccess: async (assignment) => {
        // Upload collected photos to the newly created assignment (contract §4.12 pattern).
        if (photos.length) {
          const front = photos.filter((p) => p.type === 'FRONT').map((p) => p.file)
          const back = photos.filter((p) => p.type === 'BACK').map((p) => p.file)
          try {
            if (front.length) {
              const f = new FormData(); f.append('type', 'FRONT'); f.append('assetId', draft.phoneAssetId); f.append('context', 'HANDOVER'); front.forEach((x) => f.append('photos', x))
              await api.upload(`/assignments/${assignment.id}/photos`, f)
            }
            if (back.length) {
              const f = new FormData(); f.append('type', 'BACK'); f.append('assetId', draft.phoneAssetId); f.append('context', 'HANDOVER'); back.forEach((x) => f.append('photos', x))
              await api.upload(`/assignments/${assignment.id}/photos`, f)
            }
          } catch {
            // Photos are supplementary; still navigate so the assignment isn't lost.
          }
        }
        nav(`/assignments/${assignment.id}`, { replace: true })
      },
    })
  }

  return (
    <>
      <Link to="/assets" className="mb-3 inline-flex items-center gap-1 text-sm text-slate-500 hover:text-slate-800"><ArrowLeft className="h-4 w-4" /> Assets</Link>
      <PageHeader title="Assign a phone" subtitle="7-step wizard matching the sofia handover flow" />
      <div className="grid gap-4 sm:grid-cols-0">
        {/* Step indicator */}
        <ol className="mb-1 flex flex-wrap items-center gap-1 text-xs">
          {STEP_TITLES.map((t, i) => (
            <li key={t} className="flex items-center gap-1">
              <button type="button" onClick={() => i < step && setStep(i)} className={`flex items-center gap-1 rounded-full px-2 py-1 font-medium transition ${i === step ? 'bg-brand-600 text-white' : i < step ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-100 text-slate-500'}`}>
                {i < step ? <Check className="h-3 w-3" /> : <span className="h-3 w-3 rounded-full bg-current opacity-40" />}
                <span className="hidden sm:inline">{i + 1}. {t}</span>
                <span className="sm:hidden">{i + 1}</span>
              </button>
              {i < STEP_TITLES.length - 1 && <span className="h-px w-3 bg-slate-300" />}
            </li>
          ))}
        </ol>
      </div>

      <div className="card p-5 sm:p-6">
        {step === 0 && (
          <div className="space-y-4">
            <Field label="Employee" required error={errors.employeeId} className="sm:max-w-sm">
              <SearchableSelect
                options={(employees.data?.items ?? []).map((emp) => ({ value: emp.id, label: emp.fullName }))}
                value={draft.employeeId}
                onChange={pickEmployee}
                placeholder="Type to filter employees…"
                selectPlaceholder="— select employee —"
              />
            </Field>
            <WorkIdentityFields
              value={draft.workIdentity}
              onChange={(patch) => setDraft({ ...draft, workIdentity: { ...draft.workIdentity, ...patch } })}
              errors={errors}
              employee={employee}
              locked={identityLocked}
              onToggleLock={setIdentityLocked}
            />
            {identityLocked && isCallCenter && !rooms.data?.length && (
              <p className="text-xs text-amber-700">No rooms loaded — call-center identities need a room; use “Change” to pick one.</p>
            )}
          </div>
        )}

        {step === 1 && <PhonePicker draft={draft} setDraft={setDraft} errors={errors} />}

        {step === 2 && (
          <div className="space-y-4">
            <label className="flex items-center gap-2 text-sm font-medium text-slate-800">
              <input type="checkbox" className="accent-brand-600" checked={draft.hasSim}
                onChange={(e) => setDraft({ ...draft, hasSim: e.target.checked })} />
              This phone has a SIM / WhatsApp
            </label>
            {!draft.hasSim && (
              <p className="rounded-lg bg-slate-50 p-3 text-sm text-slate-600">The phone will be delivered without a SIM or WhatsApp account. Nothing on this step is required.</p>
            )}
            {draft.hasSim && (<>
            <Field label="SIM card asset" error={errors.sim1Number}
              hint="Optional. The SIM's number is the single source for both SIM 1 and the main WhatsApp number.">
              <SearchableSelect
                options={(sims.data?.items ?? []).map((s) => ({ value: s.id, label: `${s.code} · ${s.name} · ${simNumber(s) || 'no number'}` }))}
                value={draft.sim1AssetId}
                onChange={(id) => {
                  const asset = sims.data?.items.find((s) => s.id === id)
                  const num = simNumber(asset)
                  setDraft({ ...draft, sim1AssetId: id, sim1Number: num, wa1: { ...draft.wa1, phoneNumber: num } })
                }}
                placeholder="Type to filter SIMs…"
                selectPlaceholder="— select SIM card asset —"
              />
              {draft.sim1Number && (
                <p className="mt-1 text-xs text-slate-500">SIM 1 / WhatsApp number: <span className="font-mono font-semibold text-slate-800">{draft.sim1Number}</span></p>
              )}
            </Field>
            <p className="text-xs text-slate-500">WhatsApp details are optional. If you fill in any of them, a SIM card must be selected above.</p>
            {errors['wa1.phoneNumber'] && <p className="text-xs text-red-600">{errors['wa1.phoneNumber']}</p>}
            <WaFields title="Main WhatsApp (optional)" wa={draft.wa1} onChange={(wa1) => setDraft({ ...draft, wa1 })} required={false} backupEmailOptions={gmailOptions} />
            </>)}
          </div>
        )}

        {step === 3 && !draft.hasSim && (
          <p className="rounded-lg bg-slate-50 p-3 text-sm text-slate-600">No SIM on this phone — nothing to add here. Continue to the next step.</p>
        )}
        {step === 3 && draft.hasSim && (
          <div className="space-y-4">
            <label className="flex items-center gap-2 text-sm font-medium text-slate-800">
              <input type="checkbox" className="accent-brand-600" checked={draft.includeSim2}
                onChange={(e) => setDraft({ ...draft, includeSim2: e.target.checked })} />
              Add a secondary SIM / WhatsApp account
            </label>
            {draft.includeSim2 && (
              <div className="space-y-4">
                <Field label="SIM card asset (secondary)"
                  hint="The SIM's number is the single source for both SIM 2 and the secondary WhatsApp number.">
                  <SearchableSelect
                    options={(sims.data?.items ?? []).map((s) => ({ value: s.id, label: `${s.code} · ${s.name} · ${simNumber(s) || 'no number'}` }))}
                    value={draft.sim2AssetId}
                    onChange={(id) => {
                      const asset = sims.data?.items.find((s) => s.id === id)
                      const num = simNumber(asset)
                      setDraft({ ...draft, sim2AssetId: id, sim2Number: num, wa2: { ...draft.wa2, phoneNumber: num } })
                    }}
                    placeholder="Type to filter SIMs…"
                    selectPlaceholder="— select SIM card asset —"
                  />
                  {draft.sim2Number && (
                    <p className="mt-1 text-xs text-slate-500">SIM 2 / WhatsApp number: <span className="font-mono font-semibold text-slate-800">{draft.sim2Number}</span></p>
                  )}
                </Field>
                <WaFields title="Secondary WhatsApp" wa={draft.wa2} onChange={(wa2) => setDraft({ ...draft, wa2 })} required={false} backupEmailOptions={gmailOptions} />
              </div>
            )}
          </div>
        )}

        {step === 4 && (
          <div className="space-y-4">
            <Field label="Bitrix account" error={errors.bitrixAccountId}>
              <SearchableSelect
                options={bitrixOptions}
                value={draft.bitrixAccountId}
                onChange={(bitrixAccountId) => setDraft({ ...draft, bitrixAccountId })}
                placeholder="Type to filter accounts…"
                selectPlaceholder="— none —"
              />
              <p className="mt-1 text-xs text-slate-500">
                Only accounts that are not on another active assignment are listed. Not in the list? Add the account on the{' '}
                <Link to="/accounts" className="text-brand-700 underline">Accounts page</Link> first.
              </p>
            </Field>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Charger cable" error={errors.chargerCableAssetId}>
                <SearchableSelect
                  options={(cables.data?.items ?? []).map((a) => ({ value: a.id, label: `${a.code} · ${a.name} · ${a.condition}` }))}
                  value={draft.chargerCableAssetId}
                  onChange={(chargerCableAssetId) => setDraft({ ...draft, chargerCableAssetId })}
                  placeholder="Type to filter cables…"
                  selectPlaceholder="— none —"
                />
              </Field>
              <Field label="Charger adapter" error={errors.chargerAdapterAssetId}>
                <SearchableSelect
                  options={(adapters.data?.items ?? []).map((a) => ({ value: a.id, label: `${a.code} · ${a.name} · ${a.condition}` }))}
                  value={draft.chargerAdapterAssetId}
                  onChange={(chargerAdapterAssetId) => setDraft({ ...draft, chargerAdapterAssetId })}
                  placeholder="Type to filter adapters…"
                  selectPlaceholder="— none —"
                />
              </Field>
            </div>
            <Field label="Notes">
              <Input value={draft.notes} onChange={(e) => setDraft({ ...draft, notes: e.target.value })} placeholder="Optional notes" />
            </Field>
          </div>
        )}

        {step === 5 && <PhotoStep photos={photos} setPhotos={setPhotos} />}

        {step === 6 && (
          <div className="space-y-3">
            <h2 className="text-base font-semibold text-slate-900">Review the handover</h2>
            <ReviewSnapshot
              draft={draft}
              photos={photos}
              names={{
                employee: employees.data?.items.find((e) => e.id === draft.employeeId)?.fullName,
                department: departments.data?.find((d) => d.id === draft.workIdentity.departmentTeamId)?.name,
                room: rooms.data?.find((r) => r.id === draft.workIdentity.roomId)?.code,
                phone: selectedPhone.data?.asset?.name,
                bitrix: accounts.data?.items.find((a) => a.id === draft.bitrixAccountId)?.identifier,
                cable: cables.data?.items.find((a) => a.id === draft.chargerCableAssetId)?.code,
                adapter: adapters.data?.items.find((a) => a.id === draft.chargerAdapterAssetId)?.code,
              }}
            />
            {create.isError && (
              <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
                {(create.error as Error).message}
              </div>
            )}
          </div>
        )}

        <div className="mt-6 flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 pt-4">
          <div>
            <Button variant="secondary" onClick={back} disabled={step === 0}><ChevronLeft className="h-4 w-4" /> Back</Button>
          </div>
          <div className="flex items-center gap-2">
            {step > 0 && <Button variant="ghost" size="sm" onClick={() => setStep(0)}>Start over</Button>}
            {step < 6 ? (
              <Button onClick={next}>Next <ChevronRight className="h-4 w-4" /></Button>
            ) : (
              <Button onClick={submit} loading={create.isPending} disabled={create.isPending}>
                {create.isPending ? <><Loader2 className="h-4 w-4 animate-spin" /> Assigning…</> : <>Assign phone</>}
              </Button>
            )}
          </div>
        </div>
        {Object.keys(errors).length > 0 && (
          <div role="alert" className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
            <p className="font-semibold">Please fix the highlighted fields to continue:</p>
            <ul className="mt-1 list-inside list-disc space-y-0.5">
              {Object.values(errors).map((m, i) => <li key={i}>{m}</li>)}
            </ul>
          </div>
        )}
      </div>
    </>
  )
}

/* ------------------------------------------------------------------ */
/* Review snapshot (exact "12 GB of 15 GB" style strings)              */
/* ------------------------------------------------------------------ */

export function ReviewSnapshot({ draft, photos, names }: {
  draft: WizardDraft; photos: PhotoPick[]; names?: Record<string, string | undefined>
}) {
  const row = (label: string, value: React.ReactNode) => (
    <div className="grid grid-cols-3 gap-2 py-2 text-sm">
      <dt className="text-slate-500">{label}</dt><dd className="col-span-2 break-words text-slate-900">{value || '—'}</dd>
    </div>
  )
  const w1 = draft.wa1
  const w2 = draft.wa2
  const showWa = draft.hasSim && waHasDetails(w1)
  return (
    <dl className="divide-y divide-slate-100">
      {row('Employee', names?.employee ?? draft.employeeId)}
      {row('Work identity', draft.workIdentity.name || '—')}
      {row('Department', names?.department ?? draft.workIdentity.departmentTeamId)}
      {row('Room', names?.room ?? draft.workIdentity.roomId)}
      {row('Phone', names?.phone ? <span><span className="font-mono text-xs font-semibold">{draft.phoneCode}</span> · {names.phone} · {draft.imei || 'no IMEI'}</span> : <span className="font-mono">{draft.phoneCode || draft.phoneAssetId}</span>)}
      {row('Phone condition', draft.phoneCondition && titleCase(draft.phoneCondition))}
      {row('SIM 1', draft.hasSim ? (draft.sim1Number || 'No SIM selected') : 'No SIM / WhatsApp')}
      {showWa && (
        <>
          {row('WhatsApp 1 (main)', `${w1.business ? 'Business' : 'Normal'} · ${w1.phoneNumber || '—'}`)}
          {row('Contact', w1.phoneNumber)}
          {row('Backup email (main)', w1.backupEmail)}
          {row('Last backup (main)', `${w1.backupDate ? fmtDate(w1.backupDate) : '—'} · ${backupSummary(w1.backupUsedGB, w1.backupTotalGB)}`)}
          {row('Chats (main)', `normal ${w1.chatNormalCount || '0'} · archived ${w1.chatArchivedCount || '0'}`)}
          {row('App variant (main)', w1.appVariant && titleCase(w1.appVariant))}
        </>
      )}
      {draft.hasSim && draft.includeSim2 && (
        <>
          {row('SIM 2', draft.sim2Number)}
          {row('WhatsApp 2', `${w2.business ? 'Business' : 'Normal'} · ${w2.phoneNumber || ''}`)}
          {row('Backup email (SIM 2)', w2.backupEmail)}
          {row('Last backup (SIM 2)', `${w2.backupDate ? fmtDate(w2.backupDate) : ''} · ${backupSummary(w2.backupUsedGB, w2.backupTotalGB, true)}`)}
          {row('Chats (SIM 2)', `normal ${w2.chatNormalCount || '0'} · archived ${w2.chatArchivedCount || '0'}`)}
          {row('App variant (SIM 2)', w2.appVariant && titleCase(w2.appVariant))}
        </>
      )}
      {row('Bitrix account', names?.bitrix ?? draft.bitrixAccountId)}
      {row('Charger cable', names?.cable ?? draft.chargerCableAssetId)}
      {row('Charger adapter', names?.adapter ?? draft.chargerAdapterAssetId)}
      {row('Notes', draft.notes)}
      {row('Photos', photos.length ? photos.map((p) => p.type).join(', ') : '—')}
    </dl>
  )
}
