# Verification — smart back navigation on the label sheet and the phone-assign wizard

Task: t_d0779bc6 · Tester · 2026-12-25
Subject commit: `5b06f08` — "Fix: printing labels lost your filters on the way back, and assignment
stickers ignored the label settings" (hook `web/src/lib/back.ts`, used by
`web/src/pages/assets/AssetLabelsPage.tsx` and `web/src/pages/phones/assign/PhoneAssignPage.tsx`).

**Verdict: the reported regression is FIXED.** All six cases from the task description pass. Four
follow-up defects were found around the same code (one history ping-pong on a third print surface, a
double-click double-pop, a mislabelled back control, and no back affordance on the printed sheet).

---

## Environment actually exercised

The machine was memory-saturated by other agent sessions, so the run used a **production build**
rather than the dev server (the dev server's module graph timed out the browser daemon):

| Component | What was used |
|---|---|
| Backend | `node src/server.js` on `:4000`, `DATABASE_URL` = repo `.env` (`handovers_dev`), `ACCESS_TOKEN_TTL_MIN=180` |
| Frontend | `vite build` of the working tree at 2026-12-25 19:39 UTC, served by a static SPA server on `:5181` with `/api` proxied to `:4000` (ports 3001/5173 were occupied by other sessions) |
| Data | The seeded dev database (22 assets, 41 assignments, admin role) |
| Browser | Real Chromium (headless), isolated browser profile, session established by writing the API-issued `access_token`/`refresh_token` into the cookie jar via CDP (no password typed, no login form driven) |
| Print | `window.print` stubbed — the regression under test is the *navigation* around printing, not the print dialog |

Caveat: the working tree was being edited by another agent while this ran. The back-navigation code
(`web/src/lib/back.ts` and the two `goBack` call sites) is unchanged by those edits — checked with
`git diff` — so the results below describe the committed fix.

---

## Case results

### 1. AssetLabelsPage — deep link, no history (Case A, picker) — **PASS**

| Step | URL | history idx |
|---|---|---|
| fresh tab → | `/assets/labels` | 0 |
| in-page "Back to assets" | `/assets` (22 rows) | 0 |

Fallback taken (no page behind), `replace: true` confirmed: pressing the browser Back afterwards
leaves the page instead of bouncing back to the label picker — no history loop.

### 2. AssetLabelsPage — deep link with ids (Case A, sheet) — **PASS, with a UX gap**

| Step | URL | history idx |
|---|---|---|
| fresh tab → | `/assets/labels?ids=15bb2c59…` | 0 |
| in-page "Change selection" | unchanged (`?ids=…` still in the URL) | 0 |
| in-page "Back to assets" | `/assets` (22 rows) | 0 |

Same fallback path, correct result. But in **sheet mode there is no back control at all** — the only
in-page exit is "Change selection", which drops you into the picker where the Back button appears.
See finding F3.

### 3. AssetLabelsPage — in-app navigation (Case B) — **PASS**

`/assets` → typed `PHN` in search → `Status = ASSIGNED` → ticked the first row → "Print labels (1)"
→ printed → "Change selection" → "Back to assets":

| Step | URL | idx | Rows | Search box | Status |
|---|---|---|---|---|---|
| list | `/assets` | 0 | 22 | — | — |
| filtered | `/assets?q=PHN&status=ASSIGNED` | 0 | 6 | PHN | ASSIGNED |
| sheet | `/assets/labels?ids=15bb2c59-1fe5-4885-b1ce-32abd83f899f` | 1 | — | — | — |
| after Back | `/assets?q=PHN&status=ASSIGNED` | 0 | 6 | **PHN** | **ASSIGNED** |

Search text, status filter and result set all survived — exactly what the fix promises.

### 4. AssetLabelsPage — browser Back button (Case B, browser control) — **PASS**

Same setup, then `history.back()` from the sheet → `/assets?q=PHN&status=ASSIGNED`, 6 rows,
search box `PHN`, Status `ASSIGNED`. No double navigation, no loop.

### 5. PhoneAssignPage — deep link (Case A) — **PASS**

| Step | URL | idx |
|---|---|---|
| fresh tab → | `/phones/assign` | 0 |
| in-page back control | `/assets` (22 rows) | 0 |

### 6. PhoneAssignPage — in-app navigation (Case B) — **PASS**

`/assignments` → `Status = ACTIVE` → "Assign phone" → wizard → in-page back control:

| Step | URL | idx | Visible state |
|---|---|---|---|
| list | `/assignments` | 0 | 41 rows |
| filtered | `/assignments?status=ACTIVE` | 0 | 7 rows |
| wizard | `/phones/assign` | 1 | step 1 of 7 |
| after back | `/assignments?status=ACTIVE` | 0 | 7 rows, Status `ACTIVE` |

The filter survived. The earlier list URL is restored bit-for-bit.

### 7. Extra: label sheet opened from an asset detail — **PASS**

`/assets/59209c70…` (idx 1) → "Print label" link → `/assets/labels?ids=59209c70…` (idx 2) → back →
`/assets/59209c70…` (idx 1). Returning to the *origin* page, not the list, is the intended
"where you came from" semantics.

### 8. Extra: refresh (F5) on the sheet, then Back — **PASS**

Reloading `/assets/labels?ids=…` keeps `history.state.idx = 1`, so the in-page Back still returns to
the filtered list instead of the `/assets` fallback. (The single pop after the reload is the first
step of the double-click test below, which landed on `/assets?q=PHN`.)

---

## Findings (not part of the six cases)

**F1 — History ping-pong on the handover sticker page (medium).**
`web/src/pages/assignments/AssignmentLabelPage.tsx:52-57` still navigates with `<Link to="/assignments/:id">`,
i.e. a **push**, not a pop. Observed: `/assignments/:id` (idx 1) → `/assignments/:id/label` (idx 2) →
"Back to assignment" → `/assignments/:id` (**idx 3**) → browser Back → `/assignments/:id/label` (idx 2).
The stack grows one entry per visit and the two screens alternate forever. This is the same class of
bug the commit fixed for the label sheet, on the third print surface. Fix: use `useSmartBack` (or
`navigate(-1)`) for "Back to assignment", and `useSmartBack('/assignments')` for the error-state link
at line 39-41, which currently hardcodes a bare `/assignments` and drops that list's filters.

**F2 — Double-click on Back pops two entries (low, but easy to hit on touch).**
`web/src/lib/back.ts:12-18` has no in-flight guard and the button is never disabled. In a clean
history — `/dashboard` (idx 0) → `/assets` (idx 1, filtered) → sheet (idx 2) → picker (idx 2) —
two `click()`s on "Back to assets" in the same tick landed on **`/dashboard` (idx 0)**, skipping the
filtered list the user asked for. Fix: `if (busy) return; busy = true` around the call, or disable
the button while a pop is pending (a `useRef` + `setTimeout(0)` reset is enough).

**F3 — No back affordance on the printed sheet (low/medium, UX).**
Sheet mode (`AssetLabelsPage.tsx:302-340`) only offers "Change selection" (line 307); the Back button
exists only in picker mode (line 191-197). After printing, the exit to the list is two clicks and the
label does not say where it goes. A user who deep-links to a sheet and presses the *browser* Back
leaves the app entirely (nothing can intercept that). Suggestion: put the same `goBack` button in the
sheet toolbar and/or add a "Done → list" action after printing.

**F4 — Back controls are mislabelled (low, but it erodes trust).**
The control says one destination and goes to another:
- labels picker: "Back to assets" (`en/assets.json:184`) → actually returns to the dashboard or to an
  asset detail page when that is where the user came from (case 7);
- phone wizard: bare "Assets" (`en/assets.json:121`, tr "Demirbaşlar", ar "الأصول") → returns to
  `/assignments` (case 6).
Suggestion: neutral wording ("Back" / "Go back", tr "Geri", ar "رجوع") or make the label dynamic
from the origin route; the current wording promises a page the user will not see.

**F5 — "Change selection" leaves `?ids=` in the URL (low).**
`AssetLabelsPage.tsx:307` only flips local state; the URL keeps `ids=`. Reloading the picker then
returns to the sheet (mode is seeded from `ids` at line 63), and two history entries share one state
string. Suggestion: also `setSp` without `ids` (replace) when switching to pick mode.

**F6 — Two implementations of the same hook (maintenance).**
`web/src/lib/back.ts:12` (`useSmartBack`) and `web/src/hooks/listUrlState.ts:203` (`useBackToList`)
implement the same idea with different behaviour: the first uses `navigate(-1)` / `navigate(fallback,
{replace:true})`; the second uses `window.history.back()` / `window.location.assign(fallback)` — the
latter is a **full page reload** for the fallback and adds a history entry, so a deep-linked detail
page returns with a fresh app boot. Used by `AssetDetailPage`, `EmployeeDetailPage`,
`AssignmentDetailPage`, `ReturnRecordPage`. Suggestion: keep one hook, one behaviour, and add a test.

---

## What to keep

- `useSmartBack` logic is small, readable and correct for the reported scenario: `history.state.idx > 0`
  → pop; otherwise `replace` into the fallback. Deep-link, in-app, refreshed and browser-Back paths all
  behave as documented.
- Search text and filters survive the round trip because the list state lives in the URL
  (`useListUrlState`) and the hook only steps back — no state had to be re-invented on the labels page.
- The fallback uses `replace`, so pressing Back after a fallback does not bounce back to the label page.

## Recommended test coverage (not present today)

1. Unit test for `useSmartBack`: idx 0 → fallback + replace; idx > 0 → single pop; second call while a
   pop is pending → no second pop (F2).
2. A router-level test that `AssignmentLabelPage`'s back link pops rather than pushes (F1).
3. An assertion that the picker's Back reaches the same `?q=…&status=…` URL it came from (regression
   guard for the original bug).
