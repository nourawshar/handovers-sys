/**
 * Draft persistence engine — the storage half of `useDraftPersistence`.
 *
 * Stores a draft as a versioned envelope `{ v, savedAt, data }` so a future field change can be
 * invalidated safely (bump `version`) and stale drafts can be dropped (`ttlMs`).
 *
 * Session storage is the default (and the choice for the assign wizards): an in-progress handover
 * draft belongs to the tab it was typed in. Closing the tab drops it; another tab does not inherit
 * halfway-filled forms. Callers that really need cross-tab survival pass `storage: 'local'`.
 *
 * Every storage access is wrapped in try/catch: private mode, disabled storage or a full quota
 * returns `null` / `false` and the caller simply keeps working in memory without ever throwing.
 */

/** Default envelope version. Bump when the draft shape changes so older payloads are dropped. */
export const DRAFT_ENVELOPE_VERSION = 1

export type DraftStorageKind = 'session' | 'local'

/** The shape actually written to Web Storage. */
export interface DraftEnvelope<T> {
  /** Envelope version — compared against the caller's `version` on restore. */
  v: number
  /** Epoch ms when the draft was written — compared against `ttlMs` on restore. */
  savedAt: number
  data: T
}

export type DraftReadStatus = 'ok' | 'empty' | 'corrupt' | 'version-mismatch' | 'expired' | 'invalid'

export type DraftReadResult<T> =
  | { status: 'ok'; value: T; savedAt: number }
  | { status: Exclude<DraftReadStatus, 'ok'> }

export interface DraftReadOptions<T> {
  version?: number
  /** Max age in ms — an older draft is deleted and ignored. */
  ttlMs?: number
  /** Optional shape guard (e.g. a Zod `safeParse` wrapper); a rejected payload is deleted. */
  validate?: (value: unknown) => value is T
  /** Injectable clock for deterministic tests. */
  now?: number
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * Resolve the backing Web Storage, or `null` when it is missing or unusable (SSR, private mode,
 * storage disabled by policy). The write probe catches Safari's silent "quota 0" private mode.
 */
export function getDraftStorage(kind: DraftStorageKind = 'session'): Storage | null {
  try {
    if (typeof window === 'undefined') return null
    const store = kind === 'local' ? window.localStorage : window.sessionStorage
    if (!store) return null
    const probe = '__hvs_draft_probe__'
    store.setItem(probe, '1')
    store.removeItem(probe)
    return store
  } catch {
    return null
  }
}

/**
 * Read and validate a draft. Invalid payloads (corrupt JSON, unknown envelope, wrong version,
 * expired, or rejected by `validate`) are deleted so they cannot come back on the next mount.
 */
export function readDraft<T>(
  storage: Storage | null,
  key: string,
  options: DraftReadOptions<T> = {},
): DraftReadResult<T> {
  if (!storage) return { status: 'empty' }

  let raw: string | null
  try {
    raw = storage.getItem(key)
  } catch {
    return { status: 'empty' }
  }
  if (raw === null) return { status: 'empty' }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    removeDraft(storage, key)
    return { status: 'corrupt' }
  }

  if (
    !isRecord(parsed) ||
    typeof parsed.v !== 'number' ||
    typeof parsed.savedAt !== 'number' ||
    !Number.isFinite(parsed.savedAt) ||
    !('data' in parsed)
  ) {
    removeDraft(storage, key)
    return { status: 'corrupt' }
  }

  const version = options.version ?? DRAFT_ENVELOPE_VERSION
  if (parsed.v !== version) {
    removeDraft(storage, key)
    return { status: 'version-mismatch' }
  }

  const now = options.now ?? Date.now()
  if (options.ttlMs !== undefined && now - parsed.savedAt > options.ttlMs) {
    removeDraft(storage, key)
    return { status: 'expired' }
  }

  if (options.validate && !options.validate(parsed.data)) {
    removeDraft(storage, key)
    return { status: 'invalid' }
  }

  return { status: 'ok', value: parsed.data as T, savedAt: parsed.savedAt }
}

/** Write a draft envelope. Returns `false` on serialisation/quota/storage failure, never throws. */
export function writeDraft<T>(
  storage: Storage | null,
  key: string,
  value: T,
  options: { version?: number; now?: number } = {},
): boolean {
  if (!storage) return false
  const envelope: DraftEnvelope<T> = {
    v: options.version ?? DRAFT_ENVELOPE_VERSION,
    savedAt: options.now ?? Date.now(),
    data: value,
  }
  try {
    storage.setItem(key, JSON.stringify(envelope))
    return true
  } catch {
    return false
  }
}

/** Remove a draft. Safe with a missing storage or a throwing `removeItem`. */
export function removeDraft(storage: Storage | null, key: string): void {
  if (!storage) return
  try {
    storage.removeItem(key)
  } catch {
    /* storage unavailable — nothing to clear */
  }
}
