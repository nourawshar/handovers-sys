# Phase 19 FE-19C — the dark sweep

FE-19B built the machine (tokens, the bounded retrofit block, the ThemeSwitcher, the print guard).
This card walks every remaining screen with it and makes each one intentional in dark, in English and
Arabic, at 1440 and 390 px — without touching the token block, the `.dark` mapping, or the paper.

## 1. Method

1. **Measure, don't guess.** Every route was loaded with `.dark` on and audited in the browser:
   for each visible element the audit reads the computed `background-color`, `color` and
   `border-*-color`, composites the real backdrop up the ancestor chain, and reports
   (a) surfaces whose luminance is still light (> 0.45) with a real area,
   (b) text under 3:1 contrast against its composited backdrop,
   (c) hairlines whose colour is light (> 0.62 luminance) — the "invisible/glaring border" cases.
   Runs: 25 routes × (1440 en) + 20 × (1440 ar) + 16 × (390 en), plus the login page and the
   overlays opened by hand (command palette, bulk-edit dialog, assign wizard steps 1–4).
2. **Fix in the component, per the retrofit rule.** The block in `index.css` deliberately skips the
   status hues (`emerald/amber/sky/violet/red/…`), the opacity-slash tints (`bg-slate-50/60`,
   `bg-brand-50/60`), `border-slate-100` and `bg-slate-200/300`. Those are exactly what was left, so
   every fix is a `dark:` twin on the element — never a new rule in `index.css`.
3. **One consistent twin vocabulary** (the same one FE-19B used on `Badge`), so a status panel reads
   the same everywhere:

   | light | dark twin |
   |---|---|
   | `bg-<hue>-50` | `dark:bg-<hue>-500/15` |
   | `bg-<hue>-100` | `dark:bg-<hue>-500/20` |
   | `bg-<hue>-50/40` · `/60` | `dark:bg-<hue>-500/10` · `/15` |
   | `border-<hue>-100/200` · `-300` | `dark:border-<hue>-500/25–30` · `/40` |
   | `text-<hue>-600` | `dark:text-<hue>-400` |
   | `text-<hue>-700/800` · `-900` | `dark:text-<hue>-300` · `-200` |
   | `bg-brand-50/60` | `dark:bg-brand-500/15` |
   | `border-slate-100` | `dark:border-slate-700` |
   | `bg-slate-200/300` | `dark:bg-slate-600` |
   | `bg-slate-50/60` · `hover:bg-slate-100/60` | `dark:bg-slate-500/10` · `dark:hover:bg-slate-500/15` |
   | `ring-slate-900/10` | `dark:ring-white/10` |

4. **Light mode cannot move.** Every fix is a `dark:`-prefixed token, so the light class string stays
   byte-identical; verified by re-reading `.card` / `.input` / `body` computed colours in light mode
   on seven screens (all `#fff` / `#f8fafc`, as before).
5. **Paper is not themed.** `QrCode.tsx`, `QrLabel.tsx`, `AssignmentLabels.tsx`, `AssetLabelsPage.tsx`,
   `AssignmentLabelPage.tsx`, both receipt pages and the sticker block inside `LabelDesigner.tsx`
   keep their own literals; the label sheet, the sticker preview and the receipts are still
   `#fff` on `#000` ink (asserted under `Emulation.setEmulatedMedia('print')`, see §6).

## 2. Per-screen result

`light surface / low contrast / light border` are the audit's counts; "clean" means zero findings.

| Screen | Before (1440 en) | After 1440 en | After 1440 ar | After 390 en |
|---|---|---|---|---|
| `/dashboard` | clean | clean | clean | clean |
| `/assets` | clean | clean | clean | clean |
| `/scan` | 1 light surface, 1 light border | 1 light surface¹ | 1 light surface¹ | 1 light surface¹ |
| `/phones/assign` (steps 1–4) | clean | clean | — | clean |
| `/assignments` | 1 light surface, 6 low contrast | clean | clean | clean |
| `/accounts` | 1 light surface, 1 light border | clean | clean | clean |
| `/employees` | 1 light border | clean | clean | clean |
| `/rooms` | 1 light border | clean | clean | — |
| `/departments` | 1 light border | clean | clean | — |
| `/reports` | clean | clean | clean | clean |
| `/settings/categories` | clean | clean | clean | — |
| `/settings/users` | clean | clean | clean | clean |
| `/settings/logs` | clean | clean | clean | — |
| `/settings/backup` | 3 light surfaces, 2 low contrast | clean | clean | clean |
| `/settings/import` | clean | clean | clean | — |
| `/settings/purge` | 1 light surface, 1 light border | clean | clean | clean |
| `/assets/:id` (detail + sticker) | — | 1 light surface¹ | 1 light surface¹ | 1 light surface¹ |
| `/assets/:id/edit` | — | clean | — | — |
| `/assets/:id/timeline` | — | clean | — | — |
| `/assets/new` | clean | clean | clean | clean |
| `/assignments/:id` | — | clean | — | — |
| `/assignments/:id/return-record` | — | clean | clean | clean |
| `/assignments/:id/return` | — | clean² | — | — |
| `/assignments/new` (wizard 1–4) | clean | clean | clean | clean |
| `/employees/:id` | — | clean | clean | clean |
| `/login` | clean³ | clean | — | — |
| `/forbidden` | — | clean | — | — |
| command palette | — | clean | — | — |
| bulk-edit dialog | — | clean | — | — |

