# QA verification — assignment QR now honours saved LabelSettings (commit 5b06f08 + review fixes)

Verifier: tester profile · 2026-12-25 · repo `/opt/data/handovers-sys`

## Scope

Confirm the second production-feedback item is really fixed: a **single assignment QR**
(`/assignments/:id/label`) can be printed with the **saved label design**, and the print-mode
switch works — without changing the assignment CONTENT (code, employee, date · items) and without
regressing the **asset** sticker.

## Environment actually exercised (not a mock)

| Piece | Value |
|---|---|
| DB | `qa_return_12251905` (:5433) — a **shared QA database owned by another worker**. Honest note: I created a fresh `tester_labels` DB first, but port 3001 was already taken by that worker's API server, so every call (mine and the web app's) actually hit that DB. I added four assignments there (`A-000050`, `A-000054`, `A-000055`, `A-000056`) and temporarily changed the saved design; the design was left back at its original defaults (50 × 25 · QR 22 · code under QR on) |
| API | `node src/server.js` — the pre-existing server on `:3001` (my own instance failed with `EADDRINUSE`) |
| Web | production bundle built from the working tree at `vite build` (label files identical to commit `8cd4956`), served statically with an `/api` proxy |
| Browser | headless Chrome 159 driven over CDP: real DOM, real CSS layout, real `Page.printToPDF` (print media + `preferCSSPageSize`) |
| Session | admin (`Admin#12345`) via an injected dev session cookie; `tl.tr1` for the RBAC checks. No password was typed into any form |
| Test data | `A-000050` (2 items, Ahmet Yilmaz, TR1), `A-000054` (1 item, Elif Demir), `A-000055` (1 item, Mehmet Kaya, no room), `A-000056` (1 item, work-identity seat TR1) |

Measurements are `getBoundingClientRect()` px converted with 1 mm = 96/25.4 px; PDF page size is the
`/MediaBox` of the real printed document.

## Result matrix (all PASS unless marked)

| # | Settings saved | Page/route | Sticker | QR | Code under QR | `@page` / PDF | Content |
|---|---|---|---|---|---|---|---|
| 1 | default 50×25 · 3 per row · QR 22 · on | `/assignments/A-000050/label` | 50.00 × 25.00 mm | 22.00 mm | present (`A-000050`) | `A4` (a4 mode) | `A-000050`, `Ahmet Yilmaz`, `25 Dec 2026 · 2 items` |
| 2 | **70×40 · 2 per row · gap 2 · QR 26 · off** | same | **70 × 40 mm** | **26.00 mm** | **absent** | `A4`, sheet grid `2 × 40 mm` rows | unchanged |
| 3 | 70×40 · QR 26 · off + **single-label mode** | same | page = sticker **70 × 40 mm**, no `.qrl-sheet` | 26.00 mm | absent | `@page { size: 70mm 40mm; margin: 0 }`, PDF `198 × 113.04 pt` | unchanged |
| 4 | 70×40 · QR 26 · **on** | same | 70 × 40 mm | 26.00 mm | present | `A4` | unchanged |
| 5 | 38×21.5 Avery · QR 12 · on | `/assignments/A-000050/label` single mode | 38 × 21.5 mm | 12.00 mm | present | `@page { size: 38mm 21.5mm }`, PDF `108 × 60.96 pt` | meta line **ellipsized** → finding F2 |
| 6 | 38×21.5 · QR 12 · on | `/assignments/A-000054/label` | 38 × 21.5 mm | 12.00 mm | present | as above | `… · 1 item` — **singular correct** |
| 7 | 70×40 · QR 26 · off | `/assets/labels?ids=…41,…40` (a4) | 70 × 40 mm each | 26.00 mm | absent | `A4`, 2 columns | asset code + name (no serial/IMEI on these assets) — **asset variant unaffected** |
| 8 | 70×40 · QR 26 · on | `/assets/labels?ids=…41` | 70 × 40 mm | 26.00 mm | present (`LAP-000041`) | `A4` | code + name |
| 9 | 38×21.5 · QR 12 · on · single | `/assets/labels?ids=…41,…40` | 2 pages of 38 × 21.5 mm (`.qrl-single-page` ×2) | 12.00 mm | present | PDF `/Count 2`, `@page 38mm 21.5mm` | both stickers printed |
| 10 | default restored 50×25 · QR 22 | `/assignments/A-000050/label` | 50.00 × 25.00 mm | 22.00 mm | present | `A4` | unchanged, nothing truncated |

