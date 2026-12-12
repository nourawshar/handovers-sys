# Phase 24 — Excel import: the column is called "Note", and re-imports must update

Owner's report, and the real cause found in his own workbook:
- `TR1` header row: `… Screen Protector condition | **Note** | Rate`.
- The importer recognises the column as **`Notes`** (en) / `Notlar` (tr) / `ملاحظات` (ar). `norm()` lowercases and collapses spaces; it does **not** singularise. So `Note` ≠ `Notes` → the column is unmatched, `values.notes` stays empty, and the asset is created without a note. Nothing in the app said "I ignored a column called Note".
- Second problem: the importer has **no update path**. `validateAssetRow` throws `importCodeExists` when the code is already in the database, so re-importing after a clean-up cannot refresh an archived asset; the row is rejected or, without codes, a duplicate is created with a new code.

## 1. Header aliases (make "Note" work, and say what is ignored)
- Every column gets an **alias list** in addition to its labels: singular/plural, common abbreviations and the Turkish/Arabic variants actually used in the owner's sheets.
  - notes → `Note`, `Notes`, `Not`, `Notlar`, `Notu`, `ملاحظة`, `ملاحظات`, `Remark`, `Remarks`, `Comment`
  - name → `Name`, `Item`, `Item name`, `Ürün`, `Ad`, `الاسم`, `الجهاز`
  - serialNumber → `Serial`, `Serial number`, `S/N`, `Seri`, `Seri No`, `الرقم التسلسلي`
  - condition → `Condition`, `Durum`, `الحالة`
  - quantity → `Qty`, `Quantity`, `Adet`, `الكمية`
  - room → `Room`, `Oda`, `الغرفة`
  - code → `Code`, `Asset code`, `Kod`, `الرمز`
  - employee name → `Employee name`, `Employee`, `Full name`, `Ad soyad`, `اسم الموظف`
- Matching stays case/space/underscore-insensitive and never positional.
- An unknown header is returned as `{ header, suggestion }` where `suggestion` is the nearest known header within edit distance 2 (or a singular/plural hit). The preview lists them as **"Ignored columns: Note → did you mean Notes?"** and a plain "these columns matched nothing" list for genuinely unrelated ones (`Rate`, `Price`).

## 2. Upsert: re-importing must update what is already there
- The preview classifies every row: **create** (no match), **update** (matched), **error** (invalid value), **skipped** (duplicate inside the file).
- Match order: explicit `code` column → `serialNumber` → `imei` (phones). A match on an **archived (DISPOSED)** asset is still an update.
- `POST /import/preview` and `/apply` take `matchExisting: 'update' | 'reject'` (default `update`) and `restoreArchived: boolean` (default false).
  - `update` writes: name, serialNumber, qty, condition, roomId, **notes**, and every custom field present in the sheet. It never changes `code`, never touches assignments, photos, accounts or history.
  - `restoreArchived: true` also flips a matched DISPOSED asset back to `AVAILABLE` (and condition from the sheet). Off by default, and the preview says how many would be restored.
  - `reject` keeps today's behaviour (error `importCodeExists`), for anyone who wants it.
- The result: `{ created, updated, restored, errors, skipped }` with per-row detail; one audit row per changed asset plus a summary.
- Never delete anything, never cascade.

## 3. Every column lands somewhere — tested per category
A test per column per type: build a workbook, import it, read the asset back and assert each field (name, serial, condition, quantity, room, notes, code, imei) and every **custom field of that category** (Chargers' wattage, Monitors' size, etc.) is stored on the asset, and that a second import of the same sheet with changed values updates them instead of duplicating.

## Cards
| Card | Scope |
|---|---|
| **BE-24A** aliases + ignored-column suggestions | `server/src/services/import.service.js`, `server/tests/phase24.aliases.test.js` |
| **BE-24B** upsert + restoreArchived | `server/src/services/import.service.js`, `server/tests/phase24.upsert.test.js` |
| **FE-24** the import screen | `web/src/pages/import/ImportPage.tsx`, `web/src/locales/*/import.json` |
