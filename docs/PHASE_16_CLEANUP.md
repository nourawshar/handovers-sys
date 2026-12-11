# Phase 16 — Cleaning up real data: filters, bulk return, keep-list purge

Repo `/opt/data/handovers-sys`. Dev API `:4000`, web `:5173`, DB `handovers_dev` — do NOT restart them.
Backend tests: own DB + own port (docs/PHASE_10_BUGS.md). Never commit. Logins `admin / Admin#12345`.
All UI strings in **en / tr / ar** (docs/PHASE_13_I18N.md). Reuse existing namespaces: `assignments` for the list, `bulk` for the cleanup screen.

## Owner decisions (fixed)
- An ACTIVE assignment is **never deleted in place**. It is **returned** first (assets go back to AVAILABLE, accounts unbind, the record stays) and can then be purged. No force-delete anywhere.
- The assignment list gets **Room** and **Department** filters plus **row selection → "Return N assignments"**.
- The cleanup screen gets **two modes**: *delete what matches the filters* (today's behaviour) and *keep only what I pick* (delete everything else).

## 1. Assignment list filters (backend)
`GET /assignments` already accepts `employeeId`, `workIdentityId`, `roomId`, `type`, `status`, `q`, `assignedFrom`, `assignedTo`, `sort`, `order`.
Add: `departmentTeamId` (the employee's own department) and `assignedBefore` (ISO date, the `expectedReturnAt`-independent twin of `assignedFrom` is not needed — `assignedFrom/To` already filter `assignedAt`).
`roomId` must keep the existing seat-else-employee rule (`assignmentRoomWhere`), so filtering by TR1 finds the seats in TR1 AND the people whose room is TR1.
Also return the department on each row so the UI can show/filter it without a second request: `employee.departmentTeam` is already selected for the detail; add the two fields (`department: {id,name}`) to the list select.

## 2. Bulk return (backend)
`POST /assignments/bulk/return` body `{ ids: uuid[1..100], returnCondition?: AssetCondition }` →
`{ data: { returned: [codes], skipped: [{ id, code, reason }] } }`.
- ADMIN / MANAGER / TEAM_LEADER (their room only — an id outside the caller's scope is `skipped` with reason `forbidden`, never a 500).
- Each ACTIVE assignment goes through the **existing** return service with the defaults the UI uses when nothing is chosen: `returnCondition` = the asset's current condition (so `condition` stays "unchanged"), every item returned as it was, no notes. Do NOT reimplement the return logic — call it per id and collect the result.
- A non-ACTIVE id → `skipped` with `reason: 'not active'`. A failure on one id must not abort the rest.
- One audit row per assignment (action `assignment.bulkReturn`) and one summary row with the ids and counts.
Tests: three ACTIVE returned at once (assets AVAILABLE, items returned, accounts unbound); a RETURNED id skipped with reason; an id from another room skipped for a team leader; 101 ids → 400; an empty list → 400.

## 3. Purge: keep-list mode (backend)
Extend `POST /admin/purge/preview` and `/apply` with an optional `keep` block:
```jsonc
{ "entity": "assignments", "filter": { "status": ["RETURNED","CLOSED"], "olderThan": "..." },
  "keep": { "departmentTeamIds": [], "roomIds": [], "employeeIds": [] } }
```
With `keep` present, a candidate row is **protected** when its employee belongs to one of those departments, sits in one of those rooms (seat-else-employee), or is one of those employees. Protected rows appear in a separate `kept` list with the reason (`kept by department "HR"`), never in `blocked`, and are never deleted.
`preview` answers `{ willDelete, blocked[], kept[], sample[] }`; `apply` deletes only what the preview would delete, with the same typed `DELETE` confirmation.
Also answer `activeCandidates` — how many ACTIVE assignments match the filters — with a hint key so the UI can say "N active handovers can't be deleted here; return them first" and link to the list.
Tests: keep a department → its assignments are `kept` and survive apply; keep a room → same; keep an employee → same; no `keep` → behaviour unchanged; `activeCandidates` counts the ACTIVE rows matching the filters; apply still refuses a wrong confirmation word.

## 4. Assignment list UI
- Filters: **Room** and **Department** selects next to Employee (populated from `/rooms` and `/departments`), a "Clear filters" that resets them all, and the count of active filters.
- Row checkboxes + a header "select all on this page"; a selection bar appears above the table: `N selected` · **Return N assignments** · Clear.
- **Return N assignments** opens a small dialog: an optional "condition at return" select defaulting to *keep the current condition*, a plain sentence "This closes N handovers, puts their assets back in inventory and keeps the record", and a confirm. After it runs, show a result panel: returned codes, skipped rows with their reasons, and a "Refresh" that re-runs the list.
- Selection clears after a successful return or when the filters change.
- Only ACTIVE rows can be selected for return; selecting a returned row shows it disabled with a hint. (Simpler alternative if the table makes that awkward: allow selecting anything, and let the server skip the non-active ones — but say which you did.)

## 5. Cleanup screen UI
- A mode switch at the top: **Delete what matches the filters** / **Keep only what I pick**.
- In keep mode: multi-selects for Departments, Rooms and Employees ("everything else in the selected statuses and date range is deleted"), and the preview splits into two columns — **will be deleted** (count + sample) and **kept** (count + the reasons, e.g. `12 kept by department "HR"`).
- In both modes: the ACTIVE hint from `activeCandidates` with a link to the assignment list filtered to ACTIVE, the blocked list, and the typed DELETE box (unchanged).
- After applying: deleted / blocked / kept counts.

## Cards
| Card | Owner | Files |
|---|---|---|
| **BE-16A** filters + bulk return | backend | `server/src/routes/assignments.routes.js`, `server/src/services/assignment.service.js` (only if a helper is needed), NEW `server/tests/phase16.bulkreturn.test.js` |
| **BE-16B** purge keep-list | backend | `server/src/routes/admin.routes.js`, NEW `server/tests/phase16.purge.test.js` |
| **FE-16A** list filters + selection + bulk return | frontend | `web/src/pages/PeoplePages.tsx` (AssignmentsPage only), `web/src/api/hooks.ts`+`types.ts` (add-only), `web/src/locales/*/assignments.json` |
| **FE-16B** cleanup keep mode | frontend | `web/src/pages/settings/PurgePage.tsx`, `web/src/api/hooks.ts`+`types.ts` (add-only), `web/src/locales/*/bulk.json` |
DoD per card: build/tests green, verified in the running app, three languages for UI cards.
