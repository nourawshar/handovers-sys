import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook } from '@testing-library/react'
import { DRAFT_ENVELOPE_VERSION } from '@/lib/draftPersistence'
import { useDraftPersistence } from '@/hooks/useDraftPersistence'

const KEY = 'hvs:test:draft'

const envelope = (data: unknown, extra: Record<string, unknown> = {}) => ({
  v: DRAFT_ENVELOPE_VERSION,
  savedAt: Date.now(),
  data,
  ...extra,
})

const storedEnvelope = (key = KEY) => JSON.parse(sessionStorage.getItem(key) as string)

describe('useDraftPersistence', () => {
  beforeEach(() => {
    sessionStorage.clear()
    localStorage.clear()
    vi.useFakeTimers()
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('debounces writes, then restores the draft on the next mount (round-trip)', () => {
    const first = renderHook(() => useDraftPersistence(KEY, { step: 0, name: '' }))
    expect(first.result.current.wasRestored).toBe(false)
    expect(sessionStorage.getItem(KEY)).toBeNull()

    act(() => {
      first.result.current.setValue({ step: 2, name: 'Ada' })
    })
    expect(first.result.current.value).toEqual({ step: 2, name: 'Ada' })
    // Still inside the debounce window: nothing written yet.
    expect(sessionStorage.getItem(KEY)).toBeNull()

    act(() => {
      vi.advanceTimersByTime(400)
    })
    const env = storedEnvelope()
    expect(env.v).toBe(DRAFT_ENVELOPE_VERSION)
    expect(env.data).toEqual({ step: 2, name: 'Ada' })
    expect(typeof env.savedAt).toBe('number')
    first.unmount()

    const second = renderHook(() => useDraftPersistence(KEY, { step: 0, name: '' }))
    expect(second.result.current.value).toEqual({ step: 2, name: 'Ada' })
    expect(second.result.current.wasRestored).toBe(true)
  })

  it('supports functional setValue updates and only writes the last value in a burst', () => {
    const { result } = renderHook(() => useDraftPersistence(KEY, { count: 0 }))

    act(() => {
      result.current.setValue((prev) => ({ count: prev.count + 1 }))
      result.current.setValue((prev) => ({ count: prev.count + 1 }))
    })
    expect(result.current.value).toEqual({ count: 2 })

    act(() => {
      vi.advanceTimersByTime(200)
      result.current.setValue({ count: 10 })
    })
    act(() => {
      vi.advanceTimersByTime(399)
    })
    expect(sessionStorage.getItem(KEY)).toBeNull() // debounce restarted

    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(storedEnvelope().data).toEqual({ count: 10 })
  })

  it('flushes a pending debounced edit when the page unmounts', () => {
    const { result, unmount } = renderHook(() => useDraftPersistence(KEY, { notes: '' }))
    act(() => {
      result.current.setValue({ notes: 'typed just before refresh' })
    })
    expect(sessionStorage.getItem(KEY)).toBeNull()

    unmount()
    expect(storedEnvelope().data).toEqual({ notes: 'typed just before refresh' })
  })

  it('ignores corrupt JSON and deletes the broken payload', () => {
    sessionStorage.setItem(KEY, '{not valid json')
    const { result } = renderHook(() => useDraftPersistence(KEY, { step: 0 }))
    expect(result.current.value).toEqual({ step: 0 })
    expect(result.current.wasRestored).toBe(false)
    expect(sessionStorage.getItem(KEY)).toBeNull()
  })

  it('ignores structurally corrupt envelopes (missing fields, non-object)', () => {
    sessionStorage.setItem(KEY, JSON.stringify({ v: DRAFT_ENVELOPE_VERSION }))
    const a = renderHook(() => useDraftPersistence(KEY, { step: 0 }))
    expect(a.result.current.value).toEqual({ step: 0 })
    expect(a.result.current.wasRestored).toBe(false)
    expect(sessionStorage.getItem(KEY)).toBeNull()
    a.unmount()

    sessionStorage.setItem(KEY, JSON.stringify(['not', 'an', 'envelope']))
    const b = renderHook(() => useDraftPersistence(KEY, { step: 0 }))
    expect(b.result.current.wasRestored).toBe(false)
    expect(sessionStorage.getItem(KEY)).toBeNull()
  })

  it('drops a draft written with a different envelope version', () => {
    sessionStorage.setItem(KEY, JSON.stringify(envelope({ step: 9 }, { v: DRAFT_ENVELOPE_VERSION + 1 })))
    const { result } = renderHook(() => useDraftPersistence(KEY, { step: 0 }, { version: DRAFT_ENVELOPE_VERSION }))
    expect(result.current.value).toEqual({ step: 0 })
    expect(result.current.wasRestored).toBe(false)
    expect(sessionStorage.getItem(KEY)).toBeNull()
  })

  it('keeps a draft matching an explicit version', () => {
    sessionStorage.setItem(KEY, JSON.stringify(envelope({ step: 4 }, { v: 2 })))
    const { result } = renderHook(() => useDraftPersistence(KEY, { step: 0 }, { version: 2 }))
    expect(result.current.value).toEqual({ step: 4 })
    expect(result.current.wasRestored).toBe(true)
  })

  it('drops a payload rejected by the schema validator', () => {
    sessionStorage.setItem(KEY, JSON.stringify(envelope({ step: 'oops' })))
    const isDraft = (v: unknown): v is { step: number } =>
      typeof v === 'object' && v !== null && typeof (v as { step?: unknown }).step === 'number'

    const { result } = renderHook(() => useDraftPersistence(KEY, { step: 0 }, { validate: isDraft }))
    expect(result.current.value).toEqual({ step: 0 })
    expect(result.current.wasRestored).toBe(false)
    expect(sessionStorage.getItem(KEY)).toBeNull()
  })

  it('drops stale drafts older than ttlMs, but restores fresh ones', () => {
    sessionStorage.setItem(KEY, JSON.stringify(envelope({ step: 1 }, { savedAt: Date.now() - 10_000 })))
    const stale = renderHook(() => useDraftPersistence(KEY, { step: 0 }, { ttlMs: 5_000 }))
    expect(stale.result.current.value).toEqual({ step: 0 })
    expect(stale.result.current.wasRestored).toBe(false)
    expect(sessionStorage.getItem(KEY)).toBeNull()
    stale.unmount()

    sessionStorage.setItem(KEY, JSON.stringify(envelope({ step: 1 }, { savedAt: Date.now() - 1_000 })))
    const fresh = renderHook(() => useDraftPersistence(KEY, { step: 0 }, { ttlMs: 5_000 }))
    expect(fresh.result.current.value).toEqual({ step: 1 })
    expect(fresh.result.current.wasRestored).toBe(true)
  })

  it('never throws when storage is unavailable and keeps working in memory', () => {
    const blockedStorage = {
      get length(): number {
        throw new Error('storage disabled')
      },
      clear() {
        throw new Error('storage disabled')
      },
      getItem() {
        throw new Error('storage disabled')
      },
      key() {
        throw new Error('storage disabled')
      },
      removeItem() {
        throw new Error('storage disabled')
      },
      setItem() {
        throw new Error('storage disabled')
      },
    } as unknown as Storage

    const original = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
    Object.defineProperty(globalThis, 'sessionStorage', { value: blockedStorage, configurable: true, writable: true })
    try {
      const { result } = renderHook(() => useDraftPersistence(KEY, { step: 0 }))
      expect(result.current.value).toEqual({ step: 0 })
      expect(result.current.wasRestored).toBe(false)

      expect(() => {
        act(() => {
          result.current.setValue({ step: 5 })
        })
        act(() => {
          vi.advanceTimersByTime(400)
        })
        act(() => {
          result.current.discardDraft()
        })
      }).not.toThrow()
      expect(result.current.value).toEqual({ step: 0 })
    } finally {
      if (original) Object.defineProperty(globalThis, 'sessionStorage', original)
    }
  })

  it('survives a quota error on write and keeps the value in memory', () => {
    const real = sessionStorage
    const quotaStorage = {
      get length() {
        return real.length
      },
      clear: () => real.clear(),
      getItem: (k: string) => real.getItem(k),
      key: (i: number) => real.key(i),
      removeItem: (k: string) => real.removeItem(k),
      setItem: (k: string, v: string) => {
        if (k === KEY) throw new Error('QuotaExceededError')
        real.setItem(k, v)
      },
    } as Storage

    const original = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
    Object.defineProperty(globalThis, 'sessionStorage', { value: quotaStorage, configurable: true, writable: true })
    try {
      const { result } = renderHook(() => useDraftPersistence(KEY, { step: 0 }))
      expect(() => {
        act(() => {
          result.current.setValue({ step: 8 })
        })
        act(() => {
          vi.advanceTimersByTime(400)
        })
      }).not.toThrow()
      expect(result.current.value).toEqual({ step: 8 })
      expect(real.getItem(KEY)).toBeNull()
    } finally {
      if (original) Object.defineProperty(globalThis, 'sessionStorage', original)
    }
  })

  it('clearDraft removes the stored draft and cancels a pending write without touching value', () => {
    const { result } = renderHook(() => useDraftPersistence(KEY, { step: 0 }))
    act(() => {
      result.current.setValue({ step: 3 })
    })
    act(() => {
      vi.advanceTimersByTime(400)
    })
    expect(sessionStorage.getItem(KEY)).not.toBeNull()

    act(() => {
      result.current.setValue({ step: 4 }) // pending debounce
    })
    act(() => {
      result.current.clearDraft()
    })
    expect(sessionStorage.getItem(KEY)).toBeNull()

    act(() => {
      vi.advanceTimersByTime(400)
    })
    expect(sessionStorage.getItem(KEY)).toBeNull() // cancelled write did not recreate it
    expect(result.current.value).toEqual({ step: 4 })
  })

  it('discardDraft resets to the initial value, removes storage and clears wasRestored', () => {
    sessionStorage.setItem(KEY, JSON.stringify(envelope({ step: 7 })))
    const { result } = renderHook(() => useDraftPersistence(KEY, { step: 0 }))
    expect(result.current.wasRestored).toBe(true)

    act(() => {
      result.current.discardDraft()
    })
    expect(result.current.value).toEqual({ step: 0 })
    expect(result.current.wasRestored).toBe(false)
    expect(sessionStorage.getItem(KEY)).toBeNull()

    act(() => {
      vi.advanceTimersByTime(400)
    })
    expect(sessionStorage.getItem(KEY)).toBeNull()
  })

  it('dismissRestored hides the notice flag without discarding the draft', () => {
    sessionStorage.setItem(KEY, JSON.stringify(envelope({ step: 7 })))
    const { result } = renderHook(() => useDraftPersistence(KEY, { step: 0 }))
    expect(result.current.wasRestored).toBe(true)

    act(() => {
      result.current.dismissRestored()
    })
    expect(result.current.wasRestored).toBe(false)
    expect(result.current.value).toEqual({ step: 7 })
    expect(sessionStorage.getItem(KEY)).not.toBeNull()
  })

  it('can opt into localStorage instead of sessionStorage', () => {
    const { result } = renderHook(() => useDraftPersistence(KEY, { step: 0 }, { storage: 'local' }))
    act(() => {
      result.current.setValue({ step: 6 })
    })
    act(() => {
      vi.advanceTimersByTime(400)
    })
    expect(localStorage.getItem(KEY)).not.toBeNull()
    expect(sessionStorage.getItem(KEY)).toBeNull()
    expect(JSON.parse(localStorage.getItem(KEY) as string).data).toEqual({ step: 6 })
  })
})
