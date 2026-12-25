/**
 * `useSmartBack` — a back action that returns where the user came FROM, filters included.
 *
 * Printing labels is a detour: `/assets?q=…&room=…` → select → `/assets/labels?ids=…` → print → back.
 * The labels page hard-coded `to="/assets"`, so the search and filters were gone on return and the
 * user had to type them again. React Router keeps the history depth in `history.state.idx`; when
 * there is a page behind us we step back through history (the list URL is unchanged in the stack), and
 * only fall back to a fixed path when the labels page was opened directly (bookmark, refresh).
 */
import { useNavigate } from 'react-router-dom'

export function useSmartBack(fallback: string) {
  const navigate = useNavigate()
  return () => {
    const idx = (window.history.state as { idx?: number } | null)?.idx
    if (typeof idx === 'number' && idx > 0) navigate(-1)
    else navigate(fallback, { replace: true })
  }
}
