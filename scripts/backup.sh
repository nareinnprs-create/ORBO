#!/usr/bin/env bash
#
# Snapshot the ORBO database and the two secrets that make a restore possible, then rotate old
# snapshots. D7: the backup exists, the rotation exists, and KEY_ENCRYPTION_KEY policy is stated
# here because a dump without the key that encrypted the credentials in it restores nothing useful.
#
#   scripts/backup.sh [--out DIR] [--keep N] [--env FILE]
#
# What is written, all under DIR (default: .backups/<UTC timestamp>/):
#   orbo.dump            pg_dump custom format (restore with pg_restore)
#   env.backup           the deployment's .env file (mode 0600): holds BETTER_AUTH_SECRET,
#                        KEY_ENCRYPTION_KEY, DATABASE_URL and provider secrets
#   manifest.txt         what was taken, when, sizes and checksums
#
# Secrets never go to stdout. The directory is created 0700 and files 0600. Rotation keeps the
# newest N timestamped directories (default 14) and never removes anything outside DIR.
#
# KEY_ENCRYPTION_KEY POLICY (D7): the key is not in the database and not in any dump. Lose it and
# every vault credential and every registered SSO config in the dump is unreadable; rotate it only
# through the documented re-encrypt path. Keep env.backup with the same care as the key itself,
# preferably in a separate offline location from orbo.dump.
#
# Requires: pg_dump matching the server's major version on PATH, or ORBO_PG_DUMP naming it.
# Exit codes: 0 ok, 2 usage/config, 1 backup failed (nothing rotated, no partial snapshot kept).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$ROOT/.backups"
KEEP=14
ENV_FILE="$ROOT/.env"

usage() {
  sed -n '2,24p' "$0" | sed 's/^# \{0,1\}//'
}

while [ $# -gt 0 ]; do
  case "$1" in
    --out) OUT="${2:?--out needs a directory}"; shift 2 ;;
    --keep) KEEP="${2:?--keep needs a number}"; shift 2 ;;
    --env) ENV_FILE="${2:?--env needs a file}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "backup: unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done

case "$KEEP" in
  ''|*[!0-9]*|0) echo "backup: --keep must be a positive whole number" >&2; exit 2 ;;
esac

if [ ! -f "$ENV_FILE" ]; then
  echo "backup: env file not found: $ENV_FILE" >&2
  exit 2
fi

# Read one value from the env file without sourcing it (sourcing executes arbitrary shell).
env_value() {
  local key="$1" line
  line="$(grep -E "^[[:space:]]*${key}=" "$ENV_FILE" | tail -n 1 || true)"
  line="${line#*=}"
  line="${line%\"}"; line="${line#\"}"
  line="${line%\'}"; line="${line#\'}"
  printf '%s' "$line"
}

DATABASE_URL_VALUE="${ORBO_BACKUP_DATABASE_URL:-$(env_value DATABASE_URL)}"
if [ -z "$DATABASE_URL_VALUE" ]; then
  echo "backup: DATABASE_URL is not set in $ENV_FILE (or ORBO_BACKUP_DATABASE_URL)" >&2
  exit 2
fi

PG_DUMP="${ORBO_PG_DUMP:-pg_dump}"
if ! command -v "$PG_DUMP" >/dev/null 2>&1; then
  echo "backup: pg_dump not found (set ORBO_PG_DUMP or install the postgres client)" >&2
  exit 1
fi

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
TARGET="$OUT/$STAMP"
if [ -e "$TARGET" ]; then
  echo "backup: $TARGET already exists; wait a second and retry" >&2
  exit 1
fi

umask 077
mkdir -p "$OUT"
mkdir -p "$TARGET"
chmod 700 "$TARGET"

cleanup() {
  if [ "${DONE:-0}" != "1" ]; then
    rm -rf "$TARGET"
  fi
}
trap cleanup EXIT

# Custom format (-Fc) is compressed, restorable selectively, and checksummed by pg_restore.
if ! "$PG_DUMP" --format=custom --no-owner --no-privileges \
  --file="$TARGET/orbo.dump" "$DATABASE_URL_VALUE"; then
  echo "backup: pg_dump failed; no snapshot kept" >&2
  exit 1
fi

cp "$ENV_FILE" "$TARGET/env.backup"
chmod 600 "$TARGET/env.backup" "$TARGET/orbo.dump"

{
  echo "created_at=$STAMP"
  echo "host=$(hostname)"
  echo "dump_bytes=$(wc -c < "$TARGET/orbo.dump" | tr -d ' ')"
  echo "env_bytes=$(wc -c < "$TARGET/env.backup" | tr -d ' ')"
  if command -v sha256sum >/dev/null 2>&1; then
    echo "dump_sha256=$(sha256sum "$TARGET/orbo.dump" | cut -d' ' -f1)"
    echo "env_sha256=$(sha256sum "$TARGET/env.backup" | cut -d' ' -f1)"
  elif command -v shasum >/dev/null 2>&1; then
    echo "dump_sha256=$(shasum -a 256 "$TARGET/orbo.dump" | cut -d' ' -f1)"
    echo "env_sha256=$(shasum -a 256 "$TARGET/env.backup" | cut -d' ' -f1)"
  fi
} > "$TARGET/manifest.txt"
chmod 600 "$TARGET/manifest.txt"

DONE=1

# Rotation: only timestamp-named directories under OUT, newest KEEP kept. LC_ALL=C so the sort is
# the same on every host; anything not matching the pattern is left alone.
SNAPSHOTS="$(find "$OUT" -mindepth 1 -maxdepth 1 -type d -printf '%f\n' \
  | grep -E '^[0-9]{8}T[0-9]{6}Z$' | LC_ALL=C sort || true)"
COUNT="$(printf '%s\n' "$SNAPSHOTS" | grep -c . || true)"
if [ "$COUNT" -gt "$KEEP" ]; then
  REMOVE=$((COUNT - KEEP))
  printf '%s\n' "$SNAPSHOTS" | head -n "$REMOVE" | while IFS= read -r name; do
    [ -n "$name" ] || continue
    rm -rf "${OUT:?}/$name"
    echo "backup: rotated out $name"
  done
fi

echo "backup: wrote $TARGET (kept $KEEP of $COUNT)"