¹ the printable sticker (`div.qrl-sticker`) is white by contract — a paper preview sitting on a dark
screen. Not a defect; it is the same plate that prints.
² the return wizard is form-only until an `ACTIVE` assignment exists (see §7), so the audit saw its
guard state; its controls are the shared `Field`/`Input`/`Card` primitives audited on the asset form.
³ FE-19B's login card, re-checked here with the toggle forced to dark.

## 3. What was actually wrong, screen by screen

| Screen | Defect | Fix |
|---|---|---|
| `/assignments` | the expanded "return record" row was `bg-slate-50/60 hover:bg-slate-100/60` — a 60% white wash, so the row went light-grey and the code/title inside it dropped to 1:1–2.2:1 | `dark:bg-slate-500/10 dark:hover:bg-slate-500/15`; the row now reads as a slightly raised band and every cell keeps ≥ 6:1 |
| `/accounts`, `/settings/purge`, `/people`, `/settings/import`, `/settings/backup`, `/employees`, `/settings/categories` | the whole family of pastel status panels: `border-amber-200 bg-amber-50 text-amber-900`, `bg-emerald-50 text-emerald-800`, `bg-sky-50 text-sky-900`, `bg-red-50 text-red-800`, `border-<hue>-300`, `text-<hue>-700/800/900` | the twin table above (≈326 tokens across 26 files); a pastel panel on dark is now a 15% hue wash with a 300-level text |
| `/employees`, `/rooms`, `/departments`, `/settings/categories`, `/people`, `LabelDesigner` | `border-t border-slate-100` section rules — `#f1f5f9` is *brighter* than the dark card, so the hairlines glowed | `dark:border-slate-700` |
| `/settings/backup` | the password-strength track (`bg-slate-200`), the selected export scope (`border-brand-400 bg-brand-50/60`), the "everything" radio card, the amber restore note | `dark:bg-slate-600`, `dark:border-brand-500/50 dark:bg-brand-500/15`, amber twins |
| `/accounts` | the credential warning banner (`bg-amber-50`, 400px wide) and the README banner (`bg-sky-50`) | amber/sky twins |
| `/settings/purge` | preview columns: red "will be deleted" panel (`border-red-300 bg-red-50`), emerald "kept" panel, amber stale note, sky notice, red confirm block | red/emerald/amber/sky twins |
| `/scan`, `/assets/:id` | `LabelDesigner` option panel hairline (the sticker CSS itself left alone) | `dark:border-slate-700` on the two panel rules |
| `ui/index.tsx` primitives consumed by every screen | `Button variant="secondary"` = `bg-white` → already `--card` via the retrofit block; `Pagination` border → `--border`; `Tabs` active → FE-19B twins | no change needed, confirmed by the audit |
| `ReturnRecordPage` | the condition-change arrow never picked up its colour (`w-3.5${changeColour[ch]}rtl:rotate-180` — no gaps, so the classes glued into one invalid token) and the colour map had no dark twin | restored the two gaps, and the map now carries `dark:text-*-400` |
| `PeoplePages` / `AssignmentsPage` | the selected-row tint `bg-brand-50/60` | `dark:bg-brand-500/15` |
| `CommandPalette` | the panel ring `ring-slate-900/10` — invisible on dark | `dark:ring-white/10` |
| `ScanPanel`, `AssetFormPage`, `WorkIdentityFields`, `BulkEditDialog`, `AttentionPanel`, `AssignmentItems`, `ReportsPage`, `AssetDetailPage`, `UsersSettingsPage`, `LogsPage` | the same pastel/hairline families inside dialogs, drop zones, photo tiles, notice rows and the reports banner | the twin table above |
| the assign/phone/return wizards | arms of a ternary, so the twin has to live inside the arm string: the photo tiles (`border-emerald-400 bg-emerald-50/40` — a 40% white wash that reads as a glowing square), the completed step chips (`bg-emerald-100 text-emerald-700`), the "worse" comparison row in the asset history (`bg-red-50 hover:bg-red-100`), the delete/undo tone text (`text-emerald-600` / `text-amber-600` / `text-red-600`) and the condition arrow's colour | `dark:border-emerald-500/50 dark:bg-emerald-500/10`, `dark:bg-emerald-500/20 dark:text-emerald-300`, `dark:bg-red-500/10 dark:hover:bg-red-500/20`, `dark:text-*-400` in each arm |

Charts: this app has **no** SVG charts (the only `<svg>` elements are lucide icons), so "readable
gridlines" reduces to table rules — every table rule is `divide-slate-*` / `border-slate-200`, which
the retrofit block already paints with `--border`, and the sticky header plate uses `--subtle`.

