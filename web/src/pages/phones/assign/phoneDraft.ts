import { WA_VARIANTS } from '@/api/types'
import type { WaState, WizardDraft } from './PhoneAssignPage'

/**
 * Persisted shape of the phone-assign wizard (see `useDraftPersistence`).
 *
 * The wizard draft (every typed field + picks) and the active step are stored together, so a
 * refresh puts the operator back exactly where they were. Photos are files and cannot be
 * serialised: only the slot types that were attached are kept, so the page can warn the operator
 * to re-add them instead of silently dropping them.
 */
export interface PhoneWizardState {
  draft: WizardDraft
  step: number
  /** C5 — department/room are locked to the employee record until the operator clicks “Change”. */
  identityLocked: boolean
  /** Photo slots (FRONT / BACK) that were attached when the draft was saved — the files are gone. */
  photoTypes: PhotoType[]
}

export type PhotoType = 'FRONT' | 'BACK'

export const PHONE_DRAFT_KEY = 'hvs:draft:assign-phone'
/** Bump when `PhoneWizardState` / `WizardDraft` changes shape — older drafts are then dropped. */
export const PHONE_DRAFT_VERSION = 1
/** A draft older than a week is not worth restoring. */
export const PHONE_DRAFT_TTL_MS = 7 * 24 * 60 * 60 * 1000
/** The review step index (0-based, 7 steps). */
export const PHONE_WIZARD_LAST_STEP = 6

/**
 * Phase 27 / FE-27 — the picker's last option. The owner still keeps Gmails that are not tracked as accounts,
 * so "Type another address…" reveals the old text box and submits the address alone (no link).
 */
export const MANUAL_BACKUP = '__manual__'

export const initialPhoneWizardState = (empty: WizardDraft): PhoneWizardState => ({
  draft: empty,
  step: 0,
  identityLocked: true,
  photoTypes: [],
})

/* ------------------------------------------------------------------ */
/* Restore guard                                                       */
/* ------------------------------------------------------------------ */

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

const isStr = (v: unknown): v is string => typeof v === 'string'

const WA_STR_FIELDS = [
  'phoneNumber', 'backupAccount', 'backupEmail', 'backupDate',
  'backupUsedGB', 'backupTotalGB', 'chatNormalCount', 'chatArchivedCount',
] as const

const isWaState = (v: unknown): v is WaState => {
  if (!isRecord(v)) return false
  if (typeof v.business !== 'boolean') return false
  if (!WA_STR_FIELDS.every((k) => isStr(v[k]))) return false
  const variant = v.appVariant
  return variant === '' || (isStr(variant) && (WA_VARIANTS as readonly string[]).includes(variant))
}

const DRAFT_STR_FIELDS = [
  'employeeId', 'phoneAssetId', 'phoneCode', 'phoneCondition', 'imei',
  'sim1Number', 'sim1AssetId', 'sim2Number', 'sim2AssetId',
  'bitrixAccountId', 'chargerCableAssetId', 'chargerAdapterAssetId', 'notes',
] as const

const isWizardDraft = (v: unknown): v is WizardDraft => {
  if (!isRecord(v)) return false
  const wi = v.workIdentity
  const wiOk = isRecord(wi) && isStr(wi.name) && isStr(wi.departmentTeamId) && isStr(wi.roomId)
  return (
    wiOk &&
    DRAFT_STR_FIELDS.every((k) => isStr(v[k])) &&
    typeof v.hasSim === 'boolean' &&
    typeof v.includeSim2 === 'boolean' &&
    isWaState(v.wa1) &&
    isWaState(v.wa2)
  )
}

/**
 * Shape guard handed to `useDraftPersistence` — a payload that fails it (corrupt JSON, an old
 * build's shape, hand-edited storage) is treated as corrupt and dropped instead of crashing the page.
 */
export function isPhoneWizardState(v: unknown): v is PhoneWizardState {
  if (!isRecord(v)) return false
  if (typeof v.step !== 'number' || !Number.isInteger(v.step) || v.step < 0 || v.step > PHONE_WIZARD_LAST_STEP) return false
  if (typeof v.identityLocked !== 'boolean') return false
  if (!Array.isArray(v.photoTypes) || !v.photoTypes.every((t) => t === 'FRONT' || t === 'BACK')) return false
  return isWizardDraft(v.draft)
}

/* ------------------------------------------------------------------ */
/* Dropping references that no longer exist                            */
/* ------------------------------------------------------------------ */

export type InvalidRefKey =
  | 'employee' | 'department' | 'room' | 'phone'
  | 'sim1' | 'sim2' | 'cable' | 'adapter'
  | 'bitrix' | 'backup1' | 'backup2'

export type InvalidRefs = Partial<Record<InvalidRefKey, boolean>>

/**
 * Clears every restored reference flagged as invalid and returns the new draft plus the list of
 * what was actually removed (the page turns that into the gentle note). A reference that is
 * already empty is never reported, so calling this twice is a no-op.
 */
export function prunePhoneDraft(draft: WizardDraft, invalid: InvalidRefs): { draft: WizardDraft; removed: InvalidRefKey[] } {
  const removed: InvalidRefKey[] = []
  const next: WizardDraft = {
    ...draft,
    workIdentity: { ...draft.workIdentity },
    wa1: { ...draft.wa1 },
    wa2: { ...draft.wa2 },
  }

  if (invalid.employee && next.employeeId) {
    next.employeeId = ''
    removed.push('employee')
  }
  if (invalid.department && next.workIdentity.departmentTeamId) {
    next.workIdentity.departmentTeamId = ''
    removed.push('department')
  }
  if (invalid.room && next.workIdentity.roomId) {
    next.workIdentity.roomId = ''
    removed.push('room')
  }
  if (invalid.phone && next.phoneAssetId) {
    next.phoneAssetId = ''
    next.phoneCode = ''
    next.phoneCondition = ''
    next.imei = ''
    removed.push('phone')
  }
  if (invalid.sim1 && next.sim1AssetId) {
    next.sim1AssetId = ''
    next.sim1Number = ''
    // The number was copied from the SIM asset and the WhatsApp contact mirrors it — clear both.
    next.wa1.phoneNumber = ''
    removed.push('sim1')
  }
  if (invalid.sim2 && next.sim2AssetId) {
    next.sim2AssetId = ''
    next.sim2Number = ''
    next.wa2.phoneNumber = ''
    removed.push('sim2')
  }
  if (invalid.cable && next.chargerCableAssetId) {
    next.chargerCableAssetId = ''
    removed.push('cable')
  }
  if (invalid.adapter && next.chargerAdapterAssetId) {
    next.chargerAdapterAssetId = ''
    removed.push('adapter')
  }
  if (invalid.bitrix && next.bitrixAccountId) {
    next.bitrixAccountId = ''
    removed.push('bitrix')
  }
  if (invalid.backup1 && next.wa1.backupAccount && next.wa1.backupAccount !== MANUAL_BACKUP) {
    next.wa1.backupAccount = ''
    next.wa1.backupEmail = ''
    removed.push('backup1')
  }
  if (invalid.backup2 && next.wa2.backupAccount && next.wa2.backupAccount !== MANUAL_BACKUP) {
    next.wa2.backupAccount = ''
    next.wa2.backupEmail = ''
    removed.push('backup2')
  }

  return { draft: removed.length ? next : draft, removed }
}
