# Phase 11 — QR codes for assets and assignments

Repo `/opt/data/handovers-sys`. Dev API `:4000`, web `:5173` (database `handovers_dev` on localhost:5432) — do NOT restart them.
Backend tests: own database + own port, as in docs/PHASE_10_BUGS.md. Never commit. Logins `admin / Admin#12345`.

## The one rule that must never break
The QR **never contains a URL**. It carries a versioned, host-independent token built from the record's permanent id:

```
HVS1:ASSET:<asset uuid>
HVS1:ASSIGN:<assignment uuid>
```

Nothing in a printed label may depend on `localhost`, a port, or a future domain. The reader accepts, in one box: the token, a full URL containing the token (future-proofing), a bare uuid, an asset code (`PHN-000005`), an assignment code (`A-000001`), an IMEI or a serial number. A `HVS1` prefix means a future format can be added without invalidating old stickers.

## Q1. Backend: resolve anything the reader can produce
New `server/src/routes/scan.routes.js`, mounted in `server/src/app.js` as `/scan`.

`GET /scan/resolve?q=<text>` → `{ data: { type: 'ASSET'|'ASSIGNMENT', id, code, title, subtitle, status, href, meta: {...} } }` or 404 `{ error: { code:'NOT_FOUND', message:'Nothing matches "<q>". Try the asset code (e.g. PHN-000005) or the assignment code (e.g. A-000001).' } }`.

Resolution order (first hit wins, stop at one):
1. token `HVS1:ASSET:<uuid>` / `HVS1:ASSIGN:<uuid>` (case-insensitive prefix, uuid lower-cased);
2. a URL: take it apart and look for a `HVS1:...` token anywhere in it, else a uuid in the last two path segments;
3. bare uuid → asset, else assignment;
4. asset `code` (exact, case-insensitive), then assignment `code`, then phone IMEI, then serial number.
Whatever matches, return the entity the user can actually open:
- ASSET → `href: '/assets/<id>'`, `title: asset.name`, `subtitle: '<code>' + (serial ? ' · ' + serial : '')`, `status: asset.status`, `meta: { condition, category, room, holder }` (holder = current employee fullName or null).
- ASSIGNMENT → `href: '/assignments/<id>'`, `title: '<assignmentCode>', subtitle: '<employee> · <type>', status, meta: { employee, department, room, assignedAt, returnedAt, itemCount, firstItems: ['PHN-000005', ...] }`.
RBAC: reuse the same room scope as the detail routes (`roomScope`). A record the caller may not open must be 404, never a hint that it exists. `read` capability for everyone signed in (TEAM_LEADER and above), 401 without a session.
Tests (`server/tests/phase11.scan.test.js`): token for asset and for assignment; full URL wrapping a token; bare uuid; asset code lower-case; assignment code; IMEI; serial; unknown string → 404 with the message; a team leader resolving an asset of another room → 404; no session → 401.

