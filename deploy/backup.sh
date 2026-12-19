#!/usr/bin/env bash
# Nightly backup: the database and the photo volume, kept 14 days.
#
# Install on the server (cron, 02:30 UTC):
#   30 2 * * * /opt/handovers/deploy/backup.sh >> /var/log/handovers-backup.log 2>&1
#
# What it protects against: a bad delete, a broken migration, a failed upgrade. It does NOT protect
# against the disk dying — copy /opt/handovers/backups somewhere else weekly, and keep one copy of
# the app's own encrypted .hvsbackup off the server (Settings → Backup) as the passphrase-protected
# second line of defence.

set -euo pipefail

STACK_DIR="${STACK_DIR:-/opt/handovers}"
OUT_DIR="${OUT_DIR:-$STACK_DIR/backups}"
KEEP_DAYS="${KEEP_DAYS:-14}"
DB_SERVICE="${DB_SERVICE:-handovers-db}"
DB_USER="${POSTGRES_USER:-handovers}"
DB_NAME="${POSTGRES_DB:-handovers}"

mkdir -p "$OUT_DIR"
STAMP="$(date -u +%Y-%m-%d_%H%M)"

cd "$STACK_DIR"

# 1. The database — custom format, restorable with pg_restore, ids and sequences included.
docker compose exec -T "$DB_SERVICE" pg_dump -U "$DB_USER" -Fc "$DB_NAME" > "$OUT_DIR/db-$STAMP.dump"
# pg_dump writes diagnostics to stdout if it fails mid-stream, which would leave a small, corrupt
# file that looks like a backup. A real dump of this stack is hundreds of KB; refuse anything tiny.
if [ "$(stat -c %s "$OUT_DIR/db-$STAMP.dump")" -lt 10000 ]; then
  echo "backup FAILED: db-$STAMP.dump is only $(stat -c %s "$OUT_DIR/db-$STAMP.dump") bytes" >&2
  rm -f "$OUT_DIR/db-$STAMP.dump"
  exit 1
fi

# 2. The photos — a tar of the named volume, without stopping the app.
docker run --rm \
  -v handovers_uploads:/data:ro \
  -v "$OUT_DIR":/backup \
  busybox tar czf "/backup/uploads-$STAMP.tar.gz" -C /data .

# 3. Anything older than KEEP_DAYS goes.
find "$OUT_DIR" -name 'db-*.dump' -mtime "+$KEEP_DAYS" -delete
find "$OUT_DIR" -name 'uploads-*.tar.gz' -mtime "+$KEEP_DAYS" -delete

echo "$(date -u +%FT%TZ) backup ok: db-$STAMP.dump ($(du -h "$OUT_DIR/db-$STAMP.dump" | cut -f1)), uploads-$STAMP.tar.gz"
