import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Check, ChevronDown, Monitor, Moon, Sun, type LucideIcon } from 'lucide-react'
import { cn } from '@/lib/utils'

/**
 * Phase 19 FE-19B — the app's one theme control.
 *
 * Three modes, the owner's ask: **Light**, **Dark** and **System**. "System" is not a fourth colour,
 * it is the absence of a choice: it follows `prefers-color-scheme` and keeps following it live, so a
 * laptop that turns dark at sunset flips the app without a reload.
 *
 * The mechanism is one class on <html>. `applyTheme()` is the only writer, and `index.html` runs a
 * copy of the same three lines inline before the first paint — a dark user never sees a white flash.
 * Both read/write `localStorage['hvs:theme']` (`light|dark|system`), per browser, like the language.
 */

export type ThemeMode = 'light' | 'dark' | 'system'

/** Per device, per browser — the same convention as `hvs:lang` (Phase 13). */
export const THEME_STORAGE_KEY = 'hvs:theme'

/** Storage is best-effort: private mode or a blocked cookie jar must never break the switch. */
const DARK_QUERY = '(prefers-color-scheme: dark)'

export function systemPrefersDark(): boolean {
  try {
    return window.matchMedia(DARK_QUERY).matches
  } catch {
    return false
  }
}

export function isThemeMode(v: unknown): v is ThemeMode {
  return v === 'light' || v === 'dark' || v === 'system'
}

/** The stored choice, or `system` for a first visit / an unreadable store. */
export function readTheme(): ThemeMode {
  try {
    const raw = localStorage.getItem(THEME_STORAGE_KEY)
    return isThemeMode(raw) ? raw : 'system'
  } catch {
    return 'system'
  }
}

/** Paint a mode onto the document: `.dark`, `data-theme` and the UA colour scheme, in one place. */
export function applyTheme(mode: ThemeMode) {
  if (typeof document === 'undefined') return
  const dark = mode === 'dark' || (mode === 'system' && systemPrefersDark())
  const el = document.documentElement
  el.classList.toggle('dark', dark)
  el.dataset.theme = mode
  // Native widgets (scrollbars, date pickers, form controls) follow the same decision.
  el.style.colorScheme = dark ? 'dark' : 'light'
}

/** Choose a mode, remember it and paint it. Safe to call with the current mode (no-op visually). */
export function setTheme(mode: ThemeMode) {
  try {
    localStorage.setItem(THEME_STORAGE_KEY, mode)
  } catch {
    /* the switch still works for this page when storage is blocked */
  }
  applyTheme(mode)
}

const MODES: ThemeMode[] = ['light', 'dark', 'system']
const ICON: Record<ThemeMode, LucideIcon> = { light: Sun, dark: Moon, system: Monitor }

export interface ThemeSwitcherProps {
  /** Sits on the brand-900 sidebar, where the default light-on-light button would disappear. */
  onDark?: boolean
  className?: string
}

/**
 * A single icon button that opens the three modes — the same shape as the language switcher next
 * to it, so the header reads as one control group rather than two different widgets.
 */
export function ThemeSwitcher({ onDark = false, className }: ThemeSwitcherProps) {
  const { t } = useTranslation('common')
  const [mode, setMode] = useState<ThemeMode>(readTheme)
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    applyTheme(mode)
    // "System" is live: while it is selected, follow the OS and stop listening the moment it is not.
    if (mode !== 'system' || typeof window.matchMedia !== 'function') return
    const mq = window.matchMedia(DARK_QUERY)
    const onChange = () => applyTheme('system')
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [mode])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  const choose = (next: ThemeMode) => {
    setTheme(next)
    setMode(next)
    setOpen(false)
  }

  const Current = ICON[mode]
  const currentLabel = t(`theme.${mode}`)

  return (
    <div ref={rootRef} className={cn('relative shrink-0', className)}>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`${t('theme.label')}: ${currentLabel}`}
        title={`${t('theme.label')}: ${currentLabel}`}
        className={cn(
          'inline-flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-sm font-medium transition',
          onDark ? 'text-brand-100 hover:bg-white/10 hover:text-white' : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900',
        )}
      >
        <Current aria-hidden className="h-4 w-4" />
        {/* Same responsive rule as the language button: the words on a desktop, the icon alone on a phone. */}
        <span className="hidden sm:inline">{currentLabel}</span>
        <ChevronDown aria-hidden className={cn('hidden h-3.5 w-3.5 transition sm:inline', open && 'rotate-180')} />
      </button>
      {open && (
        <ul
          role="listbox"
          aria-label={t('theme.label')}
          className="absolute end-0 z-50 mt-1 w-44 overflow-hidden rounded-lg border border-slate-200 bg-white py-1 text-sm shadow-lg"
        >
          {MODES.map((m) => {
            const Icon = ICON[m]
            const selected = m === mode
            return (
              <li key={m} role="option" aria-selected={selected}>
                <button
                  type="button"
                  onClick={() => choose(m)}
                  className={cn(
                    'flex w-full items-center gap-2 px-3 py-1.5 text-start transition',
                    selected ? 'bg-brand-50 font-medium text-brand-800 dark:bg-brand-500/15 dark:text-brand-200' : 'text-slate-700 hover:bg-slate-50',
                  )}
                >
                  <Icon aria-hidden className="h-4 w-4 shrink-0" />
                  <span>{t(`theme.${m}`)}</span>
                  {selected && <Check aria-hidden className="ms-auto h-3.5 w-3.5 shrink-0 text-brand-700 dark:text-brand-300" />}
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

export default ThemeSwitcher
