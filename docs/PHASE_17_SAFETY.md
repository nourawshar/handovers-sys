# Phase 17 — Archive instead of delete, employee bulk edit, label-printer output

Repo `/opt/data/handovers-sys`. Dev API `:4000`, web `:5173`, DB `handovers_dev` — do NOT restart them.
Tests: own DB + own port. Never commit. Login `admin / Admin#12345`.
UI strings in **en / tr / ar**. Reuse the existing namespaces (`assets`, `people`, `labels`).

## Owner decisions (fixed)
- Nothing is permanently destroyed outside **Settings → Clean up old data** (ADMIN, preview, typed DELETE).
- The asset page's destructive button becomes **Archive** (soft), never a hard delete.
- Employees get **bulk selection**: set status (Active / Left / On leave) and delete.
- Labels must print correctly on a **label printer**, not only as an A4 sheet.

## 1. Assets: page delete becomes archive (backend)
`DELETE /assets/:id` currently hard-deletes when the asset has no history, and disposes when it has. Change it to **always archive**:
- Refuse when an item is still active (`assetAssignedReturnFirst`, unchanged).
- Otherwise set `status = DISPOSED`, `condition = DISPOSED`, `currentHolderEmployeeId = null`, keep photos/timeline/account rows, and answer `200 { data: { id, archived: true, status: 'DISPOSED' } }` (never 204).
- Audit action `asset.archive` (rename from `asset.dispose` only if nothing reads it — check `web` and `docs` first; otherwise keep the action name and note it).
- No row is ever `prisma.asset.delete()`d on this route. Deleting files is gone with it.
Tests: a fresh asset (no history) → 200 archived, row still exists, not in the default list, photos still on disk; an asset with history → same result; an active assignment → 409 unchanged; the cleanup screen still hard-deletes an archived asset (already covered, re-run it).

## 2. Employees: bulk status + bulk delete (backend)
`POST /employees/bulk/status` `{ ids: uuid[1..100], status: 'ACTIVE'|'LEFT'|'ON_LEAVE' }` →
`{ data: { updated: [fullName], skipped: [{ id, fullName, reason }] } }`.
`POST /employees/bulk/delete` `{ ids: uuid[1..100] }` → same shape with `deleted` / `skipped`.
- ADMIN / MANAGER only. An employee is **skipped** for delete when they hold an ACTIVE assignment (reason `holds active handovers — return them first`) or when any assignment/history row references them (`has handover history — set them to Left instead`). Never a 500, never a cascade.
- Status changes affect nothing else: it does not close their handovers, does not free their assets. Say so in the response? No — the UI explains it.
- One audit row per employee (`employee.bulkStatus`, `employee.bulkDelete`) plus a summary row.
Tests: 3 employees → Left in one call, one already Left is skipped as unchanged; delete refuses the one with an active handover and deletes the clean one; 101 ids → 400; empty → 400; a manager (not admin) can call both; a team leader is refused.

## 3. Employees UI: selection + bulk bar
In the employees page (PeoplePages.tsx):
- Row checkboxes + "select all on this page", the same pattern as the assignment list.
- Selection bar: `N selected` · **Set status: Active / Left / On leave** (a small menu) · **Delete** · Clear.
- Delete opens a confirm that states plainly: employees with handover history cannot be deleted — that's why "Left" exists — and shows what happened per row afterwards (deleted names, skipped names with reasons).
- Status change asks once: "This changes only their status. Their handovers stay as they are." with a confirm.
- After either action the selection clears and the list refreshes.

## 4. Labels: print on a label printer
Today `QrLabel.tsx` hardcodes `@page { size: A4; margin: 0 }`, so a 50×25 mm barcode printer stretches an A4 page.
- Add a **print mode** to the label screen(s) (`/assets/labels`, the asset detail label, the assignment sticker, the scan page's bulk print): **A4 sheet** (today) and **Single label / label printer**.
- In single mode render **one sticker per page**, at the exact size from the label settings (default 50 × 25 mm), and print CSS must emit `@page { size: <w>mm <h>mm; margin: 0 }` — the size must come from the settings, not be hardcoded. No sheet wrapper, no grid, no page counters.
- The choice is remembered like the other print settings (settings endpoint if it fits, otherwise localStorage — say which) and applies to the "Print" button immediately.
- Keep the A4 path byte-for-byte as it is: 3 per row, page chunking, no QR straddling a page.
DoD: a real print preview at 50×25 mm shows the sticker filling the page with the QR readable; A4 still produces one sheet per page.

## Cards
| Card | Owner | Files |
|---|---|---|
| **BE-17A** archive instead of delete | backend | `server/src/routes/assets.routes.js`, `server/tests/phase17.archive.test.js` |
| **BE-17B** employee bulk status/delete | backend | `server/src/routes/employees.routes.js`, `server/src/services/` (only if needed), `server/tests/phase17.employees.test.js` |
| **FE-17A** employee selection + bulk bar | frontend | `web/src/pages/PeoplePages.tsx` (employees page only), `web/src/api/hooks.ts`+`types.ts` (add-only), `web/src/locales/*/people.json` |
| **FE-17B** label-printer print mode | frontend | `web/src/components/QrLabel.tsx`, `web/src/pages/assets/AssetLabelsPage.tsx`, `web/src/pages/ScanPage.tsx`, `web/src/locales/*/assets.json` |
