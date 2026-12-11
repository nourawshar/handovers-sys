# Phase 19 — Chrome polish + dark mode

Owner: *"the menu on the left has a scrollbar, the colour of it makes the aesthetic awful, it should be transparent … check for other inconvenient UI mistakes and fix them as well … I would like to add dark mode."*

Repo `/opt/data/handovers-sys`, dev API `:4000`, Vite `:5173`. Build gate: `npm run build` (tsc + vite) and `node scripts/check-i18n.mjs`.

## 1. Scrollbars
The sidebar is a dark brand panel whose `<nav>` is `overflow-y-auto`; the browser draws the OS scrollbar (light track) over it.
- Global: thin, transparent-track scrollbars for the app (`scrollbar-width: thin`, `scrollbar-color`), with a `::-webkit-scrollbar` block: width 8px, track transparent, thumb `rgb(148 163 184 / .35)`, radius 999px, thumb hover `rgb(148 163 184 / .55)`.
- On the dark sidebar: a variant whose thumb is `rgb(255 255 255 / .22)` so it is visible but not loud, track transparent.
- `scrollbar-gutter: stable` on the sidebar nav and the main content column so the layout does not jump by 8px when a scrollbar appears.
- Never hide scrolling entirely (no `overflow: hidden` on a real list).

## 2. Chrome audit — find and fix
Walk the app at 1440 / 1024 / 390 px, in en and ar, and fix what is actually broken (list each fix in the report):
- Any container that scrolls sideways as a whole page (only the table should scroll, inside `TableWrap`).
- Dialogs taller than the viewport: `max-h-[90vh]` + internal scroll + sticky footer buttons.
- Long names/codes overflowing a cell: `truncate` + `title` (keep the code `dir="ltr"`).
- Focus ring visible on dark and light surfaces (do not leave `ring-offset` invisible).
- Native date/time inputs: set `color-scheme` so the picker icon is not black on a dark background.
- Mobile sidebar must close on navigation and restore focus to the toggle.
- Loading/empty/error states: same vertical rhythm, no layout jump between them.
- Table header stays readable when the table scrolls horizontally (sticky header inside `TableWrap` is welcome if it does not break the sheet prints).

## 3. Dark mode
Goal: a switch in the header — **Light / Dark / System** — remembered per browser, no flash on load, and every screen usable in dark. Printed output stays light.
- `tailwind.config`: `darkMode: ['class']`; set `color-scheme: dark` under `.dark` so native controls follow.
- **Tokens** in `index.css` as CSS variables on `:root` and `.dark`: `--surface`, `--card`, `--border`, `--text`, `--muted`, `--subtle`, `--hover`. Rewrite `.card`, `.input`, `.th`, `.td`, `.label`, `body` to consume them (they are already semantic classes — use that).
- **Retrofit rule for utilities**: many components use `bg-white`, `text-slate-900/800/700/600/500`, `border-slate-200/300`, `bg-slate-50/100`, `hover:bg-slate-100` directly. Add ONE bounded block under `.dark` that maps exactly those neutrals to the tokens (no `!important` blanket on everything, never touch `text-white`, `bg-brand-*`, `bg-red-*`, status colours or the QR). Anything the block cannot express is fixed in the component with a `dark:` variant.
- **Toggle**: `components/layout/ThemeSwitcher.tsx` next to the language switcher; icons Sun/Moon/Monitor; writes `localStorage['hvs:theme']` (`light|dark|system`); an inline script in `index.html` applies the class before first paint.
- **Print guard**: `@media print` must force light — labels, receipts and return receipts are printed on white paper from a light UI, and the QR must stay dark-on-white. Do not let the dark class leak into `labelCss` or the receipt pages.
- **QR/scan**: QR modules stay pure black on pure white in both themes; the scan viewfinder overlay is exempt from the token swap.
- Keep the existing `index.css` comment style and the Arabic font rule untouched.

## Cards
| Card | Scope |
|---|---|
| **FE-19A** scrollbars + chrome audit | `src/index.css`, `components/layout/AppLayout.tsx`, `components/ui/index.tsx` (scroll/dialog primitives), the specific pages it fixes |
| **FE-19B** dark mode foundation | `tailwind.config.js`, `src/index.css`, `index.html`, `AppLayout.tsx`, `LoginPage.tsx`, `components/layout/ThemeSwitcher.tsx`, `components/ui/index.tsx`, `locales/*/common.json` |
| **FE-19C** dark sweep | every remaining page: assets, assignments, phones, people, reports, settings, scan, import, backup, purge, labels — plus the print/QR guards. Gated on FE-19B. |

Acceptance for dark mode: every screen in en + ar at 1440 and 390 px looks intentional — no white cards on a dark background, no dark text on dark, no invisible borders; the toggle survives a reload; System follows the OS; printing a label from dark mode still prints a white sticker with a readable QR.
