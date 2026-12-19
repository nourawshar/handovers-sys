#!/usr/bin/env bash
# Does the password inside the app container's DATABASE_URL match POSTGRES_PASSWORD in .env?
# Prints lengths and short hashes only — never a secret.
set -uo pipefail
cd "$(dirname "$0")/.."

PW="$(grep -E '^POSTGRES_PASSWORD=' .env | head -1 | cut -d= -f2-)"
CID="$(docker compose ps -aq handovers-app | head -1)"

if [ -z "$CID" ]; then
  echo "no app container found — run: docker compose up -d handovers-app" >&2
  exit 1
fi

APP_URL="$(docker inspect "$CID" --format '{{range .Config.Env}}{{println .}}{{end}}' | sed -n 's/^DATABASE_URL=//p')"
APP_PW="$(printf '%s' "$APP_URL" | sed -e 's|^[a-z]*://||' -e 's|^[^:]*:||' -e 's|@.*||')"

echo "container:            $(docker inspect "$CID" --format '{{.Name}} {{.State.Status}}')"
echo
echo ".env  POSTGRES_PASSWORD  length ${#PW}   sha $(printf '%s' "$PW" | sha256sum | cut -c1-12)"
echo "app   DATABASE_URL pw    length ${#APP_PW}   sha $(printf '%s' "$APP_PW" | sha256sum | cut -c1-12)"
echo
if [ "$PW" = "$APP_PW" ]; then
  echo "RESULT: identical — the container has the right password, so the failure is elsewhere."
else
  echo "RESULT: DIFFERENT — the container was built with an older .env."
  echo "        Fix: docker compose up -d --force-recreate handovers-app   (with .env present in this directory)"
fi

echo
echo "URL shape, password masked:"
printf '%s\n' "$APP_URL" | sed -e 's|://\([^:]*\):[^@]*@|://\1:***@|'
