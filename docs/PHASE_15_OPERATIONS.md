# Phase 15 — Operations: translated errors, bulk edit, safe purge, global search, attention panel

Repo `/opt/data/handovers-sys`. Dev API `:4000`, web `:5173`, DB `handovers_dev` — do NOT restart them.
Backend tests: own DB + own port (docs/PHASE_10_BUGS.md). Never commit. Logins `admin / Admin#12345`.
Every new UI string in **en / tr / ar** (see docs/PHASE_13_I18N.md for tone rules). New namespaces only: `bulk`, `search`, `attention`, `errors` — do not add to `common` from more than one card.

## 1. Translated server errors
The server keeps sending a human English `message` (logs, curl, old clients) **and** gains a translatable identity:
```json
{ "error": { "code": "CONFLICT", "message": "Backup email \"x@y\" is already used by assignment A-000012",
             "key": "backupEmailInUse", "params": { "email": "x@y", "assignmentCode": "A-000012" } } }
```
- `server/src/lib/errors.js` (extend the existing AppError): `conflict(msg, details, { key, params })` etc. keep working; add an optional 4th/3rd argument carrying `{ key, params }`. The error middleware copies `key`/`params` into the envelope and into `details[]` entries when they are per-field.
- `server/src/lib/errorKeys.js` (new): the registry — every key used anywhere, with its English default, so nothing is a string literal twice.
- Convert the messages staff actually meet, in this order: auth (bad credentials, session expired, forbidden), assets (not found, room not found, duplicate IMEI/serial, category in use), assignments (not active, already returned, seat name required), accounts (identifier in use, backup email in use, WhatsApp number in use), returns (not returnable, unreturned resolve), scan (nothing matches), settings/label validation, backup/import (wrong passphrase, bad file, row errors). Do not try to convert all ~200 strings — the registry grows as messages are touched; leave the rest as they are (they fall back to English).
- Test: one test per converted family asserting `key` and `params` are present and `message` is unchanged.