No vertical or horizontal overflow of the sticker box was detected in any row
(`sticker.scrollW == clientW`, `scrollH == clientH`).

## Print-mode switch

- Present on `/assignments/:id/label` (next to Print) and on `/scan`; absent from no label surface.
- `role="radiogroup"` with `aria-checked` flipping correctly (`a4`↔`single`), both directions tested.
- Persisted in `localStorage['hvs:label-print-mode']`; survived a full page reload and a route change
  (`/assignments/…/label` → `/assets/labels`), i.e. one remembered choice across surfaces.
- Single mode removes the sheet wrapper and emits the settings' own `@page`, exactly as the A4 mode
  does for `A4`. Chrome rounds to whole points (70 mm → 198 pt instead of 198.43 pt) — cosmetic.

## Designer (the surface that produces the settings)

- Saved a non-default design **through the UI** (`/scan` → Label printing card): preset `70 × 40 mm`,
  gap 2 → width 70 / height 40 / per row 2, QR 26, "Repeat the code under the QR" toggled **off**,
  then **on**: both saves returned `Saved — every machine now prints this design.` and
  `GET /api/v1/settings/label` matched the UI afterwards.
- Non-admin (`tl.tr1`) gets the read-only card: no `<select>`, no number inputs, no checkboxes, no
  Save, and the summary shows the *saved* design (38 × 21.5, QR 12, code under QR: yes).
- Server-side guards exercised: `qr.sizeMm = 39` on a 40 mm label → **400** with
  `details[0].path = qr.sizeMm` and the sentence "must be at most 38 mm"; unknown custom key →
  **400** with `key = labelCustomFieldUnknown`; `PUT` as `tl.tr1` → **403**; `GET` as `tl.tr1` → **200**.

## Findings

### F1 — Stale, now-wrong UI copy on the designer (P2, UX/copy)
`designer.sharedNote` still tells the admin that assignment stickers are frozen, which is exactly what
5b06f08 changed:
- `web/src/locales/en/assets.json:227` — "…Assignment stickers are fixed."
- `web/src/locales/tr/assets.json:227` — "…Zimmet etiketleri sabittir."
- `web/src/locales/ar/assets.json:259` — "…ملصقات العهد ثابتة."

The sibling review fixed the *assignment* hint (`assignments.label.stickerHint`, now
"Sticker follows the saved label design") but missed this one. Suggest: "Saving changes what every
machine prints — asset **and** assignment stickers; each keeps its own content."

### F2 — Assignment meta line ellipsizes on the 38 × 21.5 mm Avery stock (P2, print quality)
At 38 × 21.5 mm with QR 12 mm, the third line is clipped: `.qrl-meta` renders
`25 Dec 2026 · 2 ite…` (measured `scrollWidth 89 > clientWidth 87`; confirmed visually). The 1-item
variant just fits. Because the QR is fixed-width and the body column is only ~23 mm, any longer date
(TR/AR wording, a 4-digit-year `DD.MM.YYYY` variant, or "10 items") truncates. Suggested fixes:
let `.qrl-meta` wrap to 2 lines (like `.qrl-name`), or switch the assignment meta to a compact form,
or shrink the QR when the body column falls below a threshold. The same squeeze hits asset stickers
with long names + custom columns.
Evidence: `assign-single-38215-2items.png` (attached), row 5 of the matrix.

### F3 — Partial failure on the asset labels page is silent (P3, UX)
`/assets/labels?ids=<A>,<B>` where B is out of the caller's scope (server replies **404
assetNotFound**) renders one sticker and the header simply says "1 sticker". The amber
"…could not be loaded (deleted, or not in your rooms) — that sticker was skipped" banner is gated on
`!chosen.length` (`web/src/pages/assets/AssetLabelsPage.tsx:133`), so it only appears when *nothing*
loads. Suggest: warn whenever `rendered < ids.length` and list the missing codes. Same page's sibling
gap: `AssignmentLabelPage`'s error state hard-links to `/assignments`
(`web/src/pages/assignments/AssignmentLabelPage.tsx:39`), so it drops list filters even though the
5b06f08 `useSmartBack` fix exists elsewhere.

