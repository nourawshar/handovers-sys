# Phase 23 — Codes must not collide after a restore

Owner's question, and the bug it exposed: *"someone called Hamad got a phone PHN-000122 — if I start a new database and restore the backup, do the assignments keep the same code, or start from zero and conflict with the labels I already printed?"*

Answers, from the code:
- **Restore keeps codes.** Assets and assignments are matched on their code as the natural key, so `PHN-000122` and `A-000134` come back unchanged. Printed labels stay valid. Good.
- **The counters are not advanced.** `bumpSequence()` is only called by `prisma/seed.js`. Neither `backupRestore.service.js` nor `import.service.js` moves the per-prefix PostgreSQL sequences forward. So after restoring `PHN-000122` into a fresh database the phone sequence is still at 1, and the next new phone gets `PHN-000001` — a collision with an existing code (unique constraint → failure) or, if the restored set is empty, a silent duplicate of a code on a sticker in a drawer.

## 1. Advance the counters (critical)
After `POST /backup/apply` and after any Excel import that writes assets, set every prefix's sequence to **at least the highest code it now holds**, and do the same for `assignment_code_seq`.
- Compute from the **database**, not from the file: `SELECT max(...)` over the codes actually present, then `bumpSequence(prefix, max)` / `setval` for assignments.
- Must be idempotent and safe to run when the table is empty (no-op, sequence stays at 1).
- Also expose it as a small internal helper so the numbering panel can call the same code path.
Tests: restore a backup containing `PHN-000122` into an empty DB, then create a phone → `PHN-000123`; restore an empty backup → next phone is `PHN-000001`; an import with explicit codes `ADP-000090` → next adapter is `ADP-000091`; assignment codes likewise (`A-000134` → `A-000135`).

## 2. Settings → Numbering (ADMIN)
- `GET /admin/numbering` → `[{ prefix, next, lastUsed, items }]` for every asset prefix and for assignments (`A`).
- `POST /admin/numbering/{prefix}` `{ next }` → sets the sequence, **refusing any value ≤ the highest code in use** (that is how a duplicate is prevented), and refusing prefixes that do not exist.
- Audit each change (`numbering.update`) with the old and new value.
- UI: a table in Settings (ADMIN only) — prefix, last used, next, items, an inline "set next" input with a confirm that says what it means ("the next <prefix> created will be <X>"). A note at the top: changing a number does not renumber anything that already exists.
Tests: set above max → 200 and next follows; set at or below max → 409 with the max; unknown prefix → 404; non-admin → 403; audit row written.

## Cards
| Card | Scope |
|---|---|
| **BE-23A** counters after restore/import | `server/src/services/backupRestore.service.js`, `server/src/services/import.service.js`, `server/src/services/asset.service.js` (helper), `server/tests/phase23.sequences.test.js` |
| **BE-23B** numbering endpoint | `server/src/routes/admin.routes.js`, `server/tests/phase23.numbering.test.js` |
| **FE-23** the panel | `web/src/pages/settings/NumberingPage.tsx` (new), router + nav entry (ADMIN), `web/src/locales/*/settings.json` |
