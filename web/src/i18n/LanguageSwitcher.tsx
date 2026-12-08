import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Check, ChevronDown, Globe } from 'lucide-react'
import { LANGUAGES, currentLanguage, setLanguage } from '@/i18n'
import { cn } from '@/lib/utils'

/**
 * Phase 13 — the one language control of the app.
 *
 * `menu`   globe + current language, opens the three (header and the sidebar/drawer footer).
 * `select` a plain native dropdown — the login card, where it must work before anyone is signed in.
 *
 * Switching is immediate (no reload) and remembered per device by `setLanguage`.
 */
export interface LanguageSwitcherProps {
  variant?: 'menu' | 'select'
  /** Placed on the dark login gradient or the brand-900 sidebar. */
  onDark?: boolean
  className?: string
}

export function LanguageSwitcher({ variant = 'menu', onDark = false, className }: LanguageSwitcherProps) {
  const { t } = useTranslation()
  const current = currentLanguage()
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)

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

  if (variant === 'select') {
    return (
      <div className={cn('relative inline-flex items-center', className)}>
        <Globe aria-hidden className={cn('pointer-events-none absolute start-2 h-4 w-4', onDark ? 'text-white/70' : 'text-slate-400')} />
        <select
          value={current.code}
          onChange={(e) => setLanguage(e.target.value)}
          aria-label={t('chooseLanguage')}
          title={t('chooseLanguage')}
          className={cn(
            'w-full cursor-pointer appearance-none rounded-lg border py-1.5 ps-8 pe-7 text-sm font-medium transition',
            onDark
              ? 'border-white/20 bg-white/10 text-white hover:bg-white/15 focus:border-white/40'
              : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50',
          )}
        >
          {LANGUAGES.map((l) => (
            <option key={l.code} value={l.code} className="text-slate-900">
              {l.label}
            </option>
          ))}
        </select>
        <ChevronDown aria-hidden className={cn('pointer-events-none absolute end-2 h-4 w-4', onDark ? 'text-white/70' : 'text-slate-400')} />
      </div>
    )
  }

  return (
    <div ref={rootRef} className={cn('relative shrink-0', className)}>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`${t('chooseLanguage')}: ${current.label}`}
        title={t('chooseLanguage')}
        className={cn(
          'inline-flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-sm font-medium transition',
          onDark ? 'text-brand-100 hover:bg-white/10 hover:text-white' : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900',
        )}
      >
        <Globe aria-hidden className="h-4 w-4" />
        {/* The endonym is never translated; on a phone the button keeps the 2-letter code. */}
        <span className="hidden sm:inline">{current.label}</span>
        <span className="sm:hidden">{current.code.toUpperCase()}</span>
        <ChevronDown aria-hidden className={cn('h-3.5 w-3.5 transition', open && 'rotate-180')} />
      </button>
      {open && (
        <ul
          role="listbox"
          aria-label={t('chooseLanguage')}
          className="absolute end-0 z-50 mt-1 w-40 overflow-hidden rounded-lg border border-slate-200 bg-white py-1 text-sm shadow-lg"
        >
          {LANGUAGES.map((l) => {
            const selected = l.code === current.code
            return (
              <li key={l.code} role="option" aria-selected={selected}>
                <button
                  type="button"
                  dir={l.dir}
                  onClick={() => {
                    setLanguage(l.code)
                    setOpen(false)
                  }}
                  className={cn(
                    'flex w-full items-center justify-between gap-2 px-3 py-1.5 text-start transition',
                    selected ? 'bg-brand-50 font-medium text-brand-800' : 'text-slate-700 hover:bg-slate-50',
                  )}
                >
                  <span>{l.label}</span>
                  {selected && <Check aria-hidden className="h-3.5 w-3.5 shrink-0 text-brand-700" />}
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

export default LanguageSwitcher
