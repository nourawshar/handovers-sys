# Moving the system off the laptop (or to another server)

Everything you have entered lives in **two places**, not in the code:

| What | Where | Examples |
|---|---|---|
| Every record **and its id** | PostgreSQL database | asset UUIDs, `PHN-000122`, `A-000045`, employees, rooms, accounts |
| The photo files | the folder in `UPLOAD_DIR` | handover and return photos, asset galleries |
| Code | the git repo | no data at all |

So "deploying" is: put the same code on the server, **and bring the database and the photos with it.** A fresh
deployment with an empty database gives you an empty system whose codes start again at `000001` — and every
sticker you printed points at a record that no longer exists.

QR stickers encode `HVS1:ASSET:<asset uuid>` (or `HVS1:ASSIGN:<assignment uuid>`). Those uuids are rows in the
database, so **as long as the rows keep their ids, the stickers keep working.** The domain name is irrelevant to
them — nothing in a sticker is a URL.

---

## Method A — a database dump (recommended)

Keeps uuids, codes **and the counters that generate the next code**. This is the method that cannot surprise you.

```bash
# 1. on the laptop — a custom-format dump (compressed, restorable in any order)
pg_dump -Fc -f handovers.dump "$DATABASE_URL"

# 2. copy the dump AND the uploads folder to the server
scp handovers.dump  user@server:/srv/handovers/
scp -r uploads/     user@server:/srv/handovers/uploads/

# 3. on the server — create an empty database, then restore into it
createdb handovers
pg_restore -d handovers --no-owner --role=postgres /srv/handovers/handovers.dump

# 4. point the app at it and apply any migrations newer than the dump
#    server/.env
#      DATABASE_URL=postgresql://user:pass@localhost:5432/handovers?schema=public
#      UPLOAD_DIR=/srv/handovers/uploads
cd server && npx prisma migrate deploy

# 5. start it
npm run build --prefix ../web && node src/server.js
```

Logins are rows in the database too, so the same usernames and passwords work on the server. Nothing to recreate.

**Check afterwards:** open an asset whose sticker you have printed, confirm the code in the URL bar matches the
sticker, and confirm one handover photo renders (a broken photo means `UPLOAD_DIR` points at the wrong folder or
the files were not copied — the records are fine either way).

---

## Method B — the app's own encrypted backup

`Settings → Backup` produces one `.hvsbackup` file holding `data.json` and `photos/`. On the new machine,
`Settings → Restore` reads it and recreates everything.

- Rows it **creates keep their original ids** (`backupRestore.service.js` → `targetFor` returns `row.id`), so
  printed stickers keep working.
- A row you resolve as **"save as new copy"** during the preview gets a **fresh uuid** — that is the one case where
  a sticker would need reprinting.
- **Counter caveat:** on this build a restore does **not** advance the code counters. If you restore 300 assets and
  then add a new one, the generator may hand out a code that already exists and the create fails. Either
  `pg_dump` instead (Method A), or ask for the counter-sync step to be re-applied before creating new assets.

---

## What must never be copied

- `server/.env` — regenerate it on the server with its own `CREDENTIALS_ENC_KEY`. **A different key cannot decrypt
  the account passwords already stored**; if the key must change, decrypt → re-enter first, or restore from a
  backup where the key still matches.
- Database credentials, the backup passphrase, anything in `~/.git-credentials`.

`CREDENTIALS_ENC_KEY` is the one secret that must travel with the data: account passwords are encrypted with it.
Keep the same value when moving, and keep it out of git.
