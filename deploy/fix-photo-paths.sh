#!/usr/bin/env bash
# Photos stored on a Windows machine carry backslashes in Photo.path ("assets\2026-12\x.jpg").
# On Linux that is not a separator, so the app looks for a file whose NAME contains backslashes and
# finds nothing — every image 404s while every file is present. This normalises the column.
#
# Safe to re-run; only rows that still contain a backslash are touched.
set -uo pipefail
cd "$(dirname "$0")/.."

PSQL="docker compose exec -T handovers-db psql -U handovers -d handovers"

echo "── before"
$PSQL -c "select count(*) as photos, count(*) filter (where strpos(path, chr(92)) > 0) as windows_paths from \"Photo\";"

echo "── a few current paths"
$PSQL -At -c "select path from \"Photo\" order by \"createdAt\" desc limit 3;" | sed 's/^/   /'

echo "── normalising"
$PSQL -c "update \"Photo\" set path = replace(path, chr(92), '/') where strpos(path, chr(92)) > 0;"

echo "── after"
$PSQL -c "select count(*) as photos, count(*) filter (where strpos(path, chr(92)) > 0) as windows_paths from \"Photo\";"

echo "── does the app see the files now?"
$PSQL -At -c "select path from \"Photo\" order by \"createdAt\" desc limit 5;" | while IFS= read -r p; do
  [ -z "$p" ] && continue
  if docker compose exec -T handovers-app sh -c "test -f '/app/uploads/$p'" >/dev/null 2>&1; then
    echo "   OK    $p"
  else
    echo "   MISS  $p"
  fi
done
