import { useCallback, useEffect, useMemo, useState } from 'react'
import { useSearchParams } from 'react-router-dom'

/**
 * List state that survives navigation.
 *
 * Filters, sort and page live in the URL, so pressing Back from a detail page returns to the SAME
 * filtered result instead of an empty list, and a filtered list can be bookmarked or shared.
 *
 * Usage:
 *   const f = useListUrlState(['q', 'categoryId', 'status', 'sort', 'order', 'page'])
 *   f.get('q')                       // '' when absent
 *   f.set({ categoryId: id })        // writes the URL (replace by default: no history spam per keystroke)
 *   f.set({ q: 'x' }, { replace: false })
 *   f.clear()                        // back to the defaults, keeping nothing
 *   f.active                         // ['categoryId'] — for a "1 filter" badge
 *
 * Rules the callers must keep:
 *  - Defaults are '' and are NOT written to the URL, so a clean list has a clean URL.
 *  - Never keep a duplicate copy of a filter in useState; read it from here.
 *  - Debounce text inputs before calling set (see useDebouncedValue).
 */
export function useListUrlState(keys: readonly string[]) {
  const [sp, setSp] = useSearchParams()
  const keyList = useMemo(() => keys.join(','), [keys])

  const get = useCallback((key: string) => sp.get(key) ?? '', [sp])

  const set = useCallback(
    (patch: Record<string, string | number | null | undefined>, opts?: { replace?: boolean }) => {
      const next = new URLSearchParams(sp)
      for (const [k, v] of Object.entries(patch)) {
        if (v === null || v === undefined || v === '') next.delete(k)
        else next.set(k, String(v))
      }
      setSp(next, { replace: opts?.replace ?? true })
    },
    [sp, setSp],
  )

  const clear = useCallback(
    (opts?: { replace?: boolean; keep?: string[] }) => {
      const keep = new Set(opts?.keep ?? [])
      const next = new URLSearchParams()
      for (const k of keyList.split(',').filter(Boolean)) {
        if (keep.has(k) && sp.get(k)) next.set(k, sp.get(k) as string)
      }
      setSp(next, { replace: opts?.replace ?? true })
    },
    [keyList, sp, setSp],
  )

  const active = useMemo(
    () => keyList.split(',').filter(Boolean).filter((k) => (sp.get(k) ?? '') !== ''),
    [keyList, sp],
  )

  return { get, set, clear, active, dirty: active.length > 0 }
}

/** Debounce a value (text search) so the URL is not written on every keystroke. */
export function useDebouncedValue<T>(value: T, delayMs = 350): T {
  const [out, setOut] = useState<T>(value)
  useEffect(() => {
    const t = setTimeout(() => setOut(value), delayMs)
    return () => clearTimeout(t)
  }, [value, delayMs])
  return out
}

/**
 * Scroll restoration for a list page: remember where the user was when they left and put them back
 * on return to the same list. Keyed by the caller (usually the pathname).
 */
export function useScrollRestore(key: string) {
  useEffect(() => {
    const storageKey = `hvs:scroll:${key}`
    const saved = sessionStorage.getItem(storageKey)
    if (saved) {
      const y = Number(saved)
      if (Number.isFinite(y) && y > 0) {
        // Two frames: let the list paint its rows first, otherwise the page is still short.
        requestAnimationFrame(() => requestAnimationFrame(() => window.scrollTo(0, y)))
      }
    }
    let frame = 0
    const onScroll = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => sessionStorage.setItem(storageKey, String(window.scrollY)))
    }
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      cancelAnimationFrame(frame)
      window.removeEventListener('scroll', onScroll)
    }
  }, [key])
}

/**
 * Back navigation for detail pages: go back in history when there is history to go back to,
 * otherwise fall back to the list route. This is what keeps a filtered list intact.
 */
export function useBackToList(fallback: string) {
  return useCallback(() => {
    const idx = (window.history.state as { idx?: number } | null)?.idx ?? 0
    if (idx > 0) window.history.back()
    else window.location.assign(fallback)
  }, [fallback])
}
