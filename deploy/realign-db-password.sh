#!/usr/bin/env bash
# Make the running database accept the POSTGRES_PASSWORD that is in .env.
#
# Why this is needed: the postgres image applies POSTGRES_PASSWORD only when it initialises an EMPTY
# data folder. A container created from an earlier .env keeps the old password forever, so the app is
# refused (Prisma P1000) while `psql` inside the container still works — local connections are trusted.
#
# Safe to re-run: ALTER USER is idempotent, and it touches only that one role's password.
set -euo pipefail
cd "$(dirname "$0")/.."

if [ ! -f .env ]; then
  echo "no .env here ($(pwd))" >&2
  exit 1
fi

PW="$(grep -E '^POSTGRES_PASSWORD=' .env | head -1 | cut -d= -f2-)"
if [ -z "$PW" ]; then
  echo "POSTGRES_PASSWORD is missing or empty in .env" >&2
  exit 1
fi

DB_USER="$(grep -E '^POSTGRES_USER=' .env | head -1 | cut -d= -f2- || true)"
DB_USER="${DB_USER:-handovers}"
DB_NAME="$(grep -E '^POSTGRES_DB=' .env | head -1 | cut -d= -f2- || true)"
DB_NAME="${DB_NAME:-handovers}"

echo "realigning the password for role '$DB_USER' in database '$DB_NAME' …"
docker compose exec -T handovers-db psql -U "$DB_USER" -d "$DB_NAME" -v ON_ERROR_STOP=1 \
  -c "ALTER USER \"$DB_USER\" WITH PASSWORD '$PW'"

echo "recreating the app so it picks up .env …"
docker compose up -d --force-recreate handovers-app

echo
echo "waiting 8s, then the last log lines:"
sleep 8
docker compose logs --tail=15 handovers-app
