/**
 * `useSmartBack` — a back action that returns where the user came FROM, filters included.
 *
 * Printing labels is a detour: `/assets?q=…&room=…` → select → `/assets/labels?ids=…` → print → back.
 * The labels page hard-coded `to="/assets"`, so the search and filters were gone on return and the
 * user had to type them again. React Router keeps the history depth in `history.state.idx`; when
 * there is a page behind us we step back through history (the list URL is unchanged in the stack), and
 * only fall back to a fixed path when the labels page was opened directly (bookmark, refresh).
 *
 * Two guards live here so every back control shares the same behaviour:
 *  - the fallback is a client-side `replace` (no full reload, and no extra entry to bounce off);
 *  - a second Back inside `BACK_DEBOUNCE_MS` is treated as a double-click: without it two quick
 *    clicks popped two entries and skipped the filtered list the user asked to return to.
 */
import { useCallback, useRef } from 'react'
import { useNavigate } from 'react-router-dom'

/** A second click inside this window is a double-click on the same control, not a second step. */
export const BACK_DEBOUNCE_MS = 400

/** The routed history depth React Router stores on the current entry (0 = first page in the tab). */
export function historyIdx(): number {
  const idx = (window.history.state as { idx?: number } | null)?.idx
  return typeof idx === 'number' ? idx : 0
}

export function useSmartBack(fallback: string) {
  const navigate = useNavigate()
  const lastAt = useRef(0)
  return useCallback(() => {
    const now = Date.now()
    if (now - lastAt.current < BACK_DEBOUNCE_MS) return
    lastAt.current = now
    if (historyIdx() > 0) navigate(-1)
    else navigate(fallback, { replace: true })
  }, [navigate, fallback])
}
