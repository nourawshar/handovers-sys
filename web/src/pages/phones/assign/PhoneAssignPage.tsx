import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { useSmartBack } from '@/lib/back'
import { Trans, useTranslation } from 'react-i18next'
import { ArrowLeft, Camera, ChevronLeft, ChevronRight, Check, Loader2, Search, X } from 'lucide-react'
import { z } from 'zod'
import { ApiError, api, errorText, fieldErrorText } from '@/api/client'
import { useAccounts, useAsset, useAssets, useAssetsByIds, useCategories, useCreatePhoneAssignment, useDepartments, useEmployees, useRooms } from '@/api/hooks'
import type { Account, PhoneAssignmentPayload, WaVariant, WorkIdentityInput } from '@/api/types'
import { WA_VARIANTS } from '@/api/types'
import { useDebouncedValue, useListUrlState, useScrollRestore } from '@/hooks/listUrlState'
import { useDraftPersistence } from '@/hooks/useDraftPersistence'
import { fmtDate } from '@/lib/utils'
import { Badge, Button, DraftRestoredNotice, EmptyState, ErrorState, Field, Input, PageHeader, SearchableSelect, Select, Spinner } from '@/components/ui'
import { conditionLabel, photoTypeLabel, waVariantLabel, type TFn } from '@/components/AssignmentLabels'
import { WorkIdentityFields, workIdentityFromEmployee, workIdentityIsCallCenter, type WorkIdentityValue } from '@/pages/assignments/WorkIdentityFields'
import { ConditionHint, handoverConditions } from '@/pages/assignments/GenericAssignPage'
import {
  MANUAL_BACKUP,
  PHONE_DRAFT_KEY,
  PHONE_DRAFT_TTL_MS,
  PHONE_DRAFT_VERSION,
  initialPhoneWizardState,
  isPhoneWizardState,
  prunePhoneDraft,
  type InvalidRefKey,
  type InvalidRefs,
  type PhotoType,
  type PhoneWizardState,
} from './phoneDraft'

export { MANUAL_BACKUP }

/* ------------------------------------------------------------------ */
/* Draft state (form-shaped) + per-step Zod validation + payload       */
/* ------------------------------------------------------------------ */

export interface WaState {
  business: boolean
  phoneNumber: string
  /** Picker value: '' = no backup account, {@link MANUAL_BACKUP} = typed address, else the Account id. */
  backupAccount: string
  /** The typed address — used only in {@link MANUAL_BACKUP} mode; a linked account is mirrored by the server. */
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
  business: true, phoneNumber: '', backupAccount: '', backupEmail: '', backupDate: '', backupUsedGB: '',
  backupTotalGB: '', chatNormalCount: '', chatArchivedCount: '', appVariant: 'BUSINESS',
})

export const emptyDraft = (): WizardDraft => ({
  employeeId: '', workIdentity: { name: '', departmentTeamId: '', roomId: '' }, phoneAssetId: '', phoneCode: '', phoneCondition: '', imei: '',
  hasSim: true, sim1Number: '', sim1AssetId: '', wa1: emptyWa(),
  includeSim2: false, sim2Number: '', sim2AssetId: '', wa2: emptyWa(),
  bitrixAccountId: '', chargerCableAssetId: '', chargerAdapterAssetId: '', notes: '',
})

const reqInt = (t: TFn, label: string) => z.string().trim().min(1, t('assignments:error.required', { label })).refine((v) => /^\d+$/.test(v), t('assignments:error.wholeNumber', { label }))
const optInt = (t: TFn) => z.string().trim().refine((v) => v === '' || /^\d+$/.test(v), t('assignments:error.wholeNumberShort'))
const optEmail = (t: TFn) => z.string().trim().refine((v) => v === '' || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v), t('assignments:error.email'))
const dateOrEmpty = (t: TFn) => z.string().trim().refine((v) => v === '' || !Number.isNaN(new Date(`${v}T00:00:00`).getTime()), t('assignments:error.date'))

const waSchema = (t: TFn, required: boolean) => ({
  business: z.boolean(),
  phoneNumber: required ? z.string().trim().min(1, t('assignments:error.phoneNumberRequired')) : z.string(),
  backupAccount: z.string(),
  backupEmail: required ? optEmail(t).refine((v) => v !== '', t('assignments:error.backupEmailRequired')) : optEmail(t),
  backupDate: required ? dateOrEmpty(t).refine((v) => v !== '', t('assignments:error.backupDateRequired')) : dateOrEmpty(t),
  backupUsedGB: required ? reqInt(t, t('assignments:field.backupUsedGb')) : optInt(t),
  backupTotalGB: required ? reqInt(t, t('assignments:field.backupTotalGb')) : optInt(t),
  chatNormalCount: required ? reqInt(t, t('assignments:field.chatCountNormal')) : optInt(t),
  chatArchivedCount: required ? reqInt(t, t('assignments:field.chatCountArchived')) : optInt(t),
  appVariant: z.enum(WA_VARIANTS),
})

