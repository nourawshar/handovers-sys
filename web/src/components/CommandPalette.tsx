import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useNavigate } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { Loader2, Search, TriangleAlert, X } from 'lucide-react'
import { SEARCH_GROUPS, useSearch, type SearchGroupKey, type SearchRow } from '@/api/hooks'
import { Badge } from '@/components/ui'
import { cn } from '@/lib/utils'

/**
 * Phase 15 FE-W1 (docs/PHASE_15_OPERATIONS.md §4) — the global command palette.
 *
 * One instance, mounted once in `AppLayout`: Ctrl/⌘+K opens it from anywhere and the header's magnifier
 * opens it with a thumb. The box is debounced 200 ms and asks `GET /search?q=` (via `useSearch`), which
 * answers four buckets in one request. Rows of every type carry the same shape, so the list below is one
 * flat keyboard cursor over grouped rows: ↑↓ move it, Enter opens the active row's `href`, Esc closes.
 *
 * Decisions worth knowing:
 *  - the cursor is a single index into the flattened list, so wrapping at both ends behaves like a menu
 *    and "the active row" is never ambiguous between two groups;
 *  - a mousedown on a row is cancelled (`preventDefault`) and a click opens it: the input never loses
 *    focus while results change, so the next keystroke still lands in the box;
 *  - while open the page behind cannot scroll (`body` overflow is locked and the list is
 *    `overscroll-contain`), and the whole thing sits at `z-[100]` — above the dialogs (`z-50`) and the
 *    image lightbox (`z-[60]`);
 *  - the overlay covers the screen, so a click anywhere outside the panel lands on it and closes;
 *  - only in-app `href`s are rendered (the hook drops the rest) and the label is `dir="auto"`, so a
 *    Latin asset code stays readable inside the mirrored Arabic palette.
 */

/** Debounce before the typed text becomes a request (spec §4: 200 ms). */
const DEBOUNCE_MS = 200

/** The type chip of a row — one tone per bucket, matching the badge colours used elsewhere. */
const GROUP_TONE: Record<SearchGroupKey, 'blue' | 'violet' | 'amber' | 'slate'> = {
  assets: 'blue',
  employees: 'violet',
  assignments: 'amber',
  accounts: 'slate',
}

/** A keycap for the footer hints. */
function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd className="rounded border border-slate-300 bg-white px-1.5 py-0.5 font-sans text-[10px] font-medium leading-4 text-slate-600">
      {children}
    </kbd>
  )
}

export interface CommandPaletteProps {
  open: boolean
  /** Ctrl/⌘+K while closed. */
  onOpen: () => void
  onClose: () => void
}

