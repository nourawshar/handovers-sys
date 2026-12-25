# QA — return flow end-to-end verification

Task: kanban t_c077c2f6 ("End-to-end verify the return flow and report results")
Tester: tester (QA) — 2026-12-25, ~19:05–20:10 UTC
Repo: /opt/data/handovers-sys · HEAD at start 29a04d7, HEAD at end 4a08419 (other agents committed while
this pass ran: b14e03b, 8f54bba, 4a08419) — working tree also carries their uncommitted work.
The return-flow code I exercised (ReturnPage.tsx, ReturnReceiptPage.tsx, comparisonGroups.ts,
returns.routes.js, return.service.js) was **not** part of those later commits; the record page did gain a
photo lightbox at 19:41 (unrelated to the comparison).

## Environment

- Server: `node src/server.js` on **:3001**, fresh scratch database `qa_return_12251905` on the embedded
  Postgres (:5433) — `prisma migrate deploy` + `npm run seed` (14 users, 13 departments, 5 rooms,
  17 assets, 5 accounts) so nothing shared was touched.
- Web: `npx vite --port 5183` with `VITE_API_PROXY=http://localhost:3001` (the 5173 instance belongs to
  another profile and proxies to :4000, which is not running).
- Browser: Chromium via the browser tool. The host ran at load average 25–42 on 2 cores with <150 MB free
  for most of the pass, so the browser daemon kept restarting; every UI flow below was therefore executed
  in one continuous browser call, and the session was installed by logging in through the API and setting
  the cookies over CDP (no password typed into a login form).
- Fixtures were created through the API: a phone handover that carries SIM 1 + SIM 2 + both chargers + a
  Bitrix account, with **every WhatsApp count empty at handover** (`secondLine = {sim2:true, whatsapp2:true}`)
  — the production scenario from the complaint.

## Automated suites (both green)

    BASE_URL=http://localhost:3001 node --test tests/return.fixes.test.js
      tests 11 · pass 11 · fail 0   (16.4 s)

    BASE_URL=http://localhost:3001 node --test tests/api.test.js
      tests 22 · pass 22 · fail 0   (11.6 s)

## The card's five checks

1. **SIM 2 / WhatsApp 2 blocks render and accept input — PASSES.**
   Assignment A-000053, `/assignments/:id/return`. `[data-testid="second-whatsapp-block"]` present with
   five inputs (Chats 2 normal/archived, Backup date 2, Backup used 2 (GB), Backup total 2 (GB)); the SIM 2
   field is present as well. All twelve labels of the return card render, plus the item-conditions block.
   (Edge case in F4 below.)

2. **Values typed into fields that were blank at handover persist — PASSES.**
   Typed in the UI (native value setter + input event, i.e. a real form interaction) and clicked
   "Submit return": 42 / 7 / 1234 / 56 / 2026-12-21 / 12.5 / 14.5. Result screen shows them under
   "At return"; a **fresh load** of `/assignments/:id/return-record` shows the same numbers, read back from
   the database (`ReturnComparisonField` rows). Nothing was silently dropped.

3. **Comparison rows for bitrixAccountId / chargerCableAssetId / chargerAdapterAssetId — PASSES for the
   normal path.** No UUID anywhere: `qa-returnflow-…@clinic.local`,
   `CBL-000014 — QA returnflow cable …`, `ADP-000013 — QA returnflow adapter …`, identical on both sides
   when the dropdown is left untouched, `isDiscrepancy:false`, severity INFO. Untouched labels are not
   mangled. (But see F1/F2: the label path is not validated when something *did* change.)

4. **Record page + printed receipt — PASSES (with the caveat in F3).**
   `/assignments/:id/return-record` groups in the required order:
   `PHONE & SIMS → WHATSAPP 1 → WHATSAPP 2 → ACCOUNTS & CHARGERS`, full 18-row comparison, changed values
   bold (`font-semibold`) with a small "(changed)" marker.
   Receipt (`/assignments/:id/return-receipt`, printed with CDP `Page.printToPDF`, A4): same four groups in
   the same order, the whole comparison, changed values in `<strong>` (42, 7, 1234, 56, 2026-12-21, 12.5,
   14.5), toolbar hidden by `@media print` (`.receipt-toolbar{display:none}`).

5. **Locale switching — PARTIAL: the record translates, the printed receipt does not.**
   `localStorage['hvs:lang']` en → tr → ar, full reload each time:
   - record page: `PHONE & SIMS / TELEFON VE SIM'LER / الهاتف وبطاقات SIM`,
     `ACCOUNTS & CHARGERS / HESAPLAR VE ŞARJ ALETLERİ / الحسابات والشواحن`; `<html dir="rtl">` for ar. ✔
   - printed receipt: `TELEFON VE SIM'LER / PHONE & SIMS` … `HESAPLAR VE ŞARJ ALETLERI / ACCOUNTS &
     CHARGERS` in **all three locales** (the en and tr PDFs are byte-identical, 93 731 bytes); the Arabic
     receipt (RTL, 93 747 bytes) still prints Turkish/English headings. ✘ (F3)

