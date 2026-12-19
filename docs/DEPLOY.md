# Deploying on the clinic VPS (it.classclinic.systems)

The target is the server that already runs the appointment app (`179.67.213.147`, `/opt/clinic`,
containers `clinic-app-1`, `clinic-db-1`, `clinic-caddy-1`). This deployment adds a **second, separate
stack** in `/opt/handovers`. The only shared piece is the Caddy container that terminates TLS for both
names; the databases, containers, volumes and folders are separate.

```
internet ──► Caddy :443 ──┬─► randevu.classclinic.systems ──► clinic-app:3000      (untouched)
                          └─► it.classclinic.systems      ──► handovers-app:3000   (this stack)
```

---

## 0. DNS (once)

In the DNS panel for `classclinic.systems`, add:

| Type | Name | Value | TTL |
|---|---|---|---|
| A | `it` | `179.67.213.147` | 300 |

Caddy can only obtain a certificate once this resolves. If a proxy (Cloudflare) is in front, it must
allow the HTTP-01 challenge — the simplest is "DNS only" during setup, proxy afterwards.

## 1. The folder and the code

```bash
mkdir -p /opt/handovers && cd /opt/handovers
git clone https://github.com/nourawshar/handovers-sys.git .
```

(Private repo: use a deploy key or a token, not your password.)

## 2. Environment

Create `/opt/handovers/.env` — **never committed**, `chmod 600`:

```bash
POSTGRES_PASSWORD=<openssl rand -base64 24>
JWT_ACCESS_SECRET=<openssl rand -base64 48>
CREDENTIALS_ENC_KEY=<openssl rand -hex 32>
PUBLIC_HOST=it.classclinic.systems
CLINIC_NETWORK=clinic_default
```

`CREDENTIALS_ENC_KEY` must be **copied from the laptop**, not regenerated: it decrypts the account
passwords already stored. If you lose it, those passwords are unreadable. Everything else may be new —
a new `JWT_ACCESS_SECRET` simply logs everyone out.

Confirm the clinic network name:

```bash
docker network ls | grep clinic
```

## 3. Build and start the database

```bash
cd /opt/handovers
docker compose up -d db
docker compose ps
```

## 4. Move the data from the laptop

On the **laptop** (PowerShell):

```powershell
& "C:\Program Files\PostgreSQL\17\bin\pg_dump.exe" -Fc -f handovers.dump "<DATABASE_URL>"
```

Copy `handovers.dump` and the uploads folder to the server (`scp`), then:

```bash
cd /opt/handovers
docker compose exec -T db pg_restore -U handovers -d handovers --no-owner < handovers.dump

# photos into the app's volume (start the app first, section 5, or do it after)
docker compose cp ./uploads/. handovers-app:/app/uploads/
```

The dump carries the row ids, so every printed sticker (`HVS1:ASSET:<uuid>`) still resolves.

## 4a. Never name a service `db`

This app joins the clinic's docker network so Caddy can reach it. The clinic stack already has a service
called `db`, and on a shared network docker's DNS answers to container names — so a service named `db`
here makes the app resolve **the clinic's database** as often as its own. The symptom is Prisma `P1000:
Authentication failed`, with a password that is provably correct, because the password is for the right
database and the connection went to the wrong one.

Services here are therefore named `handovers-db` and `handovers-app`, and `DATABASE_URL` points at
`handovers-db`. Keep it that way when adding services: a short generic name is a name that can collide.

## 4b. If the app reports P1000 (authentication failed)

Postgres applies `POSTGRES_PASSWORD` **only when it initialises an empty data folder**. If the database
was first started with a different password — for example an `.env` that was later regenerated — the
container keeps the old one and the app is refused, while `psql` inside the container still works
(local connections are trusted).

Make the server agree with `.env` instead of recreating the volume:

```bash
docker compose exec -T db psql -U handovers -d handovers \
  -c "ALTER USER handovers WITH PASSWORD '$(grep '^POSTGRES_PASSWORD=' .env | cut -d= -f2)'"
