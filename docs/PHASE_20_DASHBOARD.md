# Phase 20 — A dashboard that tells you what to do

Owner: *"there is no big difference in the dashboard page, even the things you added lately ain't working like the poor/damaged and WhatsApp backups … focus on that page, improve it, make it useful since you know the whole story."*

What is actually wrong today (measured, not guessed):
- `GET /attention` works — it returned `staleBackups: 1` (Sofia, backup 2026-05-17) and `poorCondition: 1` (ADP-000003). The logic is fine; the **presentation is inert**.
- Every group is capped at 5 items with no "see all", and each item links to an **unfiltered** list, so the row does not answer "which ones?".
- Nothing else on the page is operational: 5 counters, a scanner, and the panel.

Owner decision: a "needs attention" row **takes you to the right filtered list**. No inline actions on the dashboard.

## 1. One request for the whole page — `GET /dashboard/summary`
ADMIN / MANAGER / TEAM_LEADER / CALL_CENTER_MANAGER, scoped exactly like `GET /attention` (assignment scope for handovers, asset scope for assets).

```jsonc
{
  "asOf": "2026-12-11T20:40:00.000Z",
  "counts": { "assets": 0, "available": 0, "assigned": 0, "employees": 0, "activeAssignments": 0, "phones": 0, "accounts": 0 },
  "attention": {
    "overdueReturns": { "count": 0, "items": [], "seeAllHref": "/assignments?status=ACTIVE&overdue=1" },
    "staleBackups":   { "count": 0, "items": [], "seeAllHref": "/assignments?status=ACTIVE&waBackupStale=1" },
    "unreturnedOpen": { "count": 0, "items": [], "seeAllHref": "/assignments?status=RETURNED&unreturned=1" },
    "poorCondition":  { "count": 0, "items": [], "seeAllHref": "/assets?conditionIn=POOR,DAMAGED" },
    "missingPhotos":  { "count": 0, "items": [], "seeAllHref": "/assets?missingPhoto=1" }
  },
  "backups": {
    "total": 0, "stale": 0,
    "rows": [ { "assignmentId": "", "assignmentCode": "A-900001", "employee": "Sofia Petrova", "room": "TR1",
                "phoneNumber": "905369700889", "lastBackupAt": "2026-05-17T00:00:00.000Z", "daysSince": 208,
                "gbUsed": 12, "gbTotal": 15, "chatsNormal": 1200, "chatsArchived": 340,
                "href": "/assignments/<id>" } ]
  },
  "byRoom": [ { "roomId": "", "code": "TR1", "teamType": "CALLCENTER", "employees": 0, "assets": 0, "assigned": 0, "phones": 0 } ],
  "byDepartment": [ { "departmentId": "", "name": "Call Center", "employees": 0, "activeAssignments": 0 } ],
  "conditions": [ { "condition": "GOOD", "count": 0 } ],
  "health": { "poorDamaged": 0, "missingPhotos": 0, "disposed": 0, "staleBackups": 0 },
  "activity": [ { "id": "", "at": "2026-12-11T20:30:00.000Z", "actor": "nour.awshar", "action": "asset.update",
                  "entity": "Asset", "entityId": "", "summary": "ADP-000003", "href": "/assets/<id>" } ]
}
```
- `backups.rows` — every ACTIVE phone assignment that carries a WhatsApp number, worst first, limit 20; `daysSince` is whole days.
- `byRoom` — every room in scope with its employees, assets, assigned assets and phones.
- `conditions` — asset counts per condition in scope (all conditions present, zero included).
- `activity` — last 10 audit rows in scope, newest first, with `actor` username.
- `attention.*.href` on each item must already carry the same filters as `seeAllHref`.
- One transaction or parallel `Promise.all`; no N+1. Must answer in well under a second on 500 assets.

## 2. The list filters those links land on
- `GET /assignments`: `overdue=1` (ACTIVE and `expectedReturnAt` < today), `waBackupStale=1` (ACTIVE phone with a WhatsApp number and `wa1BackupDate` null or older than 7 days), `unreturned=1` (RETURNED with at least one OPEN item). All three compose with the existing filters and the room scope.
- `GET /assets`: `conditionIn=POOR,DAMAGED` (comma list, validated) and `missingPhoto=1` (ASSIGNED with no photos at all).
- Every new filter must be reflected in the list response meta only through normal filtering — no new response shape.

## 3. The page
Blocks, top to bottom:
1. **Action bar** — Assign phone · Assign asset · Scan · Print labels · Backup. Permission-gated exactly like the sidebar entries; Backup is ADMIN only.
2. **Needs attention** — five cards in a grid. Each: icon, count as the headline, a one-line worst example ("A-900001 · Sofia Petrova · last backup 208 days ago"), and **See all N →** to `seeAllHref`. A card with 0 is a quiet "Nothing here" and needs no link. Rows inside a card link to `item.href`.
3. **WhatsApp backups** — a table of `backups.rows`: employee, room, number, last backup, days since (red ≥7, amber 4–6, normal <4), GB used of total. A caption: "N of M phones are backed up within 7 days". Row links to the assignment.
4. **Inventory by room** — compact table: room, employees, assets, assigned, phones. Zero-count rooms still listed.
5. **Recent activity** — last 10 audit events: time ("3 hours ago"), actor, action, target, linking to the entity.
6. Keep the scanner, but move it below the blocks, collapsed to one row on small screens.

Rules: every number comes from `summary`; no client-side counting of fetched pages. All strings en/tr/ar. Empty dashboard (fresh install) must look intentional, not broken. Numbers use `tabular-nums`; Arabic keeps codes LTR.

## Cards
| Card | Scope |
|---|---|
| **BE-20A** `/dashboard/summary` | `server/src/routes/dashboard.routes.js` (new), mount in `app.js`, `server/tests/phase20.dashboard.test.js` |
| **BE-20B** list filters behind the links | `server/src/routes/assignments.routes.js`, `server/src/routes/assets.routes.js`, `server/tests/phase20.filters.test.js` |
| **FE-20A** the page | `web/src/pages/DashboardPage.tsx`, `web/src/components/AttentionPanel.tsx`, `web/src/api/hooks.ts`+`types.ts`, `web/src/locales/*/dashboard.json` |
| **FE-20B** the lists accept the links | `web/src/pages/assets/AssetListPage.tsx`, `web/src/pages/PeoplePages.tsx` (AssignmentsPage only), `web/src/locales/*/assets.json`, `assignments.json` — show the incoming filter as a chip and as a visible control state |