## 2. Bulk edit on assets
- `PATCH /assets/bulk` (ADMIN/MANAGER as today's asset write) body `{ ids: uuid[1..200], patch: { roomId?, condition?, status?, categoryId?, notes? } }` → `{ updated: n, skipped: [{ id, reason }] }`. Rules: a field absent = untouched; `roomId: null` clears the room; status change to ASSIGNED is refused (assignments own that); a category change is refused when the asset has custom values that the new category does not define (report which assets); every change writes the usual asset UPDATED timeline entry + one audit row with the ids.
- UI: the asset list's selection bar (already exists for printing) gains **Edit N assets** → a small modal with Room / Condition / Status (each with "leave unchanged") and a confirm that lists the count. Selection clears after saving; the list refreshes.

## 3. Safe purge of old data
- `POST /admin/purge/preview` `{ entity: 'assignments'|'assets', filter }` → `{ willDelete: n, blocked: [{ id, label, reason }], sample: [...10 labels] }`.
  - assignments filter: `{ status?: ['RETURNED','CLOSED'], olderThan?: ISO date, roomId?, departmentTeamId? }` — **ACTIVE/DRAFT assignments are never deletable** and are reported as blocked.
  - assets filter: `{ status?: ['AVAILABLE','DISPOSED'], categoryId?, olderThan?, neverAssigned?: true }` — an asset with an ACTIVE assignment is blocked; an asset referenced by a kept return record is blocked (report why).
- `POST /admin/purge/apply` `{ entity, filter, confirm: 'DELETE' }` → performs it in one transaction, writes one audit row with the filter and the count, returns `{ deleted, blocked }`. `confirm` must be exactly `DELETE` (400 otherwise). Refuse when `willDelete` changed since the preview is not detectable — instead re-evaluate and return the real count with the result.
- UI: Settings → **Clean up old data** (ADMIN). Pick entity, filters, press Preview: big red summary ("This deletes 214 assignments"), the blocked list with reasons, and a required typed word DELETE. Above the button: "Make a backup first" with a link to Settings → Backup. No bulk delete anywhere else.

## 4. Global search
- `GET /search?q=<1..100>` → `{ data: { assets:[{id,code,name,label,href}], employees:[...], assignments:[...], accounts:[...] } }`, at most 5 per type, same room scope as the detail routes (a team leader sees only their room). Match: asset code/name/serial/IMEI, employee full name/phone/email, assignment code, account identifier/email. Order by exact-prefix first, then alphabetical.
- UI: a command palette on **Ctrl/⌘+K** and a search button in the header: input, debounced 200 ms, grouped results with type badges and keyboard navigation (↑↓ Enter Esc), each row navigates to `href`. Works in RTL. Empty state explains what can be typed.

## 5. Attention panel
- `GET /attention` → `{ data: { overdueReturns:{count,items:[…5]}, staleBackups:{count,items}, unreturnedOpen:{count,items}, poorCondition:{count,items}, missingPhotos:{count,items} }, generatedAt }`.
  - overdueReturns: ACTIVE assignments whose `expectedReturnAt` < today.
  - staleBackups: ACTIVE phone assignments whose `wa1BackupDate` is older than 7 days or null while a WhatsApp number exists.
  - unreturnedOpen: items still OPEN from returned assignments (reuse `getUnreturned`).
  - poorCondition: assets in POOR/DAMAGED not DISPOSED.
  - missingPhotos: assets in ASSIGNED status with zero photos.
  Each item: `{ id, label, href, meta }`. Room scope applies.
- UI: a **Needs attention** block at the top of the dashboard (above the counters and the scanner): five compact cards with the count, one line of "worst first" detail, and a link. Zero count → a quiet "All clear" line, not five empty cards.

## Cards
| Card | Owner | Files |
|---|---|---|
| **BE-E** errors | backend | `server/src/lib/errors.js`, NEW `server/src/lib/errorKeys.js`, `server/src/middleware/error.js`, the route/service files it converts (list them in the summary), NEW `server/tests/phase15.errors.test.js` |
| **BE-A** bulk + purge | backend | NEW `server/src/routes/admin.routes.js`, `server/src/routes/assets.routes.js` (bulk route), `server/src/app.js`, NEW `server/tests/phase15.bulk.test.js` |
| **BE-W** search + attention | backend | NEW `server/src/routes/search.routes.js`, NEW `server/src/routes/attention.routes.js`, `server/src/app.js`, NEW `server/tests/phase15.search.test.js` |
| **FE-E** errors | frontend | `web/src/api/client.ts`, `web/src/components/ApiErrorBanner.tsx`, `web/src/locales/*/errors.json`, call sites that render `err.message` (grep them) |
| **FE-A** bulk + purge | frontend | `web/src/pages/assets/AssetListPage.tsx`, NEW `web/src/components/BulkEditDialog.tsx`, NEW `web/src/pages/settings/PurgePage.tsx`, `web/src/App.tsx`, `web/src/components/layout/AppLayout.tsx`, `web/src/api/hooks.ts`+`types.ts` (add-only), `web/src/locales/*/bulk.json` |
| **FE-W1** search | frontend | NEW `web/src/components/CommandPalette.tsx`, `web/src/components/layout/AppLayout.tsx`, `web/src/api/hooks.ts` (add-only), `web/src/locales/*/search.json` |
| **FE-W2** attention | frontend | NEW `web/src/components/AttentionPanel.tsx`, `web/src/pages/DashboardPage.tsx`, `web/src/api/hooks.ts` (add-only), `web/src/locales/*/attention.json` |
AppLayout is touched by FE-A (nav entry for the purge page) and FE-W1 (search button) — FE-W1 runs **after** FE-A so the file is edited once.
DoD per card: build/tests green, verified in the running app, all three languages for UI cards.
