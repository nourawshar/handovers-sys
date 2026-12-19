#!/usr/bin/env bash
# Build the production .env for /opt/handovers.
#
# Usage:  bash deploy/make-env.sh <64-hex CREDENTIALS_ENC_KEY> [public host] [clinic network]
#
# The key is passed as an argument because it is the ONE value that cannot be generated here: it has
# to be the key the stored account passwords were last re-encrypted with. Everything else is fresh,
# and hex on purpose — the database password is embedded in a postgres:// URL, where a base64 slash
# or plus would split the URL and produce a connection error that looks like a wrong password.
set -euo pipefail
cd "$(dirname "$0")/.."

KEY="${1:-}"

# No argument? Ask, with the input hidden — a 64-char secret pasted as a command-line argument
# ends up in ~/.bash_history in plain text, which is exactly where it should not be.
if [ -z "$KEY" ]; then
  printf 'Paste the 64-hex CREDENTIALS_ENC_KEY (input is hidden): ' >&2
  # /dev/tty keeps the secret out of shell history; the stdin fallback keeps the script usable when
  # there is no terminal (CI, a pipe, `bash -c`).
  read -rs KEY < /dev/tty 2>/dev/null || read -rs KEY || true
  printf '\n' >&2
fi
PUBLIC_HOST_ARG="${2:-it.classclinic.systems}"
NETWORK_ARG="${3:-clinic_default}"

if [ -f .env ]; then
  echo "refusing to overwrite an existing .env — move it aside first (mv .env .env.old)" >&2
  exit 1
fi
if [ "${#KEY}" -ne 64 ] || printf '%s' "$KEY" | grep -qvE '^[0-9a-fA-F]{64}$'; then
  echo "usage: bash deploy/make-env.sh <64 hex characters> [public host] [network]" >&2
  echo "  the key must be 64 hex chars — the one your accounts are encrypted with" >&2
  exit 1
fi

umask 077
{
  printf 'POSTGRES_PASSWORD=%s\n' "$(python3 -c 'import secrets;print(secrets.token_hex(24))')"
  printf 'JWT_ACCESS_SECRET=%s\n' "$(python3 -c 'import secrets;print(secrets.token_hex(48))')"
  printf 'CREDENTIALS_ENC_KEY=%s\n' "$KEY"
  printf 'PUBLIC_HOST=%s\n' "$PUBLIC_HOST_ARG"
  printf 'CLINIC_NETWORK=%s\n' "$NETWORK_ARG"
} > .env
chmod 600 .env

echo ".env written (chmod 600). Shape, with no values shown:"
awk -F= '{ printf "  %-22s %s chars\n", $1, length($2) }' .env
