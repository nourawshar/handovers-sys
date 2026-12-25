# QA verification — Assign picker Headphones fix + cross-tab refetch fix

**Card:** `t_bf7d0f2b` — QA end-to-end verification of both picker fixes
**Date:** 2026-12-25 (UTC)
**Verdict:** PASS on all required scenarios. 3 low-priority edge cases noted; none block the fixes.

---

## 1. What was verified

Two production bugs from the 2026-12 feedback:

1. **Headphones treated as Phones** — `AssetPicker` resolved the phone subtree with `/phone/i`, so
   `Headphones` (which contains "phone" and sorts before `Phones`) was picked as the phone root and
   every headphone asset was filtered out of the assign picker. Fixed in `329e889`: picker now uses
   `isPhoneRoot` (`^phones?$`), `isPhoneCategory` excludes `head*` names, and the type→category
   resolver tolerates singular/plural and nested categories.
2. **Cross-tab staleness** — an asset created in another tab never appeared in the dropdown until a
   full reload, because `refetchOnWindowFocus` is off app-wide. Fixed in `f1405f1`: `useAssets` sets
   `refetchOnWindowFocus: true` and `staleTime: 10_000` (`web/src/api/hooks.ts:119-131`).

---

## 2. Environment & method

- **App under test:** clean `git archive HEAD` snapshot of `29a04d7` (contains `329e889` + `f1405f1`),
  served with Vite dev (`:5389`) proxying to an isolated API server (`:4310`) on its own fresh scratch
  database (`qa_picker_1225` on the embedded Postgres `:5433`), freshly `prisma migrate deploy` +
  `node prisma/seed.js`.
- **Why a snapshot:** the shared workspace was being edited/compiled concurrently by sibling tasks
  during this run (HMR reloads reset wizard state mid-test). The snapshot guarantees a stable, known
  tree. Current `main` (`30ed95e`) only extracted the exact same logic into
  `web/src/pages/assignments/assignPicker.ts` + `web/src/pages/assets/phoneCategory.ts`
  (`git diff 29a04d7..30ed95e` reviewed — no behaviour change); the pure helper checks were re-run
  against the current files and all Vitest regression tests pass.
- **Browser:** headless Chromium (browser-use harness), logged in as `admin` on the scratch DB.
- **Seed additions (scratch DB only):**
  - 3 root headphone assets in category **Headphones**: `HDP-000001 QA Headset Alpha` (Good),
    `HDP-000002 QA Headset Beta` (Fair), `HDP-000003 QA Headset Gamma` (New) — all AVAILABLE.
  - 1 nested category **Headphones › Wired Headsets** (`WHS`) with `WHS-000001 QA Wired Earcup 1`.
  - Existing AVAILABLE phones: `PHN-000001`, `PHN-000002`, `PHN-000003`, `PHN-000005`.
  - Existing chargers: `ADP-000001..3`, `CBL-000001..3` (plus cross-tab test assets created live).
- **How the wizard was reached:** `/assignments/new` → step 1 pick employee *Ayse Celik* (Banko, non
  call-center) → Next → step 2 **Asset** (type buttons + accessory picker + main asset picker).

---

## 3. Scenario results

### S1 — Headphones type lists all headphone assets — **PASS** (bug 1 regression)

**Steps:** `/assignments/new` → employee *Ayse Celik* → Next → click type button **Headphones**.

**Observed:** 4 radio candidates rendered:

```
QA Wired Earcup 1   WHS-000001 · Wired Headsets · QA-WHS-001   Good
QA Headset Gamma    HDP-000003 · Headphones     · QA-HP-003    New
QA Headset Beta     HDP-000002 · Headphones     · QA-HP-002    Fair
QA Headset Alpha    HDP-000001 · Headphones     · QA-HP-001    Good
```

No `PHN-*` phone asset present. Previously this list was empty for Headphones while the accessory
picker still listed them.

**Accessory picker check (same page):** opened the *Add accessories* category select — options are
`Chargers`, `Chargers › Charger Adapters`, `Chargers › Charger Cables`, `Computers`, `Headphones`,
`Headphones › Wired Headsets`, `Keyboards`, `Laptops`, `Monitors`, `Mouse`, `Networking`, `Printers`
(`Phones` and `SIM Cards` correctly absent). Selecting **Headphones** listed the same 4 headphone
assets (including the nested `Wired Headsets` asset) — **PASS**.