docker compose up -d --force-recreate handovers-app
```

The alternative — `docker compose down -v db` then a fresh restore — also works, but only because a dump
exists. Prefer the ALTER.

## 5. Start the app

```bash
docker compose up -d --build handovers-app
docker compose logs -f app     # expect: prisma migrate deploy → listening on :3000
```

## 6. Put it behind Caddy

Append the block in `deploy/caddy-handovers.Caddyfile` to `/opt/clinic/Caddyfile` — **append, do not
replace**. Back it up first:

```bash
cp /opt/clinic/Caddyfile /opt/clinic/Caddyfile.bak-$(date +%F)
```

Then validate and **reload** (never restart — a reload keeps the appointment site serving):

```bash
docker compose -f /opt/clinic/docker-compose.yml exec -T caddy caddy validate --config /etc/caddy/Caddyfile
docker compose -f /opt/clinic/docker-compose.yml exec -T caddy caddy reload  --config /etc/caddy/Caddyfile
```

If `validate` complains, put the backup back and stop — the appointment app must not go down for this.

## 7. Verify, in this order

1. `https://it.classclinic.systems` → login page, padlock, correct certificate.
2. Log in as an admin.
3. Open **Assets**, scan one printed sticker with the phone camera → the asset opens.
4. Open a handover that has photos → the photo renders (a broken image means `UPLOAD_DIR`/volume).
5. Open **Settings → Backup** and confirm the page loads.
6. `https://randevu.classclinic.systems` → still fine. This is the check that matters most.

## 8. Backups

```bash
chmod +x /opt/handovers/deploy/backup.sh
/opt/handovers/deploy/backup.sh          # prove it runs
crontab -e                               # add:
30 2 * * * /opt/handovers/deploy/backup.sh >> /var/log/handovers-backup.log 2>&1
```

Copy `/opt/handovers/backups` off the server weekly, and keep one `Settings → Backup` file
passphrase-protected somewhere else. A backup that lives only on the machine it protects is not a backup.

## Updating later

```bash
cd /opt/handovers && git pull
docker compose up -d --build handovers-app
```

Migrations run on container start. A rollback is `git checkout <previous-tag>` + the same command, and if
a migration itself was wrong, restore the newest dump into a fresh volume.

---

## Notes that save trouble

- **Never publish the app's port.** Caddy reaches it by name on the `clinic` network. `ports:` in the
  compose file would expose it directly and bypass HTTPS.
- **Never reuse the clinic database.** Different container, different volume. A restore or a version
  upgrade on one must not be able to touch the other.
- The service is named `handovers-app` deliberately: `app` already exists on that network, and two
  containers answering to `app` would make Caddy's upstream ambiguous.

---

## If the appointment site ever shows the handover app

That happened once, during setup: the handover container was named `app`, the same name the clinic's
Caddyfile proxies to, on the same docker network. Docker's DNS answered for whichever container it
picked, so `randevu.classclinic.systems` was served by the handover app.

Immediate fix, ten seconds, no data involved:

```bash
cd /opt/handovers && docker compose down
```

The clinic site comes back the moment nothing else answers to `app`. Then confirm the services are
named `handovers-app` and `handovers-db` (`docker compose ps`) before starting again — the handover app
must never occupy a generic name on a shared network.

---

## The two backups are not interchangeable

`deploy/backup.sh` (and the pulled copy) is a **PostgreSQL dump + a tar of the photo volume**. It is the
whole machine state, unencrypted, restored with `pg_restore` into a database — all or nothing.

`.hvsbackup` from **Settings → Backup** is a **single passphrase-encrypted file** with the business rows
and the photo files inside, restorable **per record** with a preview (create / update / skip / conflict).
It can also be scoped to rooms or departments. It never contains `User` rows, so it cannot rebuild logins.

**Neither file can decrypt account passwords on its own.** Passwords are stored as ciphertext under
`CREDENTIALS_ENC_KEY`, which lives in `/opt/handovers/.env` and is in neither backup. If the VPS is lost,
a restore also needs that key (and `JWT_ACCESS_SECRET`, and the database password) — so keep a copy of
`.env` in a password manager, never in git. Without it the data returns and every account password has
to be re-entered by hand.
