# Phase 19 FE-19B — the dark-mode foundation

This is the machine, not the sweep. FE-19C uses it to make the remaining screens intentional; every
number and class below is what is actually in the code.

## 1. How a theme is chosen

| Piece | File | Job |
|---|---|---|
| `darkMode: ['class']` | `tailwind.config.js` | `dark:` utilities follow `.dark` on `<html>` |
| pre-paint script | `index.html` (inline, in `<head>`) | reads `localStorage['hvs:theme']`, resolves `system` against `prefers-color-scheme`, sets `.dark`, `data-theme` and `color-scheme` **before** the first paint |
| `ThemeSwitcher` | `src/components/layout/ThemeSwitcher.tsx` | Sun/Moon/Monitor menu: Light / Dark / System; writes `localStorage['hvs:theme']`; while `system` is selected it listens to the media query and re-applies on every OS change |
| placement | `AppLayout.tsx` header (next to the language switcher) and the login card | the choice is available signed-in and signed-out |

`applyTheme(mode)` is the only writer: it toggles `.dark`, sets `data-theme` and `el.style.colorScheme`.
`index.html` duplicates those three lines inline on purpose — that copy is what prevents the white
flash, and it must stay in sync with `ThemeSwitcher.tsx`.

## 2. The tokens

`src/index.css`, `@layer base`:

```css
:root {
  --surface: #f8fafc;   /* page background            — was bg-slate-50  */
  --card: #ffffff;      /* cards, inputs, header      — was bg-white     */
  --border: #e2e8f0;    /* hairlines, table dividers  — was slate-200    */
  --text: #1e293b;      /* body copy and headings     — was slate-800/900 */
  --muted: #64748b;     /* labels, hints, secondary   — was slate-500    */
  --subtle: #f8fafc;    /* table heads, quiet panels  — was bg-slate-50  */
  --hover: #f1f5f9;     /* row/button hover           — was bg-slate-100 */
  color-scheme: light;
}
.dark {
  --surface: #0b1220;   /* deep navy-slate, never pure black */
  --card: #121b2b;
  --border: #26324a;
  --text: #e5eaf3;
  --muted: #93a1b8;
  --subtle: #162031;
  --hover: #1b2740;
  color-scheme: dark;
}
```

The light values are the ones the app already used, so **light mode did not change**: only the dark
column is new. `.card`, `.input`, `.th`, `.td`, `.label` and `body` paint from these variables
(spacing still comes from utilities); `.input::placeholder` and `.input:disabled` read `--muted` /
`--subtle`.

`tailwind.config.js` also points `borderColor.DEFAULT` and `divideColor.DEFAULT` at `var(--border)`,
so a bare `border` / `divide-y` with no colour is correct in both themes instead of Tailwind's
built-in grey-200.

## 3. The bounded retrofit block

One `@layer utilities` block at the bottom of `index.css` maps the legacy neutrals onto the tokens:

| Utility | Token |
|---|---|
| `bg-white` (except `.qr-code`) | `--card` |
| `bg-slate-50` | `--subtle` |
| `bg-slate-100` | `--hover` |
| `hover:bg-slate-50` | `--subtle` |
| `hover:bg-slate-100` | `--hover` |
| `text-slate-900` / `800` / `700` | `--text` |
| `text-slate-600` / `500` | `--muted` |
| `border-slate-200` / `300` | `--border` |
| `divide-slate-100` / `200` / `300` | `--border` |
| `bg-brand-50` / `bg-brand-100` | brand-500 at 14% / 22% |
| `text-brand-600` / `700` / `800` / `900` | `#7ddfd2` (brand-300) |

Deliberately **not** mapped: `text-white`, `bg-brand-600`+ (saturated buttons are correct in both
themes), `bg-red-*` / `text-red-*` / `border-red-*`, every status hue (emerald/sky/amber/violet),
`text-slate-400` and lighter, opacity slashes such as `bg-slate-900/50`, and the QR.

**Priority.** Every selector is wrapped in `:where(.dark)` so its specificity stays that of the plain
utility: it wins over `.bg-white` (it comes later in the utilities layer) and it **loses** to any real
`dark:` utility. That is the escape hatch — when a component needs something else, write
`dark:bg-brand-500/15` on the element, do not add another rule here.

## 4. Print guard

`@media print` re-defines the seven tokens to white/black, sets `color-scheme: light !important`
(it has to beat the inline `el.style.colorScheme`) and forces the page background. Because every
semantic class and the whole retrofit block read the variables, one block restores light printing for
labels, receipts and return receipts. The label/receipt stylesheets keep their own literals on top.

Verified: a label sheet opened with `<html class="dark">` prints white paper, black text and pure
black QR modules (see `label-sheet-from-dark.pdf`).

## 5. What FE-19C still owns

- Screens that use a **status hue as text** (`text-emerald-700`, `text-amber-700`, …) still need a
  `dark:text-*-300/400` twin — the block is not allowed to touch status colours.
- Any `bg-<hue>-50` panel that is not a `Badge` (Badge tones and the attention chips already carry
  their dark twins) needs `dark:bg-<hue>-500/15`.
- The scan viewfinder overlay and the QR previews stay black/white by design.
- Chrome-level things (dialogs, tables, scrollbars) belong to FE-19A and are already token-driven.