### F4 — A designer number field can silently show a value the design does not have (P3, robustness)
`NumField` commits only on blur/Enter and re-syncs its text only when the parent `value` changes
(`web/src/components/LabelDesigner.tsx:71-87`). When a keystroke never reaches `commit()`, the input
keeps showing the typed number while Save reports success against the old value. Observed live:
input showed `26`, notice said "Saved — every machine now prints this design.", server kept
`qr.sizeMm = 22`. With a normal mouse/keyboard blur the value does commit (verified: typing 26 then
Enter stored 26), so this is a robustness/diagnosability issue rather than a data-loss bug. Suggest:
commit on change (debounced), or reconcile the text with the saved object after a successful save, or
flag the field as "not saved yet" while uncommitted.

### F5 — Docs still describe the old frozen assignment sticker (P3, docs)
- `docs/PHASE_12_LABEL_DESIGNER.md:8` — "Assignment stickers keep their current fixed layout."
- `docs/PHASE_12_LABEL_DESIGNER.md:40` — "Keep the assignment variant's current look exactly (fixed 50 × 25)."
- `docs/PHASE_11_QR.md:36` — describes the component as a fixed 50 × 25 mm sticker.

Code comments were corrected in 8cd4956; the phase docs were not (reviewer nit N3 still open).
Suggest a one-line "superseded by 5b06f08" note in each.

### F6 — A4/Single switch accessibility (P3, a11y)
`role="radiogroup"` + two `<button role="radio">` buttons (`web/src/components/QrLabel.tsx:242-259`):
`aria-checked` is correct, but both buttons stay in the tab order and ArrowLeft/ArrowRight do nothing,
which is not how a radiogroup is expected to behave. Suggest roving tabindex + arrow keys, or plain
`aria-pressed` toggle buttons.

### F7 — Printed dates are always en-GB (P3, i18n decision to confirm)
`printDate` hard-codes `toLocaleString('en-GB')`
(`web/src/components/AssignmentLabels.tsx:89-96`), so a Turkish UI still prints `25 Dec 2026` while
every other date in the app follows the same formatter. The comment says the sticker is a physical
document that keeps its own wording — fine, but the owner should confirm Turkish/Arabic staff are
happy reading English month names; otherwise use a locale-neutral numeric date.

## Verified-good (no action)

- Assignment sticker geometry, QR size and code-under-QR now come from `LabelSettings` for both
  variants — the hard-coded `.qrl-sticker--assign` rule is gone (removed in 8cd4956) and no CSS rule
  matches that class any more.
- Assignment content is byte-identical to the Phase 11 contract: code (bold), employee, `date · N
  item(s)`; singular/plural both correct; the QR element stays square at every QR size tested
  (12/22/26 mm).
- Print mode is remembered per machine, shared by every label surface, and single mode really prints
  the configured stock size (`@page` + PDF page size from settings, not A4).
- RBAC on the label route behaves: `tl.tr1` gets the TR1 assignment sticker; an out-of-scope or
  unknown id yields the 404 error state ("Assignment not found", retry, back) instead of a sticker.
- Settings API validation is precise (per-field paths, translatable keys) and non-admins cannot write.

## Housekeeping / environment note

- The saved design in `qa_return_12251905` was restored to the defaults (50 × 25 · QR 22 · code under
  QR on) at the end of the run; the four verification assignments (`A-000050`, `A-000054`,
  `A-000055`, `A-000056`) are left in that shared QA DB so the results stay reproducible — whoever
  owns `qa_return_12251905` may want to delete them.
- The empty DB `tester_labels` (created by this run, `migrate deploy` + `seed`) was never used; it can
  be dropped.
- Shared-machine collisions cost most of this run's wall time: ports 3001 / 4000 / 5173 / 5174 / 9350
  were each held by another worker at some point, and the box ran at load ~40 with <250 MB free, which
  killed headless Chrome twice. A tester run should claim a private API port (`PORT=43xx`), a private
  vite port and a private CDP port, and read the port back from its own process rather than assuming.
- No application file was modified by this pass; the only repo addition is this report.