/** Per-step validation. Messages follow the active language through `t`. */
export const stepSchemas = (t: TFn): z.ZodTypeAny[] => [
  // 1. Employee + work identity (manual name + department; name/room validated in `next` for call-centers)
  z.object({
    employeeId: z.string().min(1, t('assignments:error.employee')),
    workIdentity: z.object({
      name: z.string().trim(),
      departmentTeamId: z.string().min(1, t('assignments:error.department')),
      roomId: z.string(),
    }),
  }),
  // 2. Phone
  z.object({ phoneAssetId: z.string().min(1, t('assignments:error.phone')), phoneCondition: z.string().min(1, t('assignments:error.phoneCondition')) }),
  // 3. SIM1 + WhatsApp main — everything optional (a phone can go out with no SIM, SIM only, or SIM + WhatsApp).
  //    Cross-field rules live in validateSimStep().
  z.object({
    hasSim: z.boolean(),
    sim1Number: z.string(),
    sim1AssetId: z.string(),
    wa1: z.object(waSchema(t, false)),
  }),
  // 4. SIM2 + WhatsApp secondary (optional)
  z.object({
    includeSim2: z.boolean(),
    sim2Number: z.string(),
    wa2: z.object(waSchema(t, false)),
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
  [w.backupAccount, w.backupEmail, w.backupDate, w.backupUsedGB, w.backupTotalGB, w.chatNormalCount, w.chatArchivedCount].some((v) => v.trim() !== '')

/** Step-3 rules: everything optional, but any WhatsApp detail needs a SIM and a matching number. */
export function validateSimStep(draft: WizardDraft, t: TFn): Record<string, string> {
  if (!draft.hasSim) return {}
  const out = validateStep(stepSchemas(t)[2], draft)
  if (waHasDetails(draft.wa1)) {
    const sim = draft.sim1Number.trim()
    const wn = draft.wa1.phoneNumber.trim()
    if (!sim) out.sim1Number = t('assignments:error.simRequired')
    else if (wn && wn !== sim) out['wa1.phoneNumber'] = t('assignments:error.waEqualsSim')
  }
  return out
}

const toNum = (v: string): number | null => (v === '' ? null : Number(v))
const toStr = (v: string): string | null => (v === '' ? null : v)

/** The Account id a slot links to — `null` for "no backup account" and for a typed address. */
export const backupAccountIdOf = (w: WaState): string | null =>
  w.backupAccount && w.backupAccount !== MANUAL_BACKUP ? w.backupAccount : null

/** The address a slot's TEXT column carries: only a typed address; a linked account is mirrored server-side. */
const backupEmailOf = (w: WaState): string | null => (w.backupAccount === MANUAL_BACKUP ? toStr(w.backupEmail) : null)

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
    wa1BackupEmail: hasWa ? backupEmailOf(w1) : null,
    wa1BackupAccountId: hasWa ? backupAccountIdOf(w1) : null,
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
    wa2BackupEmail: useSim2 ? backupEmailOf(w2) : null,
    wa2BackupAccountId: useSim2 ? backupAccountIdOf(w2) : null,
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

/**
 * Phase 27 / FE-27 — the backup-Gmail picker's options: one per Account row the server offered for
 * `availableForBackup=1` (GMAIL + active + flagged as a backup + free), labelled by its address.
 * The row id is the option value, so a save LINKS the account instead of writing a loose string.
 * The `currentAssignmentId` filter is a belt on top of the server filter (a stale cache can't re-offer one).
 */
export const backupAccountOptions = (accounts?: Account[] | null): { value: string; label: string }[] =>
  (accounts ?? [])
    .filter((a) => !a.currentAssignmentId && a.isActive !== false)
    .map((a) => ({ value: a.id, label: a.email || a.identifier }))

const ACCEPT = 'image/jpeg,image/png,image/webp'
const MAX_MB = 5

export function WaFields({ wa, onChange, required, title, backupAccounts = [], onBackupSearch, error }: {
  wa: WaState; onChange: (w: WaState) => void; required: boolean; title: string
  /** `availableForBackup=1` accounts — value = Account id, label = its address. */
  backupAccounts?: { value: string; label: string }[]
  /** Typed text goes to GET /accounts so an address past the first page is still findable. */
  onBackupSearch?: (q: string) => void
  /** The server's own message for this field (e.g. a 409 naming the assignment that took the account). */
  error?: string
}) {
  const { t } = useTranslation(['assignments', 'common'])
  const set = (patch: Partial<WaState>) => onChange({ ...wa, ...patch })
  const manual = wa.backupAccount === MANUAL_BACKUP
  return (
    <fieldset className="space-y-4 rounded-lg border border-slate-200 p-4">
      <legend className="px-1 text-sm font-semibold text-slate-900">{title}</legend>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label={t('field.backupGmail')} hint={t('phone.backupGmailHint')} required={required} error={error}>
          {/*
            Why a SearchableSelect and not a <select>: the list is only accounts that are GMAIL + active +
            flagged as a WhatsApp backup + free. An address that is missing here is usually missing for one
            of those four reasons, and a native select can't say which — it just doesn't list it. The empty
            state now names the reason instead of leaving the owner hunting.
          */}
          <SearchableSelect
            options={[
              { value: '', label: t('phone.backupAccountNone') },
              ...backupAccounts,
              { value: MANUAL_BACKUP, label: t('phone.backupAccountManual') },
            ]}
            value={wa.backupAccount}
            onChange={(v) => {
              // A tracked account keeps its own address in the draft so the field can always NAME what is
              // selected, even if the option list is momentarily refetching. The payload ignores it for a
              // linked account (the server mirrors the account's real email), it is display state only.
              const label = v === MANUAL_BACKUP ? wa.backupEmail : (backupAccounts.find((a) => a.value === v)?.label ?? '')
              set({ backupAccount: v, backupEmail: label })
            }}
            placeholder={t('phone.backupAccountSearch')}
            selectPlaceholder={t('phone.backupAccountNone')}
            notFound={t('phone.backupAccountNotFound')}
            onSearch={onBackupSearch}
          />
          {!manual && wa.backupAccount && wa.backupEmail && (
            <p className="mt-1 text-xs text-slate-500">
              {t('phone.backupAccountSelected')}: <span className="font-mono font-semibold text-slate-800" dir="ltr">{wa.backupEmail}</span>
            </p>
          )}
          {manual && (
            <Input
              className="mt-2"
              type="email"
              dir="ltr"
              value={wa.backupEmail}
              onChange={(e) => set({ backupEmail: e.target.value })}
              placeholder={t('phone.backupEmailPlaceholder')}
              aria-label={t('phone.backupAccountManualAria')}
            />
          )}
          <p className="mt-1 text-xs text-slate-500">
            <Trans
              i18nKey="phone.backupEmailHint"
              ns="assignments"
              components={{ link: <Link to="/accounts" className="text-brand-700 underline" /> }}
            />
          </p>
        </Field>
        <Field label={t('field.backupDateShort')} required={required}>
          <Input type="date" value={wa.backupDate} onChange={(e) => set({ backupDate: e.target.value })} />
        </Field>
        <Field label={t('field.backupUsedGb')} required={required}>
          <Input type="number" min={0} step="0.1" value={wa.backupUsedGB} onChange={(e) => set({ backupUsedGB: e.target.value })} placeholder="12" />
        </Field>
        <Field label={t('field.backupTotalGb')} required={required}>
          <Input type="number" min={0} step="0.1" value={wa.backupTotalGB} onChange={(e) => set({ backupTotalGB: e.target.value })} placeholder="15" />
        </Field>
        <Field label={t('field.chatCountNormal')} required={required}>
          <Input type="number" min={0} value={wa.chatNormalCount} onChange={(e) => set({ chatNormalCount: e.target.value })} placeholder="4500" />
        </Field>
        <Field label={t('field.chatCountArchived')} required={required}>
          <Input type="number" min={0} value={wa.chatArchivedCount} onChange={(e) => set({ chatArchivedCount: e.target.value })} placeholder="210" />
        </Field>
        <Field label={t('field.appVariantShort')} required={required} className="sm:col-span-2">
          <Select value={wa.appVariant} onChange={(e) => {
            const v = e.target.value as WaVariant
            // Business flag is derived from the app variant (Business/Normal).
            set({ appVariant: v, business: v === 'BUSINESS' })
          }}>
            <option value="">—</option>
            {WA_VARIANTS.map((v) => <option key={v} value={v}>{waVariantLabel(t, v)}</option>)}
          </Select>
        </Field>
      </div>
    </fieldset>
  )
}

/** "SIM 1 backup: 12 GB of 15 GB" in the active language. */
export const backupSummary = (t: TFn, used: string, total: string, isWa2 = false) => {
  const which = isWa2 ? t('assignments:phone.backupSim2') : t('assignments:phone.backupSim1')
  if (!used && !total) return t('assignments:phone.backupNotRecorded', { which })
  return t('assignments:phone.backupSize', { which, used: used || '—', total: total || '—' })
}

/* ------------------------------------------------------------------ */
/* The wizard                                                          */
/* ------------------------------------------------------------------ */

function PhonePicker({ draft, setDraft, errors }: {
  draft: WizardDraft; setDraft: (d: WizardDraft) => void; errors: Record<string, string>
}) {
  const { t } = useTranslation(['assignments', 'common'])
  const categories = useCategories()
  const phoneCat = categories.data?.find((c) => !c.parentId && /^phones$/i.test(c.name))
  /* Phase 18: the picker's search lives in the URL, so stepping away (e.g. to create an asset) and
     coming back lands on the same list instead of resetting it. */
  const f = useListUrlState(['q'])
  const search = f.get('q')
  const [q, setQ] = useState(search)
  const dq = useDebouncedValue(q, 350)
  useEffect(() => setQ(search), [search])
  useEffect(() => {
    if (dq !== search) f.set({ q: dq })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dq])
  const list = useAssets(
    { q: search || undefined, categoryId: phoneCat?.id, status: 'AVAILABLE', pageSize: 100 },
    !!phoneCat,
  )

  const phones = list.data?.items ?? []
  const selected = phones.find((p) => p.id === draft.phoneAssetId)

  return (
    <div className="space-y-4">
      <div className="relative">
        <Search className="pointer-events-none absolute start-3 top-2.5 h-4 w-4 text-slate-400" />
        <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('phone.searchPlaceholder')} className="ps-9" aria-label={t('phone.searchAria')} />
      </div>
      {list.isLoading ? <Spinner label={t('common:loading')} /> : list.isError ? <ErrorState error={list.error} /> : phones.length === 0 ? (
        <EmptyState title={t('phone.noPhones')} hint={t('phone.noPhonesHint')} action={<Link to="/assets/new"><Button size="sm" variant="secondary">{t('wizard.newAsset')}</Button></Link>} />
      ) : (
        <div className="grid gap-2 sm:grid-cols-2">
          {phones.map((p) => (
            <label key={p.id} className={`flex cursor-pointer items-center gap-3 rounded-lg border p-3 text-sm transition ${draft.phoneAssetId === p.id ? 'border-brand-600 bg-brand-50' : 'border-slate-200 hover:bg-slate-50'}`}>
              <input type="radio" name="phone" className="accent-brand-600" checked={draft.phoneAssetId === p.id}
                onChange={() => setDraft({ ...draft, phoneAssetId: p.id, phoneCode: p.code, phoneCondition: p.condition, imei: p.imei ?? '' })} />
              <span className="flex-1">
                <span className="block font-medium text-slate-900">{p.name}</span>
                <span className="block font-mono text-xs text-slate-500"><span dir="ltr">{p.code}</span> · <span dir="ltr">{p.imei ?? t('phone.noImei')}</span></span>
              </span>
              {p.phone && <Badge>{[p.phone.make, p.phone.model].filter(Boolean).join(' ')}</Badge>}
            </label>
          ))}
        </div>
      )}
      {errors.phoneAssetId && <p className="text-xs text-red-600 dark:text-red-400">{errors.phoneAssetId}</p>}
      {selected && (
        <div className="space-y-3 rounded-lg bg-slate-50 p-3 text-sm">
          <div>
            <p className="font-semibold text-slate-900">{t('phone.selected', { code: selected.code, name: selected.name })}</p>
            <p className="mt-0.5 font-mono text-xs text-slate-500" dir="ltr">
              {t('phone.imeiLine', { imei: selected.imei ?? '—', storage: selected.phone?.storage ?? '—', condition: conditionLabel(t, selected.condition) })}
            </p>
          </div>
          <Field label={t('field.phoneCondition')} required className="sm:max-w-xs">
            <Select value={draft.phoneCondition} onChange={(e) => setDraft({ ...draft, phoneCondition: e.target.value })}>
              {handoverConditions(draft.phoneCondition).map((c) => <option key={c} value={c}>{conditionLabel(t, c)}</option>)}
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
  const { t } = useTranslation(['assignments', 'common'])
  const inputRef = useRef<HTMLInputElement>(null)
  const [localErr, setLocalErr] = useState<string | null>(null)

  const add = (type: 'FRONT' | 'BACK', list: FileList | null) => {
    setLocalErr(null)
    const files = Array.from(list ?? [])
    if (!files.length) return
    const bad = files.find((f) => !ACCEPT.split(',').includes(f.type))
    if (bad) return setLocalErr(t('wizard.photoNotImage', { name: bad.name }))
    const big = files.find((f) => f.size > MAX_MB * 1024 * 1024)
    if (big) return setLocalErr(t('wizard.photoTooLarge', { name: big.name, max: MAX_MB }))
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
      <p className="text-sm text-slate-500">{t('phone.photoHelp')}</p>
      {localErr && <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-500/30 dark:bg-red-500/15 dark:text-red-300">{localErr}</div>}
      <input ref={inputRef} type="file" accept={ACCEPT} capture="environment" className="hidden"
        onChange={(e) => add(photos.length ? (photos[0].type === 'FRONT' ? 'BACK' : 'FRONT') : 'FRONT', e.target.files)} />
      <div className="grid cursor-pointer gap-4 sm:grid-cols-2" onClick={() => inputRef.current?.click()}>
        {(['FRONT', 'BACK'] as const).map((type) => {
          const pick = photos.find((p) => p.type === type)
          const label = t('field.photoType', { type: photoTypeLabel(t, type) })
          return (
            <div key={type} className={`flex aspect-square flex-col items-center justify-center gap-2 overflow-hidden rounded-xl border-2 border-dashed text-sm transition ${pick ? 'border-emerald-400 bg-emerald-50/40 dark:border-emerald-500/50 dark:bg-emerald-500/10' : 'border-slate-300 text-slate-400 hover:border-slate-400'}`}>
              {pick ? (
                <img src={pick.url} alt={label} className="h-full w-full object-cover" />
              ) : (
                <><Camera className="h-8 w-8" /><span>{label}</span></>
              )}
            </div>
          )
        })}
      </div>
      {photos.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {photos.map((p) => (
            <div key={p.url} className="flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs">
              <Badge>{photoTypeLabel(t, p.type)}</Badge><span className="text-slate-600">{p.file.name}</span>
              <button type="button" onClick={() => remove(p.url)} aria-label={t('phone.removePhoto', { type: photoTypeLabel(t, p.type) })} className="text-slate-400 hover:text-red-600"><X className="h-4 w-4" /></button>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

/** FRONT/BACK/CONDITION → "Front" / "Arka" / "أمامي" (the photo type labels). */
export default function PhoneAssignPage() {
  const goBack = useSmartBack('/assets')
  const { t } = useTranslation(['assignments', 'common'])
  const location = useLocation()
  const nav = useNavigate()
  // Same scroll position when the operator comes back to the phone picker.
  useScrollRestore(location.pathname)
  /* The wizard draft (every typed field + picks), the active step, the identity lock and the photo
     slots attached so far all live in one persisted state: a refresh restores the operator exactly
     where they were (sessionStorage — dies with the tab, see useDraftPersistence). */
  const draftState = useDraftPersistence<PhoneWizardState>(
    PHONE_DRAFT_KEY,
    initialPhoneWizardState(emptyDraft()),
    { version: PHONE_DRAFT_VERSION, ttlMs: PHONE_DRAFT_TTL_MS, validate: isPhoneWizardState },
  )
  const { draft, step, identityLocked } = draftState.value
  const setDraft = (next: WizardDraft | ((prev: WizardDraft) => WizardDraft)) =>
    draftState.setValue((prev) => ({ ...prev, draft: typeof next === 'function' ? next(prev.draft) : next }))
  const setStep = (next: number | ((prev: number) => number)) =>
    draftState.setValue((prev) => ({ ...prev, step: typeof next === 'function' ? next(prev.step) : next }))
  /** C5 — department & room stay locked to the employee record until the operator clicks "Change". */
  const setIdentityLocked = (next: boolean) =>
    draftState.setValue((prev) => ({ ...prev, identityLocked: next }))
  const [photos, setPhotos] = useState<PhotoPick[]>([])
  /** Photo slots the restored draft says were attached — their files cannot survive a refresh. */
  const [missingPhotos, setMissingPhotos] = useState<PhotoType[]>(() =>
    draftState.wasRestored ? draftState.value.photoTypes : [],
  )
  const [errors, setErrors] = useState<Record<string, string>>({})
  /** Restored references dropped because they no longer exist (shown in a gentle inline note). */
  const [droppedRefs, setDroppedRefs] = useState<InvalidRefKey[]>([])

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
  // Chargers are the biggest category in the clinic's data, so these two pickers need the same treatment as
  // the SIM fields: the typed text goes to the server instead of filtering one page of 100 in the browser.
  const [cableQuery, setCableQuery] = useState('')
  const [adapterQuery, setAdapterQuery] = useState('')
  const cables = useAssets({ q: cableQuery || undefined, categoryId: cableCat?.id, status: 'AVAILABLE', pageSize: 100 }, !!cableCat)
  const adapters = useAssets({ q: adapterQuery || undefined, categoryId: adapterCat?.id, status: 'AVAILABLE', pageSize: 100 }, !!adapterCat)
  const accounts = useAccounts({ kind: 'BITRIX', pageSize: 100 })
  const selectedPhone = useAsset(draft.phoneAssetId || undefined)

  // SIM-card assets (single number source) + Gmail backup accounts (dropdowns).
  const simCat = categories.data?.find((c) => !c.parentId && /sim/i.test(c.name))
  /**
   * The SIM picker used to read ONE page of 100 available SIMs and filter it in the browser, so once the
   * clinic passed 100 SIM cards a card that existed was simply absent from the dropdown — typing its code
   * or its number found nothing, because the server was never asked. The typed text now goes to the API.
   */
  const [simQuery, setSimQuery] = useState('')
  const sims = useAssets({ q: simQuery || undefined, categoryId: simCat?.id, status: 'AVAILABLE', pageSize: 100 }, !!simCat)
  /**
   * Phase 27 / FE-27 — ONE request: GMAIL + active + flagged as a backup + not held by any handover
   * (`availableForBackup=1`, BE-27). A text-only handover still works with an untracked address.
   */
  const [backupQuery, setBackupQuery] = useState('')
  const gmailBackups = useAccounts({ availableForBackup: 1, q: backupQuery || undefined, pageSize: 100 })

  /* C6 — only accounts that are not bound to another ACTIVE assignment may be picked. Used ones are
     hidden (not shown disabled): the picker shows the identifier and nothing else. */
  const bitrixOptions = bitrixAccountOptions(accounts.data?.items)
  const backupAccounts = backupAccountOptions(gmailBackups.data?.items)
  const simNumber = (a: { customFields: Record<string, unknown> } | undefined): string => {
    const v = a?.customFields?.phone_number
    if (typeof v === 'string') return v
    if (typeof v === 'number') return String(v)
    return ''
  }

  /* Existing-asset check for the restored SIM / charger picks: `useAssetsByIds` asks GET /assets/:id
     for each id and answers `null` for a 404, so a pick beyond the picker's first page is never
     wrongly dropped (the lists only hold available items, page 1). */
  const assetCheckIds = useMemo(
    () => Array.from(new Set([draft.sim1AssetId, draft.sim2AssetId, draft.chargerCableAssetId, draft.chargerAdapterAssetId].filter(Boolean))),
    [draft.sim1AssetId, draft.sim2AssetId, draft.chargerCableAssetId, draft.chargerAdapterAssetId],
  )
  const assetChecks = useAssetsByIds(assetCheckIds)

  /* Restore guard: a stored draft can name an employee, room, asset or account that was deleted or
     taken since it was saved. Each reference is checked once, as soon as the data that can answer
     for it has loaded; invalid ones are cleared from the draft and named in a gentle note. Nothing
     is dropped while its source is still loading — a slow list never wipes a valid pick. */
  const restoredOnMount = useRef(draftState.wasRestored).current
  const checkedRefs = useRef<Set<string>>(new Set())
  const wizardRef = useRef(draftState.value)
  wizardRef.current = draftState.value

  useEffect(() => {
    if (!restoredOnMount) return
    const checked = checkedRefs.current
    const d = wizardRef.current.draft
    const invalid: InvalidRefs = {}
    const statusOf = (error: unknown) => (error as { status?: number } | null)?.status

    if (d.employeeId && !checked.has('employee') && employees.isSuccess && employees.data) {
      const { items, total } = employees.data
      if (items.some((e) => e.id === d.employeeId)) checked.add('employee')
      else if (items.length >= total) { checked.add('employee'); invalid.employee = true }
    }
    if (d.workIdentity.departmentTeamId && !checked.has('department') && departments.isSuccess && departments.data) {
      checked.add('department')
      if (!departments.data.some((dep) => dep.id === d.workIdentity.departmentTeamId)) invalid.department = true
    }
    if (d.workIdentity.roomId && !checked.has('room') && rooms.isSuccess && rooms.data) {
      checked.add('room')
      if (!rooms.data.some((r) => r.id === d.workIdentity.roomId)) invalid.room = true
    }
    if (d.phoneAssetId && !checked.has('phone')) {
      if (selectedPhone.isSuccess) {
        checked.add('phone')
        const status = selectedPhone.data?.asset?.status
        if (status && status !== 'AVAILABLE') invalid.phone = true
      } else if (selectedPhone.isError) {
        const st = statusOf(selectedPhone.error)
        if (st !== undefined && st >= 400 && st < 500) { checked.add('phone'); invalid.phone = true }
      }
    }
    const checkAsset = (key: 'sim1' | 'sim2' | 'cable' | 'adapter', id: string) => {
      if (!id || checked.has(key)) return
      const q = assetChecks[assetCheckIds.indexOf(id)]
      if (!q) return
      if (q.isSuccess) {
        checked.add(key)
        if (q.data === null) invalid[key] = true
        else if (q.data && q.data.status !== 'AVAILABLE') invalid[key] = true
      } else if (q.isError) {
        const st = statusOf(q.error)
        if (st !== undefined && st >= 400 && st < 500) { checked.add(key); invalid[key] = true }
      }
    }
    checkAsset('sim1', d.sim1AssetId)
    checkAsset('sim2', d.sim2AssetId)
    checkAsset('cable', d.chargerCableAssetId)
    checkAsset('adapter', d.chargerAdapterAssetId)

    if (d.bitrixAccountId && !checked.has('bitrix') && accounts.isSuccess && accounts.data) {
      const { items, total } = accounts.data
      const hit = items.find((a) => a.id === d.bitrixAccountId)
      if (hit) {
        checked.add('bitrix')
        if (hit.currentAssignmentId || hit.isActive === false) invalid.bitrix = true
      } else if (items.length >= total) {
        checked.add('bitrix')
        invalid.bitrix = true
      }
    }
    const checkBackup = (key: 'backup1' | 'backup2', wa: WaState) => {
      const id = wa.backupAccount
      if (!id || id === MANUAL_BACKUP || checked.has(key)) return
      if (!gmailBackups.isSuccess || !gmailBackups.data) return
      const { items, total } = gmailBackups.data
      const hit = items.find((a) => a.id === id)
      if (hit) {
        checked.add(key)
        if (hit.currentAssignmentId || hit.isActive === false) invalid[key] = true
      } else if (items.length >= total) {
        checked.add(key)
        invalid[key] = true
      }
    }
    checkBackup('backup1', d.wa1)
    checkBackup('backup2', d.wa2)

    if (Object.values(invalid).some(Boolean)) {
      const pruned = prunePhoneDraft(wizardRef.current.draft, invalid)
      if (pruned.removed.length) {
        draftState.setValue((prev) => ({ ...prev, draft: prunePhoneDraft(prev.draft, invalid).draft }))
        setDroppedRefs((prev) => Array.from(new Set([...prev, ...pruned.removed])))
      }
    }
  })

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
    const e = step === 2 ? validateSimStep(draft, t) : validateStep(stepSchemas(t)[step], draft)
    // C5 — the seat block follows the EFFECTIVE department (employee record or unlocked override).
    if (step === 0) {
      if (!draft.workIdentity.departmentTeamId && employee) e['workIdentity.departmentTeamId'] = t('wizard.errNoDepartment')
      if (isCallCenter) {
        if (!draft.workIdentity.name.trim()) e['workIdentity.name'] = t('wizard.errSeatName')
        if (!draft.workIdentity.roomId) {
          e['workIdentity.roomId'] = identityLocked ? t('wizard.errNoRoom') : t('wizard.errRoomSeat')
        }
      }
    }
    setErrors(e)
    if (Object.keys(e).length) return
    setStep((s) => Math.min(s + 1, 6))
  }
  const back = () => setStep((s) => Math.max(s - 1, 0))

  const create = useCreatePhoneAssignment()

  /**
   * Phase 27 / FE-27 — a save can fail because a picked backup account was taken by another handover between
   * the dropdown load and the save (BE-27's 409 names the account AND the assignment). Put the server's own
   * sentence on the field that caused it and go back to that step, so the message is not swallowed.
   */
  const showSaveFieldErrors = (err: unknown) => {
    if (!(err instanceof ApiError)) return
    const slots: Record<string, { step: number; key: string }> = {
      wa1BackupAccountId: { step: 2, key: 'wa1.backupAccount' },
      wa2BackupAccountId: { step: 3, key: 'wa2.backupAccount' },
      wa1BackupEmail: { step: 2, key: 'wa1.backupEmail' },
      wa2BackupEmail: { step: 3, key: 'wa2.backupEmail' },
    }
    const hits = err.fieldInfos.filter((f) => slots[f.path])
    if (!hits.length) return
    const next: Record<string, string> = {}
    for (const hit of hits) next[slots[hit.path].key] = fieldErrorText(hit, t)
    setErrors(next)
    setStep(Math.min(...hits.map((hit) => slots[hit.path].step)))
  }

  const submit = async () => {
    create.mutate(buildPhonePayload(draft, isCallCenter), {
      onSuccess: async (assignment) => {
        // The handover exists now — a refresh must start a clean wizard, never re-open this draft.
        draftState.clearDraft()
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
      onError: showSaveFieldErrors,
    })
  }

  /**
   * Photos are files, not serialisable state — mirror the attached slot types into the draft so a
   * refresh can warn that they must be re-added, and clear the warning for slots re-attached now.
   */
  const updatePhotos = (next: PhotoPick[]) => {
    setPhotos(next)
    const types = next.map((p) => p.type)
    setMissingPhotos((prev) => prev.filter((type) => !types.includes(type)))
    draftState.setValue((prev) => ({ ...prev, photoTypes: Array.from(new Set(types)) }))
  }

  /** Explicit discard / "Start over": back to a clean step 0, storage cleared, notices gone. */
  const resetWizard = () => {
    photos.forEach((p) => URL.revokeObjectURL(p.url))
    setPhotos([])
    setMissingPhotos([])
    setDroppedRefs([])
    setErrors({})
    draftState.discardDraft()
  }

  const STEP_TITLES = [
    t('phone.stepIdentity'), t('phone.stepPhone'), t('phone.stepSim1'), t('phone.stepSim2'),
    t('phone.stepAccounts'), t('phone.stepPhotos'), t('phone.stepReview'),
  ]

  return (
    <>
      <button
        type="button"
        onClick={goBack}
        className="mb-3 inline-flex items-center gap-1 text-sm text-slate-500 hover:text-slate-800"
      >
        <ArrowLeft className="h-4 w-4 rtl:rotate-180" /> {t('phone.backToAssets')}
      </button>
      <PageHeader title={t('phone.title')} subtitle={t('phone.subtitle')} />
      {draftState.wasRestored && (
        <DraftRestoredNotice onDiscard={resetWizard} onDismiss={draftState.dismissRestored} />
      )}
      {missingPhotos.length > 0 && (
        <div role="status" className="mb-4 rounded-lg border border-sky-200 bg-sky-50 px-3 py-2 text-sm text-sky-900 dark:border-sky-400/30 dark:bg-sky-500/10 dark:text-sky-200">
          {t('draft.photoReadd', { types: missingPhotos.map((type) => photoTypeLabel(t, type)).join(', ') })}
        </div>
      )}
      {droppedRefs.length > 0 && (
        <div role="status" className="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-400/30 dark:bg-amber-500/10 dark:text-amber-200">
          {t('draft.pruned', { items: droppedRefs.map((key) => t(`draft.prunedRefs.${key}`)).join(', ') })}
        </div>
      )}
      <div className="grid gap-4 sm:grid-cols-0">
        {/* Step indicator */}
        <ol className="mb-1 flex flex-wrap items-center gap-1 text-xs">
          {STEP_TITLES.map((label, i) => (
            <li key={label} className="flex items-center gap-1">
              <button type="button" onClick={() => i < step && setStep(i)} className={`flex items-center gap-1 rounded-full px-2 py-1 font-medium transition ${i === step ? 'bg-brand-600 text-white' : i < step ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300' : 'bg-slate-100 text-slate-500'}`}>
                {i < step ? <Check className="h-3 w-3" /> : <span className="h-3 w-3 rounded-full bg-current opacity-40" />}
                <span className="hidden sm:inline">{i + 1}. {label}</span>
                <span className="sm:hidden">{i + 1}</span>
              </button>
              {i < STEP_TITLES.length - 1 && <span className="h-px w-3 bg-slate-300 dark:bg-slate-600" />}
            </li>
          ))}
        </ol>
      </div>

      <div className="card p-5 sm:p-6">
        {step === 0 && (
          <div className="space-y-4">
            <Field label={t('common:employee')} required error={errors.employeeId} className="sm:max-w-sm">
              <SearchableSelect
                options={(employees.data?.items ?? []).map((emp) => ({ value: emp.id, label: emp.fullName }))}
                value={draft.employeeId}
                onChange={pickEmployee}
                placeholder={t('phone.employeeSearch')}
                selectPlaceholder={t('phone.employeePlaceholder')}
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
              <p className="text-xs text-amber-700 dark:text-amber-300">{t('identity.noRoomsLoaded')}</p>
            )}
          </div>
        )}

        {step === 1 && <PhonePicker draft={draft} setDraft={setDraft} errors={errors} />}

        {step === 2 && (
          <div className="space-y-4">
            <label className="flex items-center gap-2 text-sm font-medium text-slate-800">
              <input type="checkbox" className="accent-brand-600" checked={draft.hasSim}
                onChange={(e) => setDraft({ ...draft, hasSim: e.target.checked })} />
              {t('phone.hasSim')}
            </label>
            {!draft.hasSim && (
              <p className="rounded-lg bg-slate-50 p-3 text-sm text-slate-600">{t('phone.noSimNotice')}</p>
            )}
            {draft.hasSim && (<>
            <Field label={t('phone.simCard')} error={errors.sim1Number}
              hint={t('phone.simHint')}>
              <SearchableSelect
                options={(sims.data?.items ?? []).map((s) => ({ value: s.id, label: `${s.code} · ${s.name} · ${simNumber(s) || t('phone.noNumber')}` }))}
                value={draft.sim1AssetId}
                onChange={(id) => {
                  const asset = sims.data?.items.find((s) => s.id === id)
                  const num = simNumber(asset)
                  setDraft({ ...draft, sim1AssetId: id, sim1Number: num, wa1: { ...draft.wa1, phoneNumber: num } })
                }}
                placeholder={t('phone.simSearch')}
                selectPlaceholder={t('phone.simPlaceholder')}
                onSearch={setSimQuery}
              />
              {draft.sim1Number && (
                <p className="mt-1 text-xs text-slate-500">{t('phone.simNumber')} <span className="font-mono font-semibold text-slate-800" dir="ltr">{draft.sim1Number}</span></p>
              )}
            </Field>
            <p className="text-xs text-slate-500">{t('phone.waOptional')}</p>
            {errors['wa1.phoneNumber'] && <p className="text-xs text-red-600 dark:text-red-400">{errors['wa1.phoneNumber']}</p>}
            <WaFields title={t('phone.waTitleMain')} wa={draft.wa1} onChange={(wa1) => setDraft({ ...draft, wa1 })} required={false} backupAccounts={backupAccounts} onBackupSearch={setBackupQuery} error={errors['wa1.backupAccount'] ?? errors['wa1.backupEmail']} />
            </>)}
          </div>
        )}

        {step === 3 && !draft.hasSim && (
          <p className="rounded-lg bg-slate-50 p-3 text-sm text-slate-600">{t('phone.noSimStep')}</p>
        )}
        {step === 3 && draft.hasSim && (
          <div className="space-y-4">
            <label className="flex items-center gap-2 text-sm font-medium text-slate-800">
              <input type="checkbox" className="accent-brand-600" checked={draft.includeSim2}
                onChange={(e) => setDraft({ ...draft, includeSim2: e.target.checked })} />
              {t('phone.addSim2')}
            </label>
            {draft.includeSim2 && (
              <div className="space-y-4">
                <Field label={t('phone.simCardSecondary')} hint={t('phone.simHintSecondary')}>
                  <SearchableSelect
                    options={(sims.data?.items ?? []).map((s) => ({ value: s.id, label: `${s.code} · ${s.name} · ${simNumber(s) || t('phone.noNumber')}` }))}
                    value={draft.sim2AssetId}
                    onChange={(id) => {
                      const asset = sims.data?.items.find((s) => s.id === id)
                      const num = simNumber(asset)
                      setDraft({ ...draft, sim2AssetId: id, sim2Number: num, wa2: { ...draft.wa2, phoneNumber: num } })
                    }}
                    placeholder={t('phone.simSearch')}
                    selectPlaceholder={t('phone.simPlaceholder')}
                    onSearch={setSimQuery}
                  />
                  {draft.sim2Number && (
                    <p className="mt-1 text-xs text-slate-500">{t('phone.sim2Number')} <span className="font-mono font-semibold text-slate-800" dir="ltr">{draft.sim2Number}</span></p>
                  )}
                </Field>
                <WaFields title={t('phone.waTitleSecondary')} wa={draft.wa2} onChange={(wa2) => setDraft({ ...draft, wa2 })} required={false} backupAccounts={backupAccounts} onBackupSearch={setBackupQuery} error={errors['wa2.backupAccount'] ?? errors['wa2.backupEmail']} />
              </div>
            )}
          </div>
        )}

        {step === 4 && (
          <div className="space-y-4">
            <Field label={t('field.bitrixAccount')} error={errors.bitrixAccountId}>
              <SearchableSelect
                options={bitrixOptions}
                value={draft.bitrixAccountId}
                onChange={(bitrixAccountId) => setDraft({ ...draft, bitrixAccountId })}
                placeholder={t('phone.accountSearch')}
                selectPlaceholder={t('phone.accountPlaceholder')}
              />
              <p className="mt-1 text-xs text-slate-500">
                <Trans
                  i18nKey="phone.accountsHint"
                  ns="assignments"
                  components={{ link: <Link to="/accounts" className="text-brand-700 underline" /> }}
                />
              </p>
            </Field>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label={t('field.chargerCable')} error={errors.chargerCableAssetId}>
                <SearchableSelect
                  options={(cables.data?.items ?? []).map((a) => ({ value: a.id, label: `${a.code} · ${a.name} · ${conditionLabel(t, a.condition)}` }))}
                  value={draft.chargerCableAssetId}
                  onChange={(chargerCableAssetId) => setDraft({ ...draft, chargerCableAssetId })}
                  placeholder={t('phone.cableSearch')}
                  selectPlaceholder={t('phone.accountPlaceholder')}
                  onSearch={setCableQuery}
                />
              </Field>
              <Field label={t('field.chargerAdapter')} error={errors.chargerAdapterAssetId}>
                <SearchableSelect
                  options={(adapters.data?.items ?? []).map((a) => ({ value: a.id, label: `${a.code} · ${a.name} · ${conditionLabel(t, a.condition)}` }))}
                  value={draft.chargerAdapterAssetId}
                  onChange={(chargerAdapterAssetId) => setDraft({ ...draft, chargerAdapterAssetId })}
                  placeholder={t('phone.adapterSearch')}
                  selectPlaceholder={t('phone.accountPlaceholder')}
                  onSearch={setAdapterQuery}
                />
              </Field>
            </div>
            <Field label={t('common:notes')}>
              <Input value={draft.notes} onChange={(e) => setDraft({ ...draft, notes: e.target.value })} placeholder={t('phone.notesPlaceholder')} />
            </Field>
          </div>
        )}

        {step === 5 && <PhotoStep photos={photos} setPhotos={updatePhotos} />}

        {step === 6 && (
          <div className="space-y-3">
            <h2 className="text-base font-semibold text-slate-900">{t('phone.reviewTitle')}</h2>
            <ReviewSnapshot
              draft={draft}
              photos={photos}
              names={{
                employee: employees.data?.items.find((e) => e.id === draft.employeeId)?.fullName,
                department: departments.data?.find((d) => d.id === draft.workIdentity.departmentTeamId)?.name,
                room: rooms.data?.find((r) => r.id === draft.workIdentity.roomId)?.code,
                phone: selectedPhone.data?.asset?.name,
                bitrix: accounts.data?.items.find((a) => a.id === draft.bitrixAccountId)?.identifier,
                // Phase 27 — the picked backup account shows as its address on the review line.
                backup1: backupAccounts.find((a) => a.value === draft.wa1.backupAccount)?.label,
                backup2: backupAccounts.find((a) => a.value === draft.wa2.backupAccount)?.label,
                cable: cables.data?.items.find((a) => a.id === draft.chargerCableAssetId)?.code,
                adapter: adapters.data?.items.find((a) => a.id === draft.chargerAdapterAssetId)?.code,
              }}
            />
            {create.isError && (
              <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700 dark:border-red-500/30 dark:bg-red-500/15 dark:text-red-300">
                {errorText(create.error, t)}
              </div>
            )}
          </div>
        )}

        <div className="mt-6 flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 pt-4">
          <div>
            <Button variant="secondary" onClick={back} disabled={step === 0}><ChevronLeft className="h-4 w-4 rtl:rotate-180" /> {t('common:back')}</Button>
          </div>
          <div className="flex items-center gap-2">
            {step > 0 && <Button variant="ghost" size="sm" onClick={resetWizard}>{t('wizard.startOver')}</Button>}
            {step < 6 ? (
              <Button onClick={next}>{t('common:next')} <ChevronRight className="h-4 w-4 rtl:rotate-180" /></Button>
            ) : (
              <Button onClick={submit} loading={create.isPending} disabled={create.isPending}>
                {create.isPending ? <><Loader2 className="h-4 w-4 animate-spin" /> {t('phone.assigning')}</> : <>{t('phone.assign')}</>}
              </Button>
            )}
          </div>
        </div>
        {Object.keys(errors).length > 0 && (
          <div role="alert" className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-500/30 dark:bg-red-500/15 dark:text-red-300">
            <p className="font-semibold">{t('wizard.fixFields')}</p>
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
  const { t } = useTranslation(['assignments', 'common'])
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
      {row(t('common:employee'), names?.employee ?? draft.employeeId)}
      {row(t('field.workIdentity'), draft.workIdentity.name || '—')}
      {row(t('common:department'), names?.department ?? draft.workIdentity.departmentTeamId)}
      {row(t('common:room'), names?.room ?? draft.workIdentity.roomId)}
      {row(t('field.phone'), names?.phone ? <span><span className="font-mono text-xs font-semibold" dir="ltr">{draft.phoneCode}</span> · {names.phone} · {draft.imei || t('phone.noImei')}</span> : <span className="font-mono" dir="ltr">{draft.phoneCode || draft.phoneAssetId}</span>)}
      {row(t('field.phoneCondition'), draft.phoneCondition && conditionLabel(t, draft.phoneCondition))}
      {row(t('field.sim', { which: 1 }), draft.hasSim ? (draft.sim1Number || t('phone.noSimSelected')) : t('phone.noSimWhatsapp'))}
      {showWa && (
        <>
          {row(t('phone.whatsappMain'), `${waVariantLabel(t, w1.business ? 'BUSINESS' : 'NORMAL')} · ${w1.phoneNumber || '—'}`)}
          {row(t('phone.contact'), w1.phoneNumber)}
          {row(t('field.backupEmail', { which: 1 }), names?.backup1 ?? w1.backupEmail)}
          {row(t('field.lastBackup', { which: 1 }), `${w1.backupDate ? fmtDate(w1.backupDate) : '—'} · ${backupSummary(t, w1.backupUsedGB, w1.backupTotalGB)}`)}
          {row(t('field.chats', { which: 1 }), t('phone.chatsValue', { normal: w1.chatNormalCount || '0', archived: w1.chatArchivedCount || '0' }))}
          {row(t('field.appVariant', { which: 1 }), w1.appVariant && waVariantLabel(t, w1.appVariant))}
        </>
      )}
      {draft.hasSim && draft.includeSim2 && (
        <>
          {row(t('field.sim', { which: 2 }), draft.sim2Number)}
          {row(t('phone.whatsappSecondary'), `${waVariantLabel(t, w2.business ? 'BUSINESS' : 'NORMAL')} · ${w2.phoneNumber || ''}`)}
          {row(t('field.backupEmail', { which: 2 }), names?.backup2 ?? w2.backupEmail)}
          {row(t('field.lastBackup', { which: 2 }), `${w2.backupDate ? fmtDate(w2.backupDate) : ''} · ${backupSummary(t, w2.backupUsedGB, w2.backupTotalGB, true)}`)}
          {row(t('field.chats', { which: 2 }), t('phone.chatsValue', { normal: w2.chatNormalCount || '0', archived: w2.chatArchivedCount || '0' }))}
          {row(t('field.appVariant', { which: 2 }), w2.appVariant && waVariantLabel(t, w2.appVariant))}
        </>
      )}
      {row(t('field.bitrixAccount'), names?.bitrix ?? draft.bitrixAccountId)}
      {row(t('field.chargerCable'), names?.cable ?? draft.chargerCableAssetId)}
      {row(t('field.chargerAdapter'), names?.adapter ?? draft.chargerAdapterAssetId)}
      {row(t('common:notes'), draft.notes)}
      {row(t('field.photos'), photos.length ? photos.map((p) => photoTypeLabel(t, p.type)).join(', ') : '—')}
    </dl>
  )
}