### S2 — Phone category still lists only real phones / no leakage into generic picker — **PASS**

- **Generic picker, type General:** 17 AVAILABLE candidates (4 headphones, chargers/adapters,
  laptop, printer, SIM cards, plus live-created chargers). **Zero `PHN-*` entries** — phone subtree is
  filtered out.
- **Phone picker (`/phones/assign`, step 2 after choosing an employee):** lists exactly the 4 real
  phones `PHN-000005 Samsung Galaxy A13`, `PHN-000003 Xiaomi Redmi Note 11`, `PHN-000002 Samsung
  Galaxy A12`, `PHN-000001 Samsung Galaxy A12`. No headphones appear.

### S3 — Phone-only fields: headphone categories get none, Phones still get them — **PASS**

**Steps:** `/assets/new` → open Category select → pick each category → inspect sections/fields.

| Category selected | Sections shown | IMEI / phone fields | Name field |
|---|---|---|---|
| `Headphones` | General, Photos, Category details | **absent** | present |
| `Headphones › Wired Headsets` (nested) | General, Photos, Category details | **absent** | present |
| `Phones` | General, Photos, **Phone details**, Category details | **present** (`IMEI*`, `MAKE`, `MODEL`, `COLOR`, `STORAGE`, plus purchase/warranty/OS/battery custom columns) | hidden (phone name derived from Make+Model) |

### S4 — Type→category resolution: singular/plural + nested categories — **PASS**

**In the running app** (clicked every type button on step 2, read candidate list):

| Type button | Resolved category | Candidates | Expected |
|---|---|---|---|
| Laptop (singular) | Laptops (plural) | 1 (`LAP-000001`) | ✅ |
| Printer | Printers | 1 (`PRN-000001`) | ✅ |
| SIM | SIM Cards (prefix) | 4 (`SIM-000001..4`) | ✅ |
| Headphones | Headphones (+ nested child) | 4 (3 root + 1 nested) | ✅ |
| General | no category filter, phones excluded | 17 | ✅ |
| Computer / Monitor / Mouse / Keyboard | Computers / Monitors / Mouse / Keyboards | 0 each (categories exist with 0 assets in seed) | ✅ |

**Pure-function checks** (`assignPicker.ts` + `phoneCategory.ts`, compiled from source, 43 assertions,
**43 passed / 0 failed**), including:
- `isPhoneRoot`: `Phones`/`Phone`/` phones ` → true; `Headphones`, `Headphone`, `Smart Phones`,
  `Phones Accessories` → false.
- `phoneCategoryIds` includes `Phones` + its direct child, excludes `Headphones` + its child.
- Singular/plural both directions: type `HEADPHONES` against category `Headphone` → resolved; type
  `HEADPHONE` against `Headphones` → resolved; type `MOUSES` against `Mouse` → resolved.
- Root match wins over a nested category of the same name; nested fallback works when no root matches
  (e.g. nested `Adapter Dock` for type `ADAPTER`).
- `isPhoneCategory`: `Phones`/`Phone` true; `Headphones`/`Headphone` false; child of `Phones` true;
  `Charger Adapters` under `Phones` false; undefined false.

**Nested child listing in the picker:** an asset in a one-level subcategory of Headphones
(`Wired Headsets`) IS listed when type Headphones is chosen (server `categoryIdsWithChildren` expands
one level), and IS excluded when the root is Phones (same expansion in `phoneCategoryIds`).

### S5 — Cross-tab refetch: charger created in tab A appears in tab B without reload — **PASS** (bug 2 regression)

**Steps:**
1. Tab A: `/assignments/new` → Ayse Celik → step 2 → type **General**. Baseline list: 16 candidates;
   `window.__qaMarker` set to prove the document survives.
2. Tab B: `/assets/new` → category `— Charger Adapters` → name `QA Cross-Tab Charger`, serial
   `QA-XT-001`, condition `Good`, qty 1 → **Create asset** (saved, detail page
   `/assets/ccf805ed-…` opened; `ADP-000004`).
