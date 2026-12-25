import type { GenericDraft, GenericPhotoType } from './GenericAssignPage'

/** Non-phone asset types assignable via /assignments/generic (CHANGE 1, BE-5 + computers BE-18/CHANGE 3). */
export const GENERIC_ASSET_TYPES = ['LAPTOP', 'PRINTER', 'SIM', 'GENERAL', 'COMPUTERS', 'MONITORS', 'MOUSE', 'KEYBOARDS', 'HEADPHONES'] as const
export type GenericAssetType = (typeof GENERIC_ASSET_TYPES)[number]

/**
 * Persisted shape of the generic (non-phone) assign wizard (see `useDraftPersistence`).
 *
 * The wizard draft (every typed field + picks) and the active step are stored together, so a
 * refresh puts the operator back exactly where they were. Photos are files and cannot be
 * serialised: only the slot types that were attached are kept, so the page can warn the operator
 * to re-add them instead of silently dropping them.
 */
export interface GenericWizardState {
  draft: GenericDraft
  step: number
  /** C5 — department/room are locked to the employee record until the operator clicks “Change”. */
  identityLocked: boolean
  /** Photo slots (FRONT / BACK / CONDITION) that were attached when the draft was saved — the files are gone. */
  photoTypes: GenericPhotoType[]
}

/** Distinct from the phone wizard key (`hvs:draft:assign-phone`) so the two drafts never collide. */
export const GENERIC_DRAFT_KEY = 'hvs:draft:assign-generic'
/** Bump when `GenericWizardState` / `GenericDraft` changes shape — older drafts are then dropped. */
export const GENERIC_DRAFT_VERSION = 1
/** A draft older than a week is not worth restoring. */
export const GENERIC_DRAFT_TTL_MS = 7 * 24 * 60 * 60 * 1000
/** The review step index (0-based, 4 steps). */
export const GENERIC_WIZARD_LAST_STEP = 3

const PHOTO_TYPES: readonly GenericPhotoType[] = ['FRONT', 'BACK', 'CONDITION']

export const initialGenericWizardState = (empty: GenericDraft): GenericWizardState => ({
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

const DRAFT_STR_FIELDS = [
  'employeeId', 'type', 'assetId', 'conditionAtHandover', 'expectedReturnAt', 'notes',
] as const

const assetBriefOk = (v: unknown, requireCondition: boolean): boolean => {
  if (!isRecord(v)) return false
  if (typeof v.id !== 'string' || v.id.length === 0) return false
  if (!isStr(v.code) || !isStr(v.name) || !isStr(v.categoryId) || !isStr(v.categoryName)) return false
  if (requireCondition) return isStr(v.condition)
  return v.chosenCondition === undefined || isStr(v.chosenCondition)
}

const isGenericDraft = (v: unknown): v is GenericDraft => {
  if (!isRecord(v)) return false
  const wi = v.workIdentity
  if (!isRecord(wi) || !isStr(wi.name) || !isStr(wi.departmentTeamId) || !isStr(wi.roomId)) return false
  if (!DRAFT_STR_FIELDS.every((k) => isStr(v[k]))) return false
  // '' = no type picked yet; otherwise it must be a known generic type.
  if (v.type !== '' && (typeof v.type !== 'string' || !(GENERIC_ASSET_TYPES as readonly string[]).includes(v.type))) return false
  if (v.assetInfo !== null && !assetBriefOk(v.assetInfo, true)) return false
  if (!Array.isArray(v.accessories)) return false
  return v.accessories.every((a) => assetBriefOk(a, false) && isStr((a as Record<string, unknown>).chosenCondition))
}

/**
 * Shape guard handed to `useDraftPersistence` — a payload that fails it (corrupt JSON, an old
 * build's shape, hand-edited storage) is treated as corrupt and dropped instead of crashing the page.
 */
export function isGenericWizardState(v: unknown): v is GenericWizardState {
  if (!isRecord(v)) return false
  if (typeof v.step !== 'number' || !Number.isInteger(v.step) || v.step < 0 || v.step > GENERIC_WIZARD_LAST_STEP) return false
  if (typeof v.identityLocked !== 'boolean') return false
  if (!Array.isArray(v.photoTypes) || !v.photoTypes.every((t) => (PHOTO_TYPES as readonly string[]).includes(t as string))) return false
  return isGenericDraft(v.draft)
}

/* ------------------------------------------------------------------ */
/* Dropping references that no longer exist                            */
/* ------------------------------------------------------------------ */

export type InvalidGenericRefKey = 'employee' | 'department' | 'room' | 'asset' | 'accessories'

export interface InvalidGenericRefs {
  employee?: boolean
  department?: boolean
  room?: boolean
  asset?: boolean
  /** Accessory asset ids that no longer exist (or are no longer available). */
  accessoryIds?: string[]
}

/**
 * Clears every restored reference flagged as invalid and returns the new draft plus the list of
 * what was actually removed (the page turns that into the gentle note). A reference that is
 * already empty is never reported, so calling this twice is a no-op.
 */
export function pruneGenericDraft(
  draft: GenericDraft,
  invalid: InvalidGenericRefs,
): { draft: GenericDraft; removed: InvalidGenericRefKey[] } {
  const removed: InvalidGenericRefKey[] = []
  const next: GenericDraft = {
    ...draft,
    workIdentity: { ...draft.workIdentity },
    accessories: draft.accessories,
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
  if (invalid.asset && next.assetId) {
    next.assetId = ''
    next.assetInfo = null
    removed.push('asset')
  }
  if (invalid.accessoryIds?.length && next.accessories.length) {
    const bad = new Set(invalid.accessoryIds)
    const kept = next.accessories.filter((a) => !bad.has(a.id))
    if (kept.length !== next.accessories.length) {
      next.accessories = kept
      removed.push('accessories')
    }
  }

  return { draft: removed.length ? next : draft, removed }
}
