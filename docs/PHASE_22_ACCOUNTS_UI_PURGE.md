# Phase 22 — Accounts: a table you can read, and cleaning accounts up

Owner's screenshot review (verbatim intent): *"the UI is ugly, the order of the table headers doesn't make sense, there are useless columns like created date, the width looks weird, the text is big. The filter box isn't organised well, redesign it. Most important: add the accounts section to the clean-up page so I can delete and clean data from there."*

What the screenshot proved:
- Columns today: **[ ] · Status · Kind · Identifier · Email · Password · Active · Created · Actions**.
- **Kind** carries an explanatory sentence ("Created automatically from the SIM number — nothing to enter") that wraps to five lines, forcing ~150px rows; every other cell floats in empty space.
- **Actions is clipped** — Delete renders as "De".
- **Status** wraps a name over three lines (`AHEMD / HAWASLI / A-000134`).
- **Password** takes 12% of the width for nine dots; **Created** is a column nobody reads.
- Count line reads `240 free · 2 assigned — Counted with every filter except Status`.

## 1. The table
Column order and content, end to end:
| # | Column | Content | Width |
|---|---|---|---|
| 1 | checkbox | select row / all on page | 40px |
| 2 | **Status** | `Free`, or `Assigned · <employee>` + code link — **one line, truncate** | 18% |
| 3 | **Kind** | short label only: `Gmail`, `Bitrix`, `WhatsApp` — never a sentence | 9% |
| 4 | **Identifier** | the account id (number/email) in `.code`, LTR always | 20% |
| 5 | **Email** | the address, or `—` | 18% |
| 6 | **Password** | `••••••••` + the reveal eye for IT roles only | 8% |
| 7 | **Active** | pill | 7% |
| 8 | **Actions** | edit + delete, **right-aligned, fixed 90px, never clipped** | 90px |

- **Drop the Created column** from the table entirely (it stays in the API, it just is not a column).
- **Uniform row height**: every cell `whitespace-nowrap` with `truncate` + `title`; the table never grows a row taller than ~52px. If the Kind description is worth keeping, it goes in the form and in a `title` on the cell — not in the table.
- **The long Kind description moves to the edit/create form** as helper text, and stays out of the list.
- Table must fit at 1280 without horizontal scroll, and scroll **inside** `TableWrap` (never the page) below that.
- Count line stays but shortens to `240 free · 2 assigned`, with the "counted with every filter except Status" note as a `title` tooltip on the count, not a sentence in the page.

## 2. The filter panel
Rebuild in the same pattern as assignments/employees (header strip, groups, chips) but tighter — five controls, not eight:
- Header strip: `FILTERS` · count chip · `Clear all` (only when active).
- Row 1 (*What*): Search (spans 2) · Kind · Active.
- Row 2 (*Who*): Status (Any/Free/Assigned) · Employee · Room.
- Row 3 (*Flags*): Subcategory · WhatsApp backup.
- Chips under the panel; `Clear all` empties the URL.
- Every control labelled, same height, no half-rows; nothing wraps at 1024.

## 3. Accounts in the clean-up screen (the priority)
`POST /admin/purge/preview` and `/apply` gain `entity: "accounts"`:
- Candidate rows: accounts that are **not** currently assigned and **not** referenced by any handover history; filters `kind`, `isActive`, and `olderThan`.
- An assigned account is `blocked` with the holder's name; a history-referenced one is blocked with "used in a handover — set it inactive instead". Never deleted.
- `keep` works as it does for the other entities (nothing to keep here beyond the existing shape — accounts have no department/room, so `keep` may be rejected for this entity with a clear message; say which you did).
- The typed `DELETE` confirmation and the audit rows stay identical to the other entities.
- The UI gains an **Accounts** tab next to Assignments/Assets, with preview counts, the blocked list with reasons, and the same typed gate.

## Cards
| Card | Scope |
|---|---|
| **BE-22A** accounts purge | `server/src/routes/admin.routes.js`, `server/tests/phase22.purge-accounts.test.js` |
| **FE-22A** table + filter panel | `web/src/pages/AccountsPage.tsx`, `web/src/locales/*/accounts.json` |
| **FE-22B** Accounts tab in clean-up | `web/src/pages/settings/PurgePage.tsx`, `web/src/locales/*/bulk.json` |
