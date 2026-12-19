#!/usr/bin/env bash
# pull-backup.sh — run this on YOUR machine (Linux/macOS/WSL), not on the server.
#
#   ./deploy/pull-backup.sh                      # → ./backups-local/<timestamp>/
#   OUT_DIR=/mnt/d/Backups ./deploy/pull-backup.sh
#
# Asks the server to build a backup, copies the two files down, and verifies the copy by sha256.
# Nothing is deleted on the server. The Windows equivalent is pull-backup.ps1.
set -euo pipefail

SERVER="${SERVER:-root@179.67.213.147}"
REMOTE_DIR="${REMOTE_DIR:-/opt/handovers}"
OUT_DIR="${OUT_DIR:-./backups-local}"

STAMP="$(date +%Y-%m-%d_%H%M)"
DEST="$OUT_DIR/$STAMP"
mkdir -p "$DEST"

echo "1/4  building the backup on $SERVER ..."
ssh "$SERVER" "cd $REMOTE_DIR && bash deploy/backup.sh"

echo "2/4  finding the newest two files ..."
mapfile -t NAMES < <(ssh "$SERVER" "ls -1t $REMOTE_DIR/backups | head -2")
[ "${#NAMES[@]}" -gt 0 ] || { echo "could not list $REMOTE_DIR/backups" >&2; exit 1; }

echo "3/4  downloading to $DEST"
for name in "${NAMES[@]}"; do
  [ -z "$name" ] && continue
  scp -q "$SERVER:$REMOTE_DIR/backups/$name" "$DEST/"
done

echo "4/4  verifying the copy ..."
fail=0
for f in "$DEST"/*; do
  [ -e "$f" ] || continue
  remote="$(ssh "$SERVER" "sha256sum $REMOTE_DIR/backups/$(basename "$f")" | awk '{print $1}')"
  local_sum="$(sha256sum "$f" | awk '{print $1}')"
  if [ -n "$remote" ] && [ "$remote" = "$local_sum" ]; then
    printf '     OK   %s  %s\n' "$(basename "$f")" "$(du -h "$f" | cut -f1)"
  else
    printf '     FAIL %s\n' "$(basename "$f")"; fail=1
  fi
done
[ "$fail" -eq 0 ] || { echo "a file did not match the server — do not trust this copy" >&2; exit 1; }

echo
echo "Backup is on this machine: $DEST"
