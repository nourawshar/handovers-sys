import { type ClassValue, clsx } from 'clsx'
import { twMerge } from 'tailwind-merge'
import { activeLocale } from '@/i18n'

export const cn = (...inputs: ClassValue[]) => twMerge(clsx(inputs))

/**
 * Phase 13 — dates follow the active language (`i18n.language`), not a hardcoded `en-GB`.
 * Arabic keeps **Latin digits** and the Gregorian calendar (`activeLocale()`): a handover date must
 * read the same way it does on the paper receipt.
 */
export function fmtDate(v?: string | null, withTime = false): string {
  if (!v) return '—'
  const d = new Date(v)
  if (Number.isNaN(d.getTime())) return String(v)
  return d.toLocaleString(activeLocale(), withTime
    ? { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }
    : { day: '2-digit', month: 'short', year: 'numeric' })
}

/** Counters and totals: grouped in the active locale, digits always Latin (never ١٢ in Arabic). */
export function fmtNum(n: number): string {
  try {
    return new Intl.NumberFormat(activeLocale()).format(n)
  } catch {
    return String(n)
  }
}

export const titleCase = (s: string) =>
  s.toLowerCase().replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