export default function CommandPalette({ open, onOpen, onClose }: CommandPaletteProps) {
  const { t } = useTranslation(['search', 'common'])
  const nav = useNavigate()

  const inputRef = useRef<HTMLInputElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)

  const [query, setQuery] = useState('')
  /** The text actually sent: `query` after the debounce. */
  const [term, setTerm] = useState('')
  const [active, setActive] = useState(0)

  const { data, isFetching, isError } = useSearch(open ? term : '')

  /* ── the shortcut, available on every screen: the palette is mounted once ── */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Ctrl+K on Windows/Linux, ⌘+K on a Mac. AltGr (Ctrl+Alt) must keep working in the forms.
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return
      if (e.key !== 'k' && e.key !== 'K') return
      e.preventDefault()
      if (open) onClose()
      else onOpen()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onOpen, onClose])

  /* ── opening: an empty box, the cursor on the first row, the caret in the input ── */
  useEffect(() => {
    if (!open) return
    setQuery('')
    setTerm('')
    setActive(0)
    // The panel is in the DOM by now (this runs after the commit), so the caret goes straight into the
    // box — no `requestAnimationFrame`, which a background/occluded tab never runs.
    inputRef.current?.focus()
  }, [open])

  /* ── the page behind must never scroll while the palette is up ── */
  useEffect(() => {
    if (!open) return
    const previous = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = previous
    }
  }, [open])

  /* ── Esc from anywhere, even when the focus escaped the input (a clicked close button, say) ── */
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open, onClose])

  /* ── 200 ms debounce: the request follows the typing, not every keystroke ── */
  useEffect(() => {
    if (!open) return
    const trimmed = query.trim()
    if (!trimmed) {
      // Clearing the box is immediate: the idle hint must not wait 200 ms.
      setTerm('')
      return
    }
    const id = window.setTimeout(() => setTerm(trimmed), DEBOUNCE_MS)
    return () => window.clearTimeout(id)
  }, [query, open])

  const typed = query.trim()
  /** The debounce still has to fire, so the list on screen does not belong to what is in the box yet. */
  const settled = typed === term
  const loading = typed.length > 0 && (!settled || (isFetching && !data))

  const groups = useMemo(
    () => SEARCH_GROUPS.map((key) => ({ key, rows: data?.[key] ?? [] })).filter((g) => g.rows.length > 0),
    [data],
  )
  const rows = useMemo(() => groups.flatMap((g) => g.rows), [groups])
  /** Each group's start inside the flat cursor list, so a row knows its own index without a second list. */
  const groupStarts = useMemo(() => groups.reduce<number[]>((acc, _group, i) => {
    acc.push(i === 0 ? 0 : acc[i - 1] + groups[i - 1].rows.length)
    return acc
  }, []), [groups])

  /** A new result set puts the cursor back on the first row (the old index may not exist any more). */
  const signature = rows.map((r) => `${r.href}#${r.id}`).join('|')
  useEffect(() => {
    setActive(0)
  }, [signature])

  /** The active row is always visible: a long list scrolls the palette, never the page. */
  useEffect(() => {
    if (!open) return
    const el = panelRef.current?.querySelector('[data-active="true"]')
    el?.scrollIntoView({ block: 'nearest' })
  }, [active, open, signature])

  const openRow = useCallback(
    (row: SearchRow | undefined) => {
      if (!row) return
      onClose()
      nav(row.href)
    },
    [nav, onClose],
  )

  const onInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    const last = rows.length - 1
    switch (e.key) {
      case 'Escape':
        e.preventDefault()
        onClose()
        return
      case 'ArrowDown':
        e.preventDefault()
        if (last >= 0) setActive((i) => (i >= last ? 0 : i + 1))
        return
      case 'ArrowUp':
        e.preventDefault()
        if (last >= 0) setActive((i) => (i <= 0 ? last : i - 1))
        return
      case 'Home':
        e.preventDefault()
        setActive(0)
        return
      case 'End':
        e.preventDefault()
        if (last >= 0) setActive(last)
        return
      case 'Enter':
        e.preventDefault()
        openRow(rows[active])
        return
      default:
        return
    }
  }

  if (!open) return null

  return (
    <div
      // The overlay is the click-outside target: it covers the whole screen, so anything that is not the
      // panel hits it. `mousedown` (not `click`) closes before a drag on a row could turn into a click.
      className="fixed inset-0 z-[100] flex items-start justify-center bg-slate-900/50 p-3 pt-[12vh] sm:p-4 sm:pt-[14vh]"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={t('title')}
        className="flex max-h-[80vh] w-full max-w-xl flex-col overflow-hidden rounded-xl bg-white shadow-2xl ring-1 ring-slate-900/10 dark:ring-white/10"
      >
        {/* ── the box ── */}
        <div className="flex items-center gap-2 border-b border-slate-200 px-3">
          <Search className="h-4 w-4 shrink-0 text-slate-400" aria-hidden />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onInputKeyDown}
            placeholder={t('placeholder')}
            aria-label={t('placeholder')}
            role="combobox"
            aria-expanded={rows.length > 0}
            aria-controls="command-palette-list"
            aria-autocomplete="list"
            aria-activedescendant={rows[active] ? `command-palette-row-${active}` : undefined}
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            className="h-12 w-full min-w-0 bg-transparent text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none"
          />
          {loading && <Loader2 className="h-4 w-4 shrink-0 animate-spin text-slate-400" aria-hidden />}
          <button
            type="button"
            onClick={onClose}
            aria-label={t('close')}
            title={t('close')}
            className="rounded-lg p-1.5 text-slate-400 transition hover:bg-slate-100 hover:text-slate-700"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* ── the results, or the state that replaces them ── */}
        {typed === '' ? (
          <p className="px-6 py-8 text-center text-sm text-slate-500">{t('idle')}</p>
        ) : loading ? (
          <p role="status" className="flex items-center justify-center gap-2 px-6 py-8 text-sm text-slate-500">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> {t('loading')}
          </p>
        ) : isError ? (
          <p role="status" className="flex items-start justify-center gap-2 px-6 py-6 text-sm text-amber-800 dark:text-amber-300">
            <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
            <span>{t('error')}</span>
          </p>
        ) : rows.length === 0 ? (
          <p role="status" className="px-6 py-8 text-center text-sm text-slate-500">
            {t('noResults', { query: typed })}
          </p>
        ) : (
          <div
            id="command-palette-list"
            role="listbox"
            aria-label={t('results')}
            className="min-h-0 flex-1 overflow-y-auto overscroll-contain py-1"
          >
            {groups.map((group, gi) => {
              const start = groupStarts[gi] ?? 0
              return (
                <div key={group.key} role="group" aria-labelledby={`command-palette-group-${group.key}`}>
                  <p
                    id={`command-palette-group-${group.key}`}
                    className="px-3 pb-1 pt-2 text-[11px] font-semibold uppercase tracking-wider text-slate-400"
                  >
                    {t(`groups.${group.key}`)}
                  </p>
                  <ul>
                    {group.rows.map((row, i) => {
                      const index = start + i
                      const isActive = index === active
                      return (
                        <li key={`${row.href}#${row.id}`}>
                          <button
                            type="button"
                            id={`command-palette-row-${index}`}
                            role="option"
                            aria-selected={isActive}
                            data-active={isActive ? 'true' : undefined}
                            // …the input keeps the focus: a click still fires, the caret never moves.
                            onMouseDown={(e) => e.preventDefault()}
                            onMouseEnter={() => setActive(index)}
                            onClick={() => openRow(row)}
                            className={cn(
                              'flex w-full items-center gap-2 px-3 py-2 text-start text-sm transition',
                              isActive ? 'bg-brand-50 text-brand-900' : 'text-slate-700 hover:bg-slate-50',
                            )}
                          >
                            {/* A code is Latin even in Arabic: `dir="auto"` keeps it readable on both sides. */}
                            <span className="min-w-0 flex-1 truncate" dir="auto">{row.label}</span>
                            <Badge tone={GROUP_TONE[group.key]}>{t(`groups.${group.key}`)}</Badge>
                          </button>
                        </li>
                      )
                    })}
                  </ul>
                </div>
              )
            })}
          </div>
        )}

        {/* ── how to drive it ── */}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-slate-200 bg-slate-50 px-3 py-2 text-[11px] text-slate-500">
          <span className="flex items-center gap-1">
            <Kbd>↑</Kbd>
            <Kbd>↓</Kbd>
            {t('footer.navigate')}
          </span>
          <span className="flex items-center gap-1">
            <Kbd>Enter</Kbd>
            {t('footer.open')}
          </span>
          <span className="flex items-center gap-1">
            <Kbd>Esc</Kbd>
            {t('footer.close')}
          </span>
        </div>
      </div>
    </div>
  )
}