## Q2. Frontend: QR generation, labels, printing
Install `qrcode` (generation) in `web/`. New files:
- `web/src/lib/qr.ts` — `assetToken(id)`, `assignmentToken(id)`, `parseToken(text): { kind:'ASSET'|'ASSIGN', id } | null` (tolerant: trims, upper-cases the prefix, accepts a URL string), `describeToken`.
- `web/src/components/QrCode.tsx` — `<QrCode value size={number} className? />` rendering an SVG (qrcode's `toString(value,{type:'svg', margin:1, errorCorrectionLevel:'M'})`), crisp at print size, no canvas.
- `web/src/components/QrLabel.tsx` — the 50 × 25 mm sticker, exact print geometry: `@page { size: A4; margin: 0 }`, 3 columns × 10 rows, 50 mm × 25 mm cells, 1 mm gap, 10 mm page margin. Layout inside a cell: QR 22 × 22 mm on the left, right side stacked: code in bold 8pt, name 6.5pt (max 2 lines, ellipsis), serial/IMEI 6pt when present, and the code again in 5pt under the QR (the fallback when a sticker is scratched). Both asset and assignment use this component; the assignment variant prints the assignment code (bold), the employee name and the date instead of name/serial.
  **Superseded (Phase 12 + commit 5b06f08):** the geometry above is now the *default* `LabelSettings` — paper size, columns, gap, margin, QR size and code-under-QR come from the saved design (`GET/PUT /settings/label`), for the asset **and** the assignment variant. Only the assignment variant's CONTENT (code, employee, date · items) stayed its own.
- `web/src/pages/assets/AssetLabelsPage.tsx` at `/assets/labels?ids=<csv>` — prints the stickers for the ticked assets, with a "Print" button and a "Back to assets" link; the route lives OUTSIDE the app layout (like the receipts) so no nav is printed.
- `web/src/pages/assignments/AssignmentLabelPage.tsx` at `/assignments/:id/label` — one sticker, same geometry, plus a "Print" button.
- Asset detail page: a "Print label" button and a small QR preview block (the token, the code under it, and a hint that the sticker scans in the app).
- Asset list: a checkbox per row + a toolbar "Print labels (N)" that opens `/assets/labels?ids=...`; selection clears after printing. Keep every existing filter/sort/delete behaviour.
- Assignment detail: a "Print QR sticker" button next to the receipt buttons.

## Q3. Frontend: the in-app scanner
New `web/src/pages/ScanPage.tsx` at `/scan`, in the nav (visible on desktop and mobile; label "Scan", icon).
- Big input "Scan or type: asset code, assignment code, IMEI, serial or id" + a Search button. Enter resolves.
- Camera panel: `getUserMedia({ video: { facingMode: 'environment' } })` + `BarcodeDetector` when available, otherwise decode frames with `jsqr` (install it) on a canvas every ~250 ms. Stop the camera when a code is read or the page is left; a "Start camera" button, never autoplay on load.
- When `!window.isSecureContext` show a clear notice instead of a broken camera: "The camera needs HTTPS. Until the app is hosted, use the box above — the same codes work." (Manual entry must stay fully functional today.)
- On a hit: call `GET /scan/resolve?q=`, and show the result as a CARD (type badge, title, subtitle, status, 2–3 meta lines). Clicking the card navigates to `href`. A "Scan again" button resets. Unknown code → red inline message with the server's text.
- Keep a small "Recent scans" list in memory for the session (max 10), each row clickable.
- Cooldown: ignore the same token within 3 seconds so one QR in front of the lens doesn't fire repeatedly.

## Cards
| Card | Owner | Files (exclusive) |
|---|---|---|
| BE-Q | backend | new `server/src/routes/scan.routes.js`, `server/src/app.js`, new `server/tests/phase11.scan.test.js` |
| FE-Q1 | frontend | `web/package.json` (qrcode), new `web/src/lib/qr.ts`, new `web/src/components/QrCode.tsx`, new `web/src/components/QrLabel.tsx`, new `web/src/pages/assets/AssetLabelsPage.tsx`, new `web/src/pages/assignments/AssignmentLabelPage.tsx`, `web/src/pages/assets/AssetDetailPage.tsx`, `web/src/pages/assets/AssetListPage.tsx`, `web/src/pages/assignments/AssignmentDetailPage.tsx`, `web/src/App.tsx` (labels routes only), `web/src/api/types.ts`/`hooks.ts` (add-only) |
| FE-Q2 | frontend (after FE-Q1) | `web/package.json` (jsqr), new `web/src/pages/ScanPage.tsx`, `web/src/App.tsx` (scan route only), `web/src/components/layout/AppLayout.tsx`, `web/src/api/hooks.ts` (add-only) |
DoD: build green; backend verified with curl; frontend verified in the running app (a printed label must be readable by the same scanner once FE-Q2 lands — FE-Q1 checks the QR renders and the token it encodes is correct).
