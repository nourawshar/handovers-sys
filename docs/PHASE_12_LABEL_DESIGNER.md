# Phase 12 — Label designer (paper size + fields), shared from the database

Repo `/opt/data/handovers-sys`. Dev API `:4000`, web `:5173`, DB `handovers_dev` — do NOT restart them.
Backend tests: own database + own port (see docs/PHASE_10_BUGS.md). Never commit. Logins `admin / Admin#12345`.
Owner decisions (fixed, do not re-litigate):
- Settings are stored in the **database** and apply to every machine.
- Asset sticker fields are selectable: name, serial, IMEI and **any custom category column** (brand, model, storage, CPU, RAM, disk, GPU, …). The asset code stays always, and the tiny code under the QR stays always.
- **Assignment stickers keep their current fixed layout.** Only asset labels follow the design. *(Superseded by commit 5b06f08: assignment stickers now take geometry, QR size and code-under-QR from the same saved design; only their content — code, employee, date · items — stays its own.)*

## Contract

`GET /settings/label` (any signed-in user) → the saved settings, or the defaults below when nothing was saved.
`PUT /settings/label` (ADMIN only) → validates and upserts; responds with the saved object.
`GET /settings/label/fields` (any signed-in user) → every custom field defined on any category, for the checkboxes:
`{ data: [{ key, label, type, categories: ['Phones','Computers'] }] }` sorted by label.

```jsonc
{
  "paper": {
    "preset": "50x25",          // '50x25' | '70x40' | '38x21.5' | 'custom'
    "widthMm": 50, "heightMm": 25,
    "columns": 3, "gapMm": 1, "marginMm": 10
  },
  "qr": { "sizeMm": 22, "codeUnderQr": true },
  "fields": {
    "name": true, "serialNumber": true, "imei": true,
    "customKeys": ["brand", "model", "storage"]   // [] = no custom columns
  }
}
```
Defaults = the object above. Validation: width 20–210, height 12–120, columns 1–6, gap 0–10, margin 0–25, qr 12–40 (and qr ≤ height − 2), at most 40 customKeys, keys must exist on some category (unknown keys are rejected with 400 naming them). Rows are derived, never stored.

## BE-L. Backend
1) `prisma/schema.prisma`: `model AppSetting { key String @id; value Json; updatedAt DateTime @updatedAt }` and a migration named `label_settings`. Generate it against YOUR OWN database (`DATABASE_URL=... npx prisma migrate dev --name label_settings`) — never against `handovers_dev`.
2) `server/src/routes/settings.routes.js`: the three endpoints above. Read = `read` capability; write = ADMIN. Upsert by key `'label'`. Keep defaults in one exported constant so the route and the tests agree.
3) Mount at `/settings` in `server/src/app.js` (check no other `/settings` mount exists first; if there is one, mount this file at `/settings` with a distinct sub-path and say so).
4) `server/tests/phase12.settings.test.js`: GET without a row returns the defaults; PUT as admin saves and GET returns it; PUT as TEAM_LEADER → 403; each validation failure → 400 with a helpful message (width too small, qr taller than the label, unknown custom key); `/settings/label/fields` lists keys with the categories that define them; fields endpoint reflects a newly added category column.

## FE-L. Frontend
1) `web/src/components/QrLabel.tsx`: the asset variant takes the geometry and the lines from settings instead of the hard-coded 50×25/3-column CSS. Keep the assignment variant's current look exactly (fixed 50 × 25). *(Superseded by commit 5b06f08: the assignment variant follows the saved geometry / QR size / code-under-QR too; only its content is fixed.)* The stylesheet must become settings-driven (build the CSS string from the object; never let it leak outside `.qrl-root`).
2) `web/src/components/LabelDesigner.tsx` (new) — the panel that lives on `/scan`:
   - **Paper**: preset select (50×25 stickers · 3 per row, 70×40 · 2 per row, 38×21.5 Avery · 5 per row, Custom) which fills width/height/columns/gap/margin; number inputs stay editable and switch the preset to Custom.
   - **QR**: size in mm, "repeat the code under the QR" toggle.
   - **Fields**: Name, Serial number, IMEI (only meaningful for phones), then a checkbox per custom column from `/settings/label/fields` grouped by the categories that define it, with Select all / Clear. A field whose category is not on the asset is simply skipped when printing.
   - **Live preview**: a real sticker (use the most recently scanned asset, else the newest asset) rendered at 1:1 mm with the current settings, plus "How many fit per A4 sheet" (rows × columns) and a "Print a test sheet" button that opens `/assets/labels?ids=<previewAssetId>`.
   - **Save** (ADMIN) / **Reset to defaults**; non-admins see it read-only with a one-line note. Unsaved changes are clearly marked; saving shows a toast/inline confirmation.
3) `web/src/pages/ScanPage.tsx`: below the scanner, a "Label printing" section holding `LabelDesigner`. Keep the page usable on a phone (panel stacks).
4) `web/src/pages/assets/AssetLabelsPage.tsx`: read the settings, print the selected fields in this order — code (bold) → name → serial → IMEI → custom columns in their category order — and use the paper geometry. Never print an empty line; truncate with ellipsis as today.
5) `web/src/pages/assets/AssetDetailPage.tsx`: its label preview uses the same settings (so what you see matches what prints).
6) `web/src/api/hooks.ts` / `types.ts`: add-only (`useLabelSettings`, `useSaveLabelSettings`, `useLabelFields`, types). Defaults must match the server's when the request has not answered yet, so the label never flashes a wrong size.
DoD: build green; verify in the running app: change the paper to 70×40 → the preview and the print sheet change; untick "Serial number" → it disappears from the printed sticker; tick a CPU column → a PC sticker prints CPU; save → reload keeps it; a team leader sees the panel read-only.