3. Waited >10 s (so the tab A query is past `staleTime`), then switched back to tab A
   (`Target.activateTarget`).
4. **Observed:** `QA Cross-Tab Charger` appeared in the General candidate list **within ≤0.5 s of the
   tab gaining focus**; candidate count 16 → 17; `window.__qaMarker` still present → **no page reload**.

**Repeat:** created `QA Fresh Window Charger 2` (`ADP-000006`) via an in-page `fetch` (acting as a
second tab), switched to another tab and back after the stale window → candidate count 18 → 19 and
`QA Fresh Window Charger 2` present in ≤0.5 s, marker intact (no reload). **PASS.**

---

## 4. Edge cases / observations (not blockers, no code patched)

1. **Fresh-window (<10 s) focus does not refetch (by design of `staleTime: 10_000`).**
   `refetchOnWindowFocus` only refetches a stale query. If the operator adds an asset in tab A and
   returns to tab B *less than 10 s* after tab B's last assets fetch, that focus event does not
   refetch; the new asset appears on the next focus after the 10 s window (switch tabs again) or on
   reload. This is minor UX, not the reported "never refreshes" bug (verified the stale-window path).
   *(A real-tab quick-back measurement could not be completed — the browser daemon died under host
   memory pressure; conclusion from React Query semantics + the fresh-window observation at t+3 s.)*
2. **`PhoneAssignPage` still resolves the phone root with `/^phones$/i`** (plural only), while the
   generic picker's `isPhoneRoot` accepts `Phone` and `Phones`. A category literally named `Phone`
   (singular) would show zero phones in `/phones/assign`. Current seed uses `Phones`, so no impact.
   Suggested follow-up (separate card): reuse `isPhoneRoot` in `PhoneAssignPage`.
3. **Loose `/phone/i` still used by `isPhoneCategory`** (with `!head`/`!charger` guards): a category
   like `IP Phones` would get phone-only fields on the asset form, but would NOT be excluded by the
   generic picker's exact `isPhoneRoot` nor used by the PhoneAssign picker — inconsistent handling of
   non-exact phone category names. Also a `Headphones` child nested under a `Phones` parent would be
   classified as phone (parent check). Theoretical with the current tree (Headphones is root; server
   allows one nesting level).
4. **Nested fallback in `resolveTypeCategoryId` is prefix-only**: a nested category named
   `Charger Adapter` is not matched by type `ADAPTER` (only names starting with the singular type
   match). Unreachable today because all 9 fixed type buttons have root category matches; relevant
   only if new types are added.
5. `useAssets` refetch-on-focus applies to all asset lists using the hook (inventory list, labels),
   not only the assign pickers — intended per the fix comment; low risk since asset lists are cheap.

---

## 5. Build / static checks

Run against the clean `29a04d7` snapshot (`web/`):

```
$ npm run build
> tsc --noEmit && vite build
✓ 2220 modules transformed.
dist/index.html                     1.88 kB │ gzip:   0.95 kB
dist/assets/index-C3K5ikjO.css     53.11 kB │ gzip:   9.73 kB
dist/assets/index-X2AaS4fx.js   1,496.96 kB │ gzip: 435.29 kB
✓ built in 20.14s        (EXIT 0 — only the pre-existing >500 kB chunk-size warning)

$ npm run i18n:check
All keys present in en, tr and ar.   (I18N_EXIT 0)
```

Also run on current `main` (`30ed95e`, helper-extraction commits including Vitest setup):

```
$ npx vitest run src/pages/assignments/assignPicker.test.ts src/pages/assets/phoneCategory.test.ts
✓ assignPicker.test.ts (12 tests)
✓ phoneCategory.test.ts (6 tests)
Test Files 2 passed (2) · Tests 18 passed (18)
```

**Frontend build is clean.**

---

## 6. Files & residual data

- No application code was changed by this QA card; only this report was added.
- Scratch fixtures live only in the throw-away database `qa_picker_1225` on the embedded Postgres
  (`:5433`); assets created there: `HDP-000001..3`, `WHS-000001`, `ADP-000004..6`.
- Test scripts/logs: `/opt/data/profiles/frontend-developer/cache/scratch/qa/`.