## Error paths probed (all behave)

| case | result |
|---|---|
| second return of the same assignment | `409 CONFLICT` `assignmentNotActive` (UI shows the localised "This assignment is no longer active" card) |
| unknown assignment id | `404 assignmentNotFound` |
| malformed id (`not-a-uuid`) | `400 VALIDATION_ERROR` "Invalid UUID" |
| team leader of another room, GET return-form | `404 assignmentNotFound` (scope, not 403 — no resource leak) |
| team leader of another room, POST return | `403 FORBIDDEN` |
| documented `return.newPhotos` (§8.2) | `400` Unrecognized key — see F7; assignment stays ACTIVE |

## What needs maintenance

### F1 (P1, data integrity) The return API accepts any string for an id-valued field and stores it verbatim
`resolveReturnIdLabels()` (server/src/services/return.service.js:158) only re-labels values that are real
UUIDS; everything else is merged into the comparison as-is, and the schema types these keys as plain
strings (`z.union([z.string(), z.number(), z.boolean(), z.null()])`, returns.routes.js:141-149).
Evidence — each on a fresh assignment, all answered **200**, stored as the "at return" value with
`WARNING`, `unreturnedItems: []` (the real handover asset was released anyway):

    A-000063  chargerCableAssetId = "CBL-999999 — does not exist"        -> stored verbatim, WARNING
    A-000064  chargerCableAssetId = "PHN-000001 — iPhone 11" (a PHONE)   -> stored verbatim, WARNING
    A-000065  chargerCableAssetId = 42 (number)                          -> stored verbatim, WARNING
    A-000066  bitrixAccountId     = "nobody@nowhere.local"               -> stored verbatim, WARNING
    A-000067  chargerCableAssetId = another employee's cable label        -> stored verbatim, WARNING

Suggestion: resolve the three id fields server-side before comparing — accept a UUID **or** the label
shape the form submits (`CODE — name`, e-mail) and map it back to the record; anything that does not
resolve is a `400 VALIDATION_ERROR` naming the field. Keep the id in the record and render the label, so
the comparison is id-based.

### F2 (P1/P2) Renaming an asset between handover and return produces a false "changed" discrepancy
Reproduction (A-000068): handover a phone with cable `CBL-000026 — QA returnflow cable my3eul30-7`;
`PATCH /assets/:id {name: "... (renamed)"}`; then submit the return form untouched.
Result: `hasDiscrepancies:true`, `chargerCableAssetId: "CBL-000026 — … (renamed)" → "CBL-000026 — …"`,
`WARNING` — the same asset, flagged as swapped, because the handover label is rebuilt from the current row
while the form sends the label it captured earlier. Same class for a Bitrix account whose e-mail changes.
Suggestion: compare on ids (F1); at minimum normalise on the asset **code** prefix, and refresh the label
at return time.

