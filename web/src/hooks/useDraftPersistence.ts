import { useCallback, useEffect, useRef, useState } from 'react'
import {
  DRAFT_ENVELOPE_VERSION,
  getDraftStorage,
  readDraft,
  removeDraft,
  writeDraft,
  type DraftStorageKind,
} from '@/lib/draftPersistence'

/**
 * Persist an in-progress form draft across page refreshes.
 *
 * Usage (assign wizards):
 *   const draft = useDraftPersistence('hvs:draft:assign-phone', emptyDraft(), { version: 1, ttlMs: 7 * 24 * 3600_000 })
 *   const d = draft.value                      // restored draft on mount, else initialValue
 *   draft.setValue({ ...d, notes: text })      // writes are debounced (~400 ms)
 *   draft.wasRestored                          // true when a stored draft was restored — show <DraftRestoredNotice>
 *   draft.discardDraft()                       // back to initialValue, storage cleared, wasRestored false
 *   draft.clearDraft()                         // storage cleared only (e.g. after a successful submit); value untouched
 *
 * Notes for callers:
 *  - The draft lives in sessionStorage by default (the assign-wizard choice): it dies with the tab,
 *    so closing the tab cannot leak a half-typed handover into a new session or another tab.
 *  - `initialValue` is captured once on mount; later prop changes do not reset the draft.
 *  - A draft is written only after `setValue` is called, so simply opening the page creates no draft
 *    and a refresh without edits shows no "restored" notice.
 *  - The mount key must be stable for the lifetime of the page; remount (e.g. React `key`) to switch keys.
 */
export interface UseDraftPersistenceOptions<T> {
  /** Envelope version — bump when the draft shape changes so old drafts are dropped. */
  version?: number
  /** Max age in ms; older drafts are dropped on restore. */
  ttlMs?: number
  /** `'session'` (default) dies with the tab; `'local'` survives tab close. */
  storage?: DraftStorageKind
  /** Debounce before writing to storage (default 400 ms). */
  debounceMs?: number
  /** Optional shape guard — payloads that fail it are treated as corrupt and dropped. */
  validate?: (value: unknown) => value is T
}

export interface UseDraftPersistenceResult<T> {
  value: T
  setValue: (next: T | ((prev: T) => T)) => void
  /** Remove the stored draft without touching `value` (use after a successful submit). */
  clearDraft: () => void
  /** True on mount when a valid stored draft was restored. */
  wasRestored: boolean
  /** Reset `value` to `initialValue`, remove the stored draft and clear `wasRestored`. */
  discardDraft: () => void
  /** Hide the restored notice without discarding the draft. */
  dismissRestored: () => void
}

const DEFAULT_DEBOUNCE_MS = 400

export function useDraftPersistence<T>(
  key: string,
  initialValue: T,
  options: UseDraftPersistenceOptions<T> = {},
): UseDraftPersistenceResult<T> {
  const {
    version = DRAFT_ENVELOPE_VERSION,
    ttlMs,
    storage: kind = 'session',
    debounceMs = DEFAULT_DEBOUNCE_MS,
    validate,
  } = options

  const initialRef = useRef(initialValue)
  // undefined = not resolved yet; null = storage unavailable (private mode / disabled).
  const storageRef = useRef<Storage | null | undefined>(undefined)
  const restoredRef = useRef(false)

  const [value, setValueState] = useState<T>(() => {
    try {
      const storage = getDraftStorage(kind)
      storageRef.current = storage
      const result = readDraft<T>(storage, key, { version, ttlMs, validate })
      if (result.status === 'ok') {
        restoredRef.current = true
        return result.value
      }
    } catch {
      /* never let a storage problem break the page */
    }
    return initialRef.current
  })

  const [wasRestored, setWasRestored] = useState<boolean>(() => restoredRef.current)

  const valueRef = useRef(value)
  valueRef.current = value
  const dirtyRef = useRef(false)
  const pendingRef = useRef(false)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const resolveStorage = useCallback((): Storage | null => {
    if (storageRef.current === undefined) storageRef.current = getDraftStorage(kind)
    return storageRef.current ?? null
  }, [kind])

  // Debounced write. Only runs after setValue() marked the draft dirty, so opening a page (or
  // simply restoring a draft) never rewrites storage.
  useEffect(() => {
    if (!dirtyRef.current) return
    pendingRef.current = true
    const timer = setTimeout(() => {
      pendingRef.current = false
      timerRef.current = null
      writeDraft(resolveStorage(), key, value, { version })
    }, debounceMs)
    timerRef.current = timer
    return () => {
      clearTimeout(timer)
      if (timerRef.current === timer) timerRef.current = null
    }
  }, [value, debounceMs, key, version, resolveStorage])

  // Flush a debounced edit on unmount so a refresh right after typing does not lose it. Declared
  // after the debounce effect: its cleanup runs second, after the timer was cancelled, and
  // pendingRef is still true.
  useEffect(
    () => () => {
      if (!pendingRef.current || !dirtyRef.current) return
      pendingRef.current = false
      writeDraft(resolveStorage(), key, valueRef.current, { version })
    },
    [key, version, resolveStorage],
  )

  const setValue = useCallback((next: T | ((prev: T) => T)) => {
    dirtyRef.current = true
    setValueState((prev) => (typeof next === 'function' ? (next as (p: T) => T)(prev) : next))
  }, [])

  const clearDraft = useCallback(() => {
    dirtyRef.current = false
    pendingRef.current = false
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
    removeDraft(resolveStorage(), key)
  }, [key, resolveStorage])

  const discardDraft = useCallback(() => {
    clearDraft()
    setWasRestored(false)
    setValueState(initialRef.current)
  }, [clearDraft])

  const dismissRestored = useCallback(() => setWasRestored(false), [])

  return { value, setValue, clearDraft, wasRestored, discardDraft, dismissRestored }
}
