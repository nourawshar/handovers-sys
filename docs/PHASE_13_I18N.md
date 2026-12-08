# Phase 13 — Three languages: English (default), Turkish, Arabic + RTL

Repo `/opt/data/handovers-sys`. Dev API `:4000`, web `:5173`, DB `handovers_dev` — do NOT restart them.
Never commit; the coach commits. Logins `admin / Admin#12345`.

## Fixed owner decisions
- **A language dropdown on the login screen**, and the same switcher in the app header. The choice is remembered **per device** (`localStorage` key `hvs:lang`), default **`en`**.
- **English is the main language.** The app must read perfectly in English first; Turkish and Arabic are translations of the same keys.
- **Printed documents do not change**: the handover receipt, the return receipt and the asset stickers stay exactly as they are (Turkish + English, and the bilingual labels inside them). Do not route them through i18n. Their *buttons* ("Print", "Back") are UI and do translate.
- Arabic switches the app to **RTL**. Codes, phone numbers, IMEIs and asset codes must still read left-to-right inside RTL text (`dir="ltr"` on those spans), and digits stay Latin (use `Intl.NumberFormat('ar', { numberingSystem: 'latn' })`).

## Foundation (must land before the feature cards)
- `i18next` + `react-i18next`, one namespace per area: `common`, `auth`, `nav`, `dashboard`, `scan`, `assets`, `assignments`, `people`, `settings`.
- Files: `web/src/locales/<lng>/<ns>.json` — `en` is the source of truth; `tr` and `ar` must carry **every** key (no silent English fallback except proper nouns).
- `web/src/i18n/index.ts`: init i18next, read/write `hvs:lang`, `setLanguage(lng)` that also sets `document.documentElement.lang` and `dir` (`rtl` only for `ar`), exported `LANGUAGES = [{code:'en',label:'English'},{code:'tr',label:'Türkçe'},{code:'ar',label:'العربية'}]`.
- Dates/numbers through `Intl` with the active locale (`fmtDate` stays but takes the language from i18next).
- RTL sweep: convert direction-sensitive utilities to logical ones — `pl-*`→`ps-*`, `pr-*`→`pe-*`, `ml-*`→`ms-*`, `mr-*`→`me-*`, `text-left`→`text-start`, `text-right`→`text-end`, `left-0`→`start-0`, `right-0`→`end-0`, and any `space-x-*` that must flip → `gap-*`. Only real direction-sensitive cases; never rewrite a class that means something else (`rounded-lg` is not `rounded-l`).
- Arabic font stack: append `'Noto Naskh Arabic', 'Segoe UI', Tahoma` after the existing stack in `web/src/index.css` (or the Tailwind base) without changing Latin rendering.
- Login page: `LANGUAGES` dropdown (top-right of the card), applied immediately (the page re-renders before signing in), persisted.
- Header: a compact language switcher (globe icon + current language, menu with the three) in the app layout, on desktop and inside the mobile drawer.
- **Never** translate: asset codes (`PHN-000005`), assignment codes (`A-000001`), IMEI/SIM numbers, emails, the words IMEI, SIM, QR, Bitrix, WhatsApp, model numbers, department/room names that come from the database.

## Translation quality rules
- Turkish: natural, the words staff use (Teslim, İade, Zimmet, Demirbaş, Oda, Departman, Kullanıcı, Yetki). No word-for-word English.
- Arabic: Modern Standard Arabic, short UI register (تسليم، إرجاع، عهدة، أصل، غرفة، قسم، مستخدم، صلاحية). No dialect.
- Keep sentences short; the interface has small buttons. Prefer the noun ("Save", "Kaydet", "حفظ") over long phrases.
- Interpolation: `{{count}}`, `{{name}}`, `{{code}}` — never build a sentence by concatenating translated fragments.
- Plurals: use i18next `_one`/`_other` (Arabic also needs `_few`/`_many` where a number is printed; if a string is only ever "N items", use the `count` form).

## Cards and file ownership
| Card | Owns | Depends on |
|---|---|---|
| **FE-I0** foundation | `web/package.json` (i18next, react-i18next), `web/src/i18n/**`, `web/src/locales/*/common.json`+`auth.json`+`nav.json`+`dashboard.json`+`scan.json`, `web/src/main.tsx`, `web/src/App.tsx`, `web/src/components/layout/AppLayout.tsx`, `web/src/pages/LoginPage.tsx`, `web/src/pages/DashboardPage.tsx`, `web/src/pages/ScanPage.tsx`, `web/src/components/ScanPanel.tsx`, `web/src/index.css` | — |
| **FE-I1** assets | `web/src/pages/assets/*.tsx`, `web/src/components/QrLabel.tsx`+`LabelDesigner.tsx` (UI text only), `web/src/locales/*/assets.json` | FE-I0 |
| **FE-I2** assignments | `web/src/pages/assignments/*.tsx`, `web/src/pages/PeoplePages.tsx` (AssignmentsPage only), `web/src/components/Assignment*.tsx` if present, `web/src/locales/*/assignments.json` | FE-I0 |
| **FE-I3** people & accounts | `web/src/pages/EmployeesPage.tsx`, `web/src/pages/RoomsPage.tsx`, `web/src/pages/DepartmentsPage.tsx`, `web/src/pages/AccountsPage.tsx`, `web/src/locales/*/people.json` | FE-I0 |
| **FE-I4** settings & reports | `web/src/pages/settings/*.tsx`, `web/src/pages/ReportsPage.tsx`, `web/src/locales/*/settings.json` | FE-I0 |
Rules for every card: only your files; only your namespace; if you need a shared string ("Save", "Cancel"), it already exists in `common` — reuse `t('common.save')`, do not add duplicates. Server error text stays English (the client already maps codes to friendly text) — translate the mapping you own, not the server.

## Definition of done
`npm run build` green; every string on your screens comes from `t()`; switching EN→TR→AR in the app changes your screens without a reload; in Arabic the layout mirrors (sidebar on the right, icons/margins flipped) and codes stay LTR; no key missing in any of the three files (check: every `en` key exists in `tr` and `ar`).