### F3 (P2, i18n) The printed receipt is not locale-aware
`web/src/pages/assignments/ReturnReceiptPage.tsx:44-50` still holds a hardcoded `RECEIPT_GROUP` map
(`"Telefon ve SIM'ler / Phone & SIMs"`, `"Hesaplar ve şarj aletleri / Accounts & chargers"`) and the
section/column headers are inline bilingual strings ("TESLIMDE / AT HANDOVER", "İADE BELGESİ / RETURN
RECEIPT"). The record page already uses `t('record.group.*')` and the locale files have the keys —
the receipt just needs the same treatment (plus the headers in en/tr/ar). A server-side PDF export would
remove the second implementation.

### F4 (P2) WhatsApp 2 block disappears when the handover had SIM 2 but no WhatsApp 2 data
`ReturnPage.tsx:326-333` shows the block only when `secondLine.whatsapp2` is true, and the server sets that
flag from `wa2PhoneNumber / wa2BackupEmail / wa2BackupAccountId / counts / date`
(returns.routes.js:77-86). A handover that carries a second SIM but no WA2 number (creatable through
`POST /assignments/phone` with `sim2AssetId + sim2Number` only — e.g. import/backup-restore paths) gets
`{sim2:true, whatsapp2:false}`, so the operator sees the SIM 2 field but **cannot enter any WhatsApp 2
figure at all**. Verified in the UI on A-000051: `second-whatsapp-block` absent, `SIM 1`/`SIM 2` present.
The UI wizard always sets `wa2PhoneNumber` together with SIM 2, so this is reachable mainly through the
API, import and restore — still worth a rule ("SIM 2 present ⇒ WhatsApp 2 block available").

### F5 (P2) Backup e-mail rows exist in the comparison but cannot be filled in at return
`wa1BackupEmail` / `wa2BackupEmail` are compared and printed (`Backup email 1/2`) but the return form has no
input for either, so they can only ever read "unchanged" (both sides "—"). Either add the inputs or drop the
rows from the return comparison.

### F6 (P2, display) The receipt's item table prints "→ —" for returned accessories
`ReturnReceiptPage.tsx:109-118` prints `cond(i.returnCondition)`, which is `null` for any accessory whose
condition did not change (only *changed* item conditions are submitted). A cable that came back fine reads
"Good → —". Suggest falling back to `conditionAtHandover` when `returned && !returnCondition`, or printing
"değişmedi / unchanged".

### F7 (P2, contract drift) docs/API_CONTRACT.md no longer matches the code
§8.1 shows `bitrixAccountId/chargerCableAssetId/chargerAdapterAssetId` as UUIDs — the API now returns
labels (the intended fix for the UUID complaint), and §8.2 documents `return.newPhotos`, which the strict
schema rejects with `400 Unrecognized key: "newPhotos"` (verified). Severity wording also differs
(a first-time WhatsApp count at return is INFO here, described as WARNING/CRITICAL in the contract).
Suggest updating the contract (and adding the `secondLine` block, which is undocumented).

### F8 (P3, accessibility) Form labels are not associated with their inputs
`components/ui/index.tsx:42-55` renders `<label class="label">` without `htmlFor`, and the inputs have no
`id`: none of the form's labels are associated (`document.querySelectorAll('label[for]').length === 0`;
12 labels on the SIM-2-less form, 17 with the WhatsApp 2 block), so screen readers announce the fields
unlabelled and clicking a label does not focus its input. `useId()` + `htmlFor`/`id` (or wrapping the input
in the label) fixes every form in the app at once.

### F9 (P3, operations) Prisma's 5 s interactive transaction timeout surfaces as `500 INTERNAL_ERROR`
Seen three times while the host was loaded: `POST /assets` twice (`P2028 Transaction already closed …
5 000 ms`) and once inside `releaseAssets()` on a return (`5 104 ms`). The user sees a generic 500. Under a
loaded server, a return can therefore fail *after* the comparison but before commit — harmless (the
assignment stays ACTIVE and can be retried), but the message is wrong. Suggest a larger
`transactionOptions.timeout`, and mapping `P2028` to `503` with a "retry" hint.

## Smaller observations / improvement ideas (for discussion)

- The result screen after a return is good (asset conditions, comparison, photos, print link). A
  pre-submit diff ("you are about to record 3 discrepancies") would catch typos before the record is written.
- "(changed)" is rendered as a visible grey suffix next to the field name; consider a badge column instead
  so the field label stays scannable, and reuse the same marker in the receipt.
- The return form has no keyboard shortcut/enter-to-submit and no unsaved-changes guard; the assignment
  wizard now has draft persistence (4a08419) — the return form (12 fields, often filled at the desk) would
  benefit from the same.
- `POST /return` accepts `returnCondition` and `return.condition` separately, both documented; the form sends
  both (`GOOD`). Tests cover "both" — fine, but the contract should say which wins (top-level does).

## Caveats

- Automated suites ran against a **seeded scratch DB** with BASE_URL=:3001; they create their own fixtures.
- The host was under heavy concurrent load from other agent sessions (2 cores, load 25–42). That is what
  produced the browser daemon restarts, the 30 s `POST /assets`, and the P2028 500s noted in F9; it also
  means timing-sensitive UI steps were run as single continuous browser scripts.
- Print verification was done with Chromium `Page.printToPDF` (A4, `preferCSSPageSize`), not a physical
  printer. The three PDFs are attached next to this report (`receipt-A000053-{en,tr,ar}.pdf`).

## How this was reproduced (scripts kept for reruns)

All helper scripts live in `/opt/data/profiles/tester/cache/scratch/` (nothing in the repo was modified):

    ./server/scripts  → DB: node create-db.mjs qa_return_<id>; npx prisma migrate deploy; npm run seed
    fixture.mjs          creates the SIM-2 + empty-WhatsApp handover; prints the ids
    submit-return.cjs    submits the exact buildReturnPayload payload and diffs record vs response
    label-cases2.cjs     F1: unknown label / wrong category / number / unknown e-mail / foreign cable
    stale-label.cjs      F2: rename the asset while it is out, then submit the untouched form
    contract-photos.cjs  F7: the documented §8.2 payload with return.newPhotos
    return-errors.cjs    double return, unknown id, malformed id, RBAC (404/403)
    login-cookies.cjs    installs the session through the API + CDP instead of a login form