## 4. The two attributes that had to stay data

`data-testid` and `role` are contract, not decoration: the filter/bulk tests read
`employees-filter-chips`, `employees-status-bar`, `bulk-done`, `bulk-skipped`, `bulk-skip-reason`,
`bulk-left-explain`, `bulk-delete-explain`, `bulk-error`, `left-blocked`, `skipped-rows`,
`filter-chips`, `return-row`, `unreturned-warning`, `purge-column-kept`, `purge-kept-total`,
and `role="alert"` / `dir="ltr"` on several of the same rows. `FE-19C` verified they are intact
(`grep -rn 'data-testid="[^"]*dark:' src` → 0 hits) — a twin on one of those would have silently
broken a test that currently passes.

## 5. Files touched by this card

pages (21): `assets/AssetDetailPage.tsx`, `assets/AssetFormPage.tsx`, `assets/AssetListPage.tsx`,
`assets/AssetLabelsPage.tsx`, `assignments/GenericAssignPage.tsx`, `assignments/ReturnPage.tsx`,
`assignments/ReturnRecordPage.tsx`, `assignments/WorkIdentityFields.tsx`,
`phones/assign/PhoneAssignPage.tsx`, `AccountsPage.tsx`, `EmployeesPage.tsx`, `EmployeeDetailPage.tsx`,
`PeoplePages.tsx`, `RoomsPage.tsx`, `DepartmentsPage.tsx`, `reports/ReportsPage.tsx`,
`import/ImportPage.tsx`, `settings/BackupPage.tsx`, `settings/PurgePage.tsx`,
`settings/CategoriesSettingsPage.tsx`, `settings/UsersSettingsPage.tsx`

components (6): `ApiErrorBanner.tsx`, `BulkEditDialog.tsx`, `CommandPalette.tsx`, `ScanPanel.tsx`,
`AssignmentItems.tsx`, `LabelDesigner.tsx` (option panel + notices only, the sticker CSS is untouched)

`AssetListPage.tsx` needed one class-gap repair (its twins were already FE-19B's); every other file in
the list gained new `dark:` variants (≈326 tokens, 26 files). `ReportsPage` gained twins for its
export banner and picker only — it draws no charts.

No locale file changed — every string already existed in en/tr/ar.

## 6. Verification

| Gate | Result |
|---|---|
| `npm run build` (tsc --noEmit + vite) | green, 2215 modules, 4.07 s; the production CSS emits 40 distinct `dark:` utilities (every twin used, nothing dropped) |
| `node scripts/check-i18n.mjs` | `All keys present in en, tr and ar.` |
| dark audit, 1440 en (25 routes + overlays) | 0 findings except the two paper previews |
| dark audit, 1440 ar (20 routes, `dir=rtl`) | 0 findings except the same two |
| dark audit, 390 en (16 routes, mobile chrome) | 0 findings except the same two |
| light regression (7 screens) | `body #f8fafc`, `.card #fff`, `.input #fff`; the only "dark" fills left are `bg-brand-600` buttons and a `bg-red-500` meter |
| label sheet printed from dark | `html/body .qrl-sheet .qrl-sticker` = `rgb(255,255,255)` on `rgb(0,0,0)` under `print` media |
| receipt printed from dark | `.receipt-sheet` = `#fff` / `#000` under `print`, and already `#fff` on screen |
| `data-testid` / `role` integrity | 0 twins in a non-class attribute |

Screenshots and PDFs (scratch, uploaded with the card):

- `fe19c-reports-dark-en.png`, `fe19c-settings-backup-dark-en.png`, `fe19c-scan-dark-en.png`
- `fe19c-employees-dark-ar.jpg` (Arabic, RTL), `fe19c-assets-dark-390-en.jpg` (390 px)
- `fe19c-command-palette-dark-en.png`, `fe19c-asset-detail-dark-en.jpg`
- `fe19c-label-print-from-dark.jpg` (print-media preview of the sticker sheet from dark mode)
- `fe19c-label-sheet-from-dark.pdf`, `fe19c-receipt-from-dark.pdf`

## 7. Follow-ups this card did not take

1. **`POST /api/v1/assignments` returns 500.** `svc.createDraft` builds the Prisma create with a bare
   `employeeId` scalar; the schema expects the relation, so Prisma throws
   `Argument 'employee' is missing` (server log, `assignments.routes.js:472`). That is why the
   return wizard could only be audited in its guard state: with no `ACTIVE` assignment in the dev DB
   and no way to create one, `/assignments/:id/return` never rendered its form. Backend bug, not a
   dark-mode one — flagged to `backend-developer`.
2. `text-slate-400` and lighter were left alone on purpose: `#94a3b8` is already 6.3:1 on the dark
   card, and changing it would repaint light mode.
3. `bg-slate-900/50` backdrops (dialog, drawers, palette) were left alone: a 50% navy veil over the
   dark page still dims correctly.
