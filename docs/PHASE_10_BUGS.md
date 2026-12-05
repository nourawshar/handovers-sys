# Phase 10 — owner bug report (2026-11-23, after Phase 9)

Repo `/opt/data/handovers-sys`. Dev API `:4000` + web `:5173` on `handovers_dev` (Postgres on `localhost:5432`). Do NOT restart them; they are shared.
Backend tests: own database (`createdb p10_<you>`), `DATABASE_URL=... npx prisma migrate deploy && npm run seed`, own port
(`DATABASE_URL=... LOGIN_RATE_LIMIT=1000 PORT=<yours> node src/server.js`), `BASE_URL=http://localhost:<yours> node --test tests/<yours>.test.js`.
Existing suite must stay green (see docs/PHASE_9_REQUESTS.md list + phase9.*.test.js). Never commit. Logins: `admin / Admin#12345`.

Root causes already established by the coach (do not re-investigate, fix):
- **R1** `AssetFormPage.tsx` injects a FAKE room option `{value:'IT', label:'IT'}` when no room with code `IT` exists. It sends the string `IT` as a UUID → 400 → the UI only said "Request failed (400)".
- **R2** `PeoplePages.tsx:25` calls `useEmployees({pageSize:200})`; `/employees` caps pageSize at 100 → 400 → the Employee filter combobox has **zero options**, so typing does nothing.
- **R3** the handover writes one ASSIGNED timeline entry for the primary asset and then one more per bundled item with the SAME snapshot (`assignment.service.js` ~L536-546), so a phone + cable + adapter + Bitrix shows 4 identical rows.
- **R4** Bitrix is checked by `assertAccountFree` (server) but the WhatsApp **backup email** (`wa1BackupEmail`/`wa2BackupEmail`) is never checked, and both dropdowns list accounts already bound to another ACTIVE assignment.

## C1. One error surface for the whole app
Today every failed mutation shows the raw `Request failed (400)`. Build:
- `web/src/api/client.ts`: parse the server envelope `{error:{code,message,details:[{path,message}]}}` into `ApiError` with `fieldErrors: Record<string,string>` (details mapped by `path`, dotted paths kept) and a human `message`. Map by code: `VALIDATION_ERROR` → "Check the highlighted fields", `CONFLICT` → server message as-is, `NOT_FOUND` → server message, `FORBIDDEN` → "You don't have permission for this action", `UNAUTHORIZED` → "Your session expired, sign in again", network/`TypeError` → "The server did not answer. Is the API running?".
- New `web/src/components/ApiErrorBanner.tsx`: renders `error.message` plus, when present, the field details as a small list; dismissible; `role="alert"`. One component used by every form.
- Apply it and map `fieldErrors` onto the matching form fields (`setError`) in: `AssetFormPage`, `EmployeesPage`, `UsersSettingsPage`, `CategoriesSettingsPage`, `LoginPage`, `PeoplePages` (all modals), `ReturnPage` (submit error), and both assignment wizards. No mutation may fail silently: every `mutate` gets an `onError` that shows the banner.
- Server side: make sure the 400 for a bad `roomId` names the reason. In `assets.routes.js`-style zod schemas a non-UUID id gives "Invalid uuid" — acceptable, but add a `refine`/`superRefine` check in the asset create/update route that a provided `roomId` exists (404/400 "Room not found") so the message is understandable. (If `assets.routes.js` is out of your file list, note it — the coach will add it to BE-1.)

## C2. Asset form: real rooms only
`AssetFormPage.tsx`: delete the `hasItRoom` fallback and the fake option. The dropdown lists exactly `GET /rooms` (plus "— None —"). If the rooms list is empty or errored, show an inline message with a link to Settings → Rooms instead of an empty picker. Also make "Location / room" optional-but-explicit (it already is) and keep the value when editing.

## C3. Assignments list: the Employee filter must work
Fix the pageSize 200 call (use 100 today) **and** make the three employee pickers (`AssignmentsPage`, both wizards) behave with many employees: `SearchableSelect` gains an optional `onSearch?: (q: string) => void` (debounced 250 ms, called with the typed text) so the parent can pass `q` to `useEmployees`; keep client-side filtering as the default so nothing else changes. Backend: raise the `/employees` pageSize cap from 100 to 500 (cap only, no other change) so a plain 200 also works.

## C4. Timeline: one row per event
`AssignmentDetailPage.tsx`: group timeline entries that share `eventType` + `createdAt` (same second) into ONE row: the row shows the event once, then "· PHN-000005, CBL-000003, ADP-000004, Bitrix sofia@..." listing the assets of the grouped entries. Details of the primary entry are used for the body. Grouping must not hide genuinely different events (different type or second). Also check the ASSET timeline (`AssetDetailPage`/`AssignmentTimelineEntry` list) for the duplicate RETURNED rows the owner saw and group the same way if they share type+second; if the duplicates are written twice, report it (BE-1 will fix the write).

