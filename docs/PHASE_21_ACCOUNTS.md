# Phase 21 — The accounts page: see what is free, filter it, act on many

Owner: *"so much messy stuff in the accounts page, there is no enough filtering and bulk edit on it, I would like to know which account is assigned and free as we did for the asset page."*

Facts today (checked in the code, not guessed):
- `GET /accounts` already takes `q, kind, identifier, isActive, isWhatsAppBackup, inUse, backupInUse, sort, order, page` — `inUse` is exactly free-vs-assigned.
- The row already returns `currentAssignment {id, assignmentCode, status}` and `asset {id, code, name}`, but **not the employee**, and the screen shows none of it.
- The UI exposes only three filters (search, kind, active) and has **no bulk actions at all**.
- Passwords stay IT-only: any new column or bulk action must not surface `passwordEnc` or add a way to read it.

## 1. Backend
**Row shape** — add `currentAssignment.employee { id, fullName }` and `currentAssignment.assignedAt`, keeping everything else. No password material, ever.

**Filters** — add to `GET /accounts`:
- `employeeId` — accounts currently held by that employee.
- `roomId` — accounts held by an employee in that room (seat rule is irrelevant here: accounts follow the employee).
- `subcategory` — exact match, case-insensitive.
- `assigned` — `free` | `assigned`, an explicit alias over `inUse` (keep `inUse` working; do not remove it).
All compose with the existing filters, sort, pagination and `meta.total`.

**Bulk** — three endpoints, ADMIN/MANAGER only, 1..100 uuids, per-id results `{ updated|deleted: [], skipped: [{id, identifier, reason}] }`:
- `POST /accounts/bulk/active { ids, isActive: boolean }` — flip the flag; already in that state → skipped `unchanged`.
- `POST /accounts/bulk/backup { ids, isWhatsAppBackup: boolean }` — same shape; only meaningful for GMAIL kind, anything else skipped `not an email account`.
- `POST /accounts/bulk/delete { ids }` — refuse an account that is **currently assigned** (`reason: "assigned to <employee> — return the handover first"`) and refuse one referenced by any phone handover history (`reason: "used in a handover — set it inactive instead"`). Never cascade.
Each writes one audit row per account plus a summary row.

## 2. The page
- **Status column** (mirrors the assets page): a badge — **Free** (muted) or **Assigned** (brand) — and, when assigned, the employee name plus the assignment code linking to `/assignments/:id`. Column sorts by `inUse`.
- **Filter panel** in the same visual language as the assignments/employees panels (header strip with count + Clear all, groups, removable chips):
  - *What*: search (identifier/email/subcategory), Kind, Subcategory.
  - *Who*: Status (Any / Free / Assigned), Employee, Room.
  - *Flags*: Active only / Inactive only; WhatsApp backup yes/no.
- **Selection + bulk bar**: row checkboxes and select-all-on-page, then `N selected` · **Set active** · **Set inactive** · **Mark as WhatsApp backup** · **Unmark** · **Delete** · Clear. Delete asks once and reports per-row outcomes with the server's reasons.
- Filters, sort, order and page stay in the URL (Phase 18 rules). Every new string in en/tr/ar. A free/assigned count summary above the table: "12 free · 8 assigned".

## Cards
| Card | Scope |
|---|---|
| **BE-21A** row shape, filters, three bulk endpoints | `server/src/routes/accounts.routes.js`, `server/tests/phase21.accounts.test.js` |
| **FE-21A** status column, filter panel, bulk bar | `web/src/pages/AccountsPage.tsx`, `web/src/api/hooks.ts`+`types.ts`, `web/src/locales/*/accounts.json` (create if absent) |
