import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'

/**
 * Phase 13 FE-I0 — the i18n foundation.
 *
 * English is the source language; Turkish and Arabic are translations of the same keys. Every
 * `src/locales/<lng>/<ns>.json` file becomes a namespace at build time, so a namespace that a later
 * card adds (assets, assignments, people, settings) is picked up without touching this file.
 *
 * The owner's decisions live here in one place: the language is remembered per device in
 * `localStorage['hvs:lang']`, the default is English, and Arabic is the only RTL language.
 */

export type LanguageCode = 'en' | 'tr' | 'ar'

export interface LanguageOption {
  code: LanguageCode
  /** Endonym — always printed in the language itself, never translated. */
  label: string
  dir: 'ltr' | 'rtl'
}

/** Order here = order in every switcher in the app. */
export const LANGUAGES: LanguageOption[] = [
  { code: 'en', label: 'English', dir: 'ltr' },
  { code: 'tr', label: 'Türkçe', dir: 'ltr' },
  { code: 'ar', label: 'العربية', dir: 'rtl' },
]

export const DEFAULT_LANGUAGE: LanguageCode = 'en'

/** Per device, per browser — Phase 13 owner decision. */
export const LANG_STORAGE_KEY = 'hvs:lang'

/** Arabic only: Turkish is written in the Latin alphabet and stays LTR. */
const RTL_LANGUAGES: readonly string[] = ['ar']

export const isLanguageCode = (v: unknown): v is LanguageCode =>
  typeof v === 'string' && LANGUAGES.some((l) => l.code === v)

export const dirFor = (lng: string): 'ltr' | 'rtl' => (RTL_LANGUAGES.includes(lng) ? 'rtl' : 'ltr')

type Messages = Record<string, unknown>
type Resources = Record<string, Record<string, Messages>>

/** `{ '../locales/en/common.json': {...} }` — eager, so the first paint is already translated. */
const localeFiles = import.meta.glob('../locales/*/*.json', { eager: true, import: 'default' }) as Record<string, Messages>

const resources: Resources = {}
for (const [path, messages] of Object.entries(localeFiles)) {
  const match = /\/locales\/([^/]+)\/([^/]+)\.json$/.exec(path)
  if (!match) continue
  const [, lng, ns] = match
  if (!isLanguageCode(lng)) continue
  resources[lng] = resources[lng] ?? {}
  resources[lng][ns] = messages
}

/** Namespaces this card ships. Later cards add their own files; nothing else has to change. */
export const NAMESPACES = ['common', 'auth', 'nav', 'dashboard', 'scan']

function readStoredLanguage(): LanguageCode | null {
  try {
    const raw = localStorage.getItem(LANG_STORAGE_KEY)
    return isLanguageCode(raw) ? raw : null
  } catch {
    // Private mode / storage disabled: fall back to the default, never throw on boot.
    return null
  }
}

/** `<html lang="ar" dir="rtl">` — the single source of direction for Tailwind's logical utilities. */
function applyDocumentLanguage(lng: string) {
  if (typeof document === 'undefined') return
  const el = document.documentElement
  el.lang = lng
  el.dir = dirFor(lng)
  el.dataset.lang = lng
}

const initialLanguage = readStoredLanguage() ?? DEFAULT_LANGUAGE

void i18n.use(initReactI18next).init({
  resources,
  lng: initialLanguage,
  fallbackLng: DEFAULT_LANGUAGE,
  supportedLngs: LANGUAGES.map((l) => l.code),
  ns: NAMESPACES,
  defaultNS: 'common',
  // The keys are sentences, and React escapes its own text; escaping again turns `&` into `&amp;`.
  interpolation: { escapeValue: false },
  returnNull: false,
  // Phase 13 rule 7: never invent a key in the files, never chat to the console in production.
  saveMissing: false,
  debug: false,
  react: { useSuspense: false },
  ...(import.meta.env.DEV
    ? {
        // …but in development a key that exists nowhere is LOUD: it renders as ⟦ns.key⟧ and logs,
        // instead of quietly printing the dotted path as if it were the label. A key present in `en`
        // and missing in `tr` never reaches this handler — `fallbackLng` answers it.
        parseMissingKeyHandler: (key: string) => {
          console.error(`[i18n] missing key: ${key}`)
          return `⟦${key}⟧`
        },
      }
    : {}),
})

// Keep <html> honest on boot and on every later switch (including i18n.changeLanguage from anywhere).
applyDocumentLanguage(i18n.language)
i18n.on('languageChanged', applyDocumentLanguage)

/**
 * Switch the whole app to `lng`: every `useTranslation()` re-renders, `<html lang/dir>` flips, and the
 * choice is remembered for the next visit. Safe to call for the current language (no-op).
 */
export function setLanguage(lng: string) {
  if (!isLanguageCode(lng)) return
  applyDocumentLanguage(lng)
  try {
    localStorage.setItem(LANG_STORAGE_KEY, lng)
  } catch {
    /* the switch still works for this page even when storage is blocked */
  }
  if (i18n.language !== lng) void i18n.changeLanguage(lng)
}

/** The active language as an option object (what a switcher shows as "current"). */
export function currentLanguage(): LanguageOption {
  return LANGUAGES.find((l) => l.code === i18n.language) ?? LANGUAGES[0]
}

/**
 * Locale for `Intl`. Arabic deliberately keeps **Latin digits** and the Gregorian calendar: asset
 * codes, IMEIs and phone numbers must read the way they are printed on the sticker (Phase 13).
 */
export function activeLocale(): string {
  switch (i18n.language) {
    case 'ar':
      return 'ar-u-nu-latn-ca-gregory'
    case 'tr':
      return 'tr-TR'
    default:
      return 'en-GB'
  }
}

export default i18n