## C5. Assignment wizard: the employee already has a department and a room
`WorkIdentityFields.tsx` + both wizards:
- On employee select, prefill department AND room from the employee record (`employee.departmentTeam`, `employee.room`) and show them read-only as "Department: Call Center · Room: TR1 (from the employee record)" with a small "change" link that reveals the existing pickers. Default = locked to the employee's own data.
- The **work identity** block (seat name) is shown only when the employee's own department is the Call Center department (name `Call Center`, `isCallCenter:true` — use the flag the API exposes, not a chosen value). Basing it on a dropdown the operator can change is what broke the logic (a Call Center employee could be assigned under an IT department and skip the seat name).
- If the operator unlocks and changes the department/room, the work-identity block follows the NEW department (still only for call center) and the request sends the overridden values. Otherwise the wizard sends no department/room override at all.
- Both wizards send what the API expects: verify against `POST /assignments/phone` and `/assignments/generic` and do not send `workIdentityId`-like empty strings.
- Server: if the employee's department is call center and no `workIdentity` is supplied, the request must fail with a clear 400 ("This employee is in the Call Center — a seat name is required"), not silently create a real-name identity. (BE-1 owns that file.)

## C6. Only free accounts in the account pickers
`PhoneAssignPage.tsx`: the Bitrix picker and the backup-email picker list only accounts that are not bound to another ACTIVE assignment (`GET /accounts` already returns the binding; filter `!currentAssignment` / use `status=free` if BE-1 adds it). Each option shows the identifier and, when taken, is hidden. The unborn-account hint stays ("Not in the list? Add the email on the Accounts page first"). Behind the UI, BE-1 adds the server check for the backup email and a conflict message naming the other assignment code.

## C7. Return form must mirror the delivery
`ReturnPage.tsx`:
- Render the SIM 2 / second WhatsApp block **only when the handover actually had a second SIM or a second WhatsApp** (`returnState.phone` has `sim2Number`/`wa2*` values). Same for the Bitrix/charger pickers: keep them (they are compared) but when the handover had no value, show a disabled "not handed over" row instead of an editable picker.
- Phone items (cable, adapter) get a **condition at return** select exactly like the generic return does, and the form sends `itemConditions` for every item whose condition differs (`buildReturnPayload` already accepts them — pass them).
- When nothing changed, the request keeps omitting the empty keys (server copies from the handover).

## C8. Accessories picker position (generic wizard)
`GenericAssignPage.tsx`: the accessories block moves ABOVE the item details/list (right under the category/asset choice), and stays visible while the items list grows; keep the per-item condition selects and the chips. Same for the phone wizard's accessory step if it repeats the pattern.

## C9. Assignment creation: no double-booking, clear refusal
`assignment.service.js`:
- `assertBackupEmailFree`: the chosen `wa1BackupEmail`/`wa2BackupEmail` must not be a backup email of another ACTIVE assignment; conflict message `Backup email "<email>" is already used by assignment A-0000xx`.
- Re-check Bitrix/WhatsApp numbers inside the same transaction (they are asserted before; keep both).
- Return `409 CONFLICT` with `details:[{path:'bitrixAccountId'|'wa1BackupEmail', message, assignmentCode}]` so the UI can highlight the field.
- Seat-name rule from C5.

## Cards
| Card | Owner | Files (exclusive) | Depends on |
|---|---|---|---|
| BE-1 | backend | `server/src/services/assignment.service.js`, `server/src/routes/employees.routes.js`, `server/src/routes/assets.routes.js`, new `server/tests/phase10.test.js` | — |
| FE-A | frontend | `web/src/pages/assignments/WorkIdentityFields.tsx`, `web/src/pages/assignments/GenericAssignPage.tsx`, `web/src/pages/phones/assign/PhoneAssignPage.tsx` | BE-1 (soft) |
| FE-B | frontend | `web/src/pages/assignments/ReturnPage.tsx` | — |
| FE-C | frontend | `web/src/api/client.ts`, new `web/src/components/ApiErrorBanner.tsx`, new `web/src/components/SearchableSelect*` changes inside `web/src/components/ui/index.tsx` (SearchableSelect only), `web/src/pages/assets/AssetFormPage.tsx`, `web/src/pages/PeoplePages.tsx`, `web/src/pages/assignments/AssignmentDetailPage.tsx`, `web/src/pages/EmployeesPage.tsx`, `web/src/pages/settings/UsersSettingsPage.tsx`, `web/src/pages/settings/CategoriesSettingsPage.tsx`, `web/src/pages/LoginPage.tsx` | — |
DoD: build/tests green + proof in the summary (curl for backend, what was clicked for frontend).
