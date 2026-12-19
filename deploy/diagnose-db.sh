#!/usr/bin/env bash
# Why does the app get P1000? Measure, do not guess.
#
# Prints, in order:
#   1. how many POSTGRES_PASSWORD lines .env has, and the length of the first
#   2. the password length the APP actually received in its DATABASE_URL
#   3. whether the database accepts a TCP + password login with the .env value
#   4. the role's password encryption setting and the hba rules that apply to host connections
#
# No secret is printed — only lengths and yes/no.
set -uo pipefail
cd "$(dirname "$0")/.."

line() { printf '\n── %s\n' "$1"; }

line "1. .env"
echo "POSTGRES_PASSWORD lines: $(grep -c '^POSTGRES_PASSWORD=' .env)"
PW="$(grep -E '^POSTGRES_PASSWORD=' .env | head -1 | cut -d= -f2-)"
echo "first value length:      ${#PW}"
echo "POSTGRES_USER:           $(grep -E '^POSTGRES_USER=' .env | cut -d= -f2- || echo '(unset → handovers)')"
echo "POSTGRES_DB:             $(grep -E '^POSTGRES_DB=' .env | cut -d= -f2- || echo '(unset → handovers)')"

line "2. what the app container received"
docker compose exec -T handovers-app sh -c '
  u="$DATABASE_URL"
  rest="${u#*://}"
  user="${rest%%:*}"
  pass="${rest#*:}"
  pass="${pass%%@*}"
  hostpart="${rest#*@}"
  echo "user:            $user"
  echo "password length: ${#pass}"
  echo "host/db:         ${hostpart%%\?*}"
'

line "3. TCP + password login, using the .env value"
docker compose exec -T handovers-db sh -c "PGPASSWORD='$PW' psql -h 127.0.0.1 -U handovers -d handovers -c 'select 1 as ok'" \
  && echo "RESULT: the database ACCEPTS the .env password" \
  || echo "RESULT: the database REJECTS the .env password"

line "4. role + hba"
docker compose exec -T handovers-db psql -U handovers -d handovers -c \
  "select rolname, rolcanlogin from pg_roles where rolname = 'handovers';" 2>&1 | head -5
docker compose exec -T handovers-db sh -c "grep -vE '^#|^$' /var/lib/postgresql/data/pg_hba.conf | tail -8"
