import { useCallback, useEffect, useMemo, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { useSmartBack } from '@/lib/back'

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
 * The element the app actually scrolls: AppLayout keeps a fixed header and puts the pages in
 * `<main className="flex-1 overflow-y-auto">`, so the document itself never scrolls and
 * `window.scrollY` is always 0 (finding t_8feacf8f). The hook therefore has to find the scroller
 * instead of assuming the window — but it still falls back to the window on a plain document (a
 * print sheet, a page outside the layout) so one hook works everywhere.
 *
 * `[data-app-scroll]` is set on that `<main>`; `main` is the second guess for a layout that has
 * not been marked yet.
 */
const SCROLL_CONTAINER = '[data-app-scroll], main'

type ScrollTarget = HTMLElement | Window

function resolveScrollTarget(container?: () => HTMLElement | null): ScrollTarget {
  const explicit = container?.()
  if (explicit) return explicit
  return document.querySelector<HTMLElement>(SCROLL_CONTAINER) ?? window
}

function scrollTopOf(target: ScrollTarget): number {
  if (target !== window) return (target as HTMLElement).scrollTop
  return window.scrollY || document.scrollingElement?.scrollTop || 0
}

/** How far the target can scroll at all — a list whose rows are still loading cannot reach `saved` yet. */
function maxScrollOf(target: ScrollTarget): number {
  if (target !== window) {
    const el = target as HTMLElement
    return Math.max(0, el.scrollHeight - el.clientHeight)
  }
  const doc = document.scrollingElement ?? document.documentElement
  return Math.max(0, doc.scrollHeight - window.innerHeight)
}

function scrollToY(target: ScrollTarget, y: number) {
  if (target !== window) (target as HTMLElement).scrollTop = y
  else window.scrollTo(0, y)
}

/**
 * Restore window is bounded so a list that never gets tall enough cannot hold the flag forever.
 * Timers, not requestAnimationFrame: a background/hidden tab may never run rAF, and the restore has
 * to happen even when the tab regained focus at the very moment the list mounted.
 */
const RESTORE_MAX_TRIES = 60 // × 50 ms ≈ 3 s
const RESTORE_SETTLE_MS = 150

/**
 * Scroll restoration for a list page: remember where the user was when they left and put them back
 * on return to the same list. Keyed by the caller (usually the pathname).
 *
 * Call it with the pathname only (`useScrollRestore(location.pathname)`); the second argument is an
 * escape hatch for a page that owns a different scroller.
 */
export function useScrollRestore(key: string, options?: { container?: () => HTMLElement | null }) {
  const container = options?.container
  useEffect(() => {
    const storageKey = `hvs:scroll:${key}`
    const target = resolveScrollTarget(container)
    // EventTarget keeps the add/remove calls identical for a window and for an element.
    const bus = target as unknown as EventTarget

    const saved = Number(sessionStorage.getItem(storageKey) ?? '')
    const wanted = Number.isFinite(saved) && saved > 0 ? Math.round(saved) : 0
    // While a restore is in flight our own scroll events must not overwrite the value we are
    // restoring, so writes are suppressed until it lands (or is abandoned).
    let restoring = wanted > 0
    let disposed = false
    let lastSaved = -1
    let timer = 0

    /**
     * Write straight from the scroll handler, no timer: a pending timer would be lost when the list
     * unmounts (and by then the container has already been re-clamped by the next page), so the
     * value has to be current the moment the user clicks a row. Rounded + de-duplicated, a wheel
     * gesture costs one tiny sessionStorage write per frame.
     */
    const onScroll = () => {
      if (restoring || disposed) return
      const y = Math.round(scrollTopOf(target))
      if (y === lastSaved) return
      lastSaved = y
      sessionStorage.setItem(storageKey, String(y))
    }

    // A real gesture (wheel, touch, key, click) beats our restore: the user knows better.
    const cancelRestore = () => { restoring = false }

    bus.addEventListener('scroll', onScroll as EventListener, { passive: true })
    for (const type of ['wheel', 'touchstart', 'pointerdown', 'keydown']) {
      bus.addEventListener(type, cancelRestore as EventListener, { passive: true })
    }

    let tries = 0
    const attempt = () => {
      if (disposed || !restoring) return
      // Rows arrive from the API after mount; wait until the container is tall enough to hold the
      // saved offset instead of clamping to a short page.
      if (maxScrollOf(target) + 1 < wanted) {
        if (++tries > RESTORE_MAX_TRIES) { restoring = false; return }
        timer = window.setTimeout(attempt, 50)
        return
      }
      scrollToY(target, wanted)
      // Late layout (images, fonts, the second page of results) can push it away once more.
      timer = window.setTimeout(() => {
        if (disposed || !restoring) return
        if (Math.abs(scrollTopOf(target) - wanted) > 1 && maxScrollOf(target) + 1 >= wanted) {
          scrollToY(target, wanted)
        }
        restoring = false
      }, RESTORE_SETTLE_MS)
    }

    if (restoring) timer = window.setTimeout(attempt, 0)

    return () => {
      disposed = true
      clearTimeout(timer)
      bus.removeEventListener('scroll', onScroll as EventListener)
      for (const type of ['wheel', 'touchstart', 'pointerdown', 'keydown']) {
        bus.removeEventListener(type, cancelRestore as EventListener)
      }
    }
  }, [key, container])
}

/**
 * Back navigation for detail pages: go back in history when there is history to go back to,
 * otherwise fall back to the list route. This is what keeps a filtered list intact.
 *
 * Kept as an alias with its historical name so detail pages keep reading plainly; the behaviour
 * lives in one place — `useSmartBack` (`@/lib/back`) — which pops through the router and falls back
 * with a client-side `replace` instead of a full page reload.
 */
export function useBackToList(fallback: string) {
  return useSmartBack(fallback)
}
