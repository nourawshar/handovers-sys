# Phase 18 — A filtered list must survive the trip to a detail page

Owner's report: *"in the assets page when I filter according to a specific category, if I clicked on an asset then used the back arrow to go back, the filters get reset and I need to apply the filter again … fix to retrieve the same filter and filtered result before clicking on a specific asset, so when we get back from there we stay in the same page and line order and same result."*

Root cause: filters live in component `useState`. Navigating to a detail page unmounts the list, so the state dies; the URL only ever carried a couple of keys.

The shared hook is already written and committed: **`web/src/hooks/listUrlState.ts`**
- `useListUrlState(keys)` → `{ get(key), set(patch, {replace}), clear({keep}), active, dirty }`
- `useDebouncedValue(value, ms)` for search boxes
- `useScrollRestore(key)` — puts the user back at the same scroll position
- `useBackToList(fallback)` — history back when there is history, else the list route

Rules for every list:
- **One source of truth = the URL.** Delete the duplicate `useState` for every filter, sort key, order and page. If a filter is not in the URL, this bug is not fixed.
- Empty values are **not** written to the URL (a clean list keeps a clean URL).
- Changing any filter except `page` resets `page` to 1 (deliberately), in the same `set` call.
- Text search: keep the input's own state for typing, write to the URL through `useDebouncedValue` (≤400 ms), and do not lose the caret.
- Call `useScrollRestore(location.pathname)` once per list page.
- The URL keys must match what the API already accepts (`q`, `categoryId`, `status`, `condition`, `roomId`, `holderId`, `employeeId`, `departmentTeamId`, `sort`, `order`, `page`, `pageSize`), so the page can call the API straight from the URL.

Acceptance for every list (test it, do not assume):
1. Filter → open a row → press the browser Back arrow → the same rows, the same order, the same page number, the same filter chips/inputs.
2. Copy the URL into a new tab → the same filtered result.
3. Reload (F5) while filtered → unchanged.
4. Clear filters → URL has no filter keys and the list is the default.
5. Arabic: filters and badges read correctly right-to-left.

## Cards
| Card | Scope | Files |
|---|---|---|
| **FE-18A** assets + phones + label picker | the reported bug | `pages/assets/AssetListPage.tsx`, `pages/phones/**`, `pages/assets/AssetLabelsPage.tsx`, `locales/*/assets.json` |
| **FE-18B** employees, accounts, logs, users, reports | same treatment | `pages/EmployeesPage.tsx`, `pages/AccountsPage.tsx`, `pages/settings/LogsPage.tsx`, `pages/settings/UsersSettingsPage.tsx`, `pages/reports/**`, `locales/*/people.json`, `locales/*/settings.json`, `locales/*/reports.json` |
| **FE-18C** detail pages go back properly | keeps the filter when leaving | `pages/assets/AssetDetailPage.tsx`, `pages/EmployeeDetailPage.tsx`, `pages/assignments/AssignmentDetailPage.tsx`, `pages/assignments/ReturnRecordPage.tsx` |

FE-18C uses `useBackToList('/assets')` etc. for the in-page "Back to …" links, so they behave like the browser arrow. Direct links still land on the list.
The assignments list (`pages/PeoplePages.tsx`, AssignmentsPage) already reads `status/type/employeeId/roomId/departmentTeamId/q` from the URL — extend it with `sort`, `order` and `page` so it matches the rule, and keep its Phase 16 bulk bar working.

## FE-18D — the assignments filter card (layout only, not list state)

The owner's complaint was the shape of the box, not the URL contract: ten cells used to sit in one flat
`grid sm:grid-cols-2 lg:grid-cols-4` (search, type, status, employee, room, department, from, to, the
`showReturns` checkbox and the Clear button), so rows ended ragged and nothing was grouped. FE-18D keeps
every key in the URL (FE-18B above must not regress) and only re-arranges the panel in
`pages/PeoplePages.tsx`:

- **Header strip** — small uppercase "Filters"; on the end side the count chip + a "Clear all" text
  button, and only while something is active; otherwise the muted "No filters applied" sits in the chip's
  place. `data-testid="active-filters"` stays on that element (a test reads it).
- **Group "What"** — Search (`sm:col-span-2`, so half the row on `lg`), Type, Status →
  `grid gap-3 sm:grid-cols-2 lg:grid-cols-4`, exactly one full row on `lg`.
- **Group "Who and where"** — Employee (the existing `SearchableSelect`), Room, Department →
  `sm:grid-cols-2 lg:grid-cols-3`.
- **Group "When"** — the two dates side by side, each capped at 12rem
  (`grid-cols-[repeat(2,minmax(0,12rem))]`) so they do not stretch like a search box.
- **`showReturns`** — its own line under the groups; it is a display toggle, never a grid cell and never
  a chip (nor part of the count).
- **Chips row** — one chip per active filter (`Room: TR2`), each `×` removes **only** that key through the
  same `f.set({ key: '', page: '' })` the control uses. The header count is `chips.length`, so badge and
  row cannot disagree, and the row unmounts when nothing is filtered.
- New strings live under `assignments.list`: `groups.heading|what|whoWhere|when`, `chips.remove`,
  `clearAll` (en/tr/ar).

Rules for the next person touching this card: every control keeps its own `<Field>` label; keep the
controls the same height (`h-[38px]` — native `Select` is 2px shorter and `input[type=date]` 2px taller
than `.input`, which is what made the baselines ragged); use logical utilities only (`ps/pe/ms/me`,
`start/end`, flex order) so the Arabic RTL view mirrors without `rtl:` overrides.

