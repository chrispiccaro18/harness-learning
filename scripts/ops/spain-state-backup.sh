#!/usr/bin/env bash
# Daily operational state backup on `spain` into RAID-1 `/srv/archive/backups/`.
#
# Installed on `spain` at `/usr/local/sbin/spain-state-backup.sh` and run as
# `agent-worker` via `spain-archive-backup.timer` (03:15 daily; see
# `docs/cluster-logging.md`).
#
# Design:
# - Refuses to run if `/srv/archive` is not mounted (when
#   `SPAIN_BACKUP_REQUIRE_MOUNT=1`, the default) so an unmounted RAID array can
#   never accidentally fill root `/`.
# - Mirrors `/srv/chorizo`, `/srv/observatory`, `/srv/traces`, `/srv/agents`,
#   and `/srv/harness-lab/repo/state` non-destructively (no `--delete` on
#   traces/chorizo), plus `$REPO/docs/queue.jsonl` and online `sqlite3 .backup`
#   snapshots for any `*.sqlite` files under `$REPO`.
# - Excludes private SSH keys (`.ssh/`), `job.env`, `lock/`, `**/worktree*`,
#   `*.pem`, `*.key`, and `.env` files so secrets and transient worktrees never
#   land in general archive directories.
# - Writes an atomic ISO-8601 UTC timestamp to `$BACKUP_ROOT/.last-success`
#   which `manchego` checks for backup freshness (> 36h -> amber).

set -euo pipefail

ARCHIVE_MOUNT="${SPAIN_ARCHIVE_MOUNT:-/srv/archive}"
BACKUP_ROOT="${SPAIN_BACKUP_ROOT:-${ARCHIVE_MOUNT}/backups}"
REQUIRE_MOUNT="${SPAIN_BACKUP_REQUIRE_MOUNT:-1}"

REPO="${SPAIN_REPO_ROOT:-/srv/harness-lab/repo}"
SRC_CHORIZO="${SPAIN_SRC_CHORIZO:-/srv/chorizo}"
SRC_OBSERVATORY="${SPAIN_SRC_OBSERVATORY:-/srv/observatory}"
SRC_TRACES="${SPAIN_SRC_TRACES:-/srv/traces}"
SRC_AGENTS="${SPAIN_SRC_AGENTS:-/srv/agents}"
SRC_REPO_STATE="${SPAIN_SRC_REPO_STATE:-${REPO}/state}"

log() {
  printf '%s spain-state-backup: %s\n' "$(date -Iseconds)" "$*"
}

if [ "$REQUIRE_MOUNT" = "1" ]; then
  if ! mountpoint -q "$ARCHIVE_MOUNT"; then
    log "ERROR: $ARCHIVE_MOUNT is not mounted; refusing to write backups onto root filesystem"
    exit 1
  fi
fi

mkdir -p "$BACKUP_ROOT/repo-state"

sync_dir() {
  local src="$1"
  local dest="$2"
  shift 2
  if [ ! -d "$src" ]; then
    log "skip missing $src"
    return 0
  fi
  mkdir -p "$dest"
  rsync -a \
    --exclude='.ssh/' \
    --exclude='.ssh/id_*' \
    --exclude='*.pem' \
    --exclude='*.key' \
    --exclude='.env' \
    --exclude='.env.*' \
    "$@" \
    "${src%/}/" "${dest%/}/"
  log "synced $src -> $dest"
}

sync_dir "$SRC_CHORIZO" "$BACKUP_ROOT/chorizo" \
  --exclude='job.env' \
  --exclude='lock/' \
  --exclude='**/worktree*'
sync_dir "$SRC_OBSERVATORY" "$BACKUP_ROOT/observatory"
sync_dir "$SRC_TRACES" "$BACKUP_ROOT/traces"
sync_dir "$SRC_AGENTS" "$BACKUP_ROOT/agents"
sync_dir "$SRC_REPO_STATE" "$BACKUP_ROOT/repo-state"

# Snapshot docs/queue.jsonl from the canonical repo checkout
if [ -f "$REPO/docs/queue.jsonl" ]; then
  cp -p "$REPO/docs/queue.jsonl" "$BACKUP_ROOT/repo-state/queue.jsonl"
  log "copied $REPO/docs/queue.jsonl -> $BACKUP_ROOT/repo-state/queue.jsonl"
fi

# Online SQLite snapshots for any *.sqlite DBs under $REPO (maxdepth 3, excluding node_modules)
if [ -d "$REPO" ] && command -v sqlite3 >/dev/null 2>&1; then
  while IFS= read -r db; do
    [ -n "$db" ] || continue
    base="$(basename "$db")"
    sqlite3 "$db" ".backup '$BACKUP_ROOT/repo-state/${base}'"
    log "sqlite3 backup $db -> $BACKUP_ROOT/repo-state/${base}"
  done < <(find "$REPO" -maxdepth 3 -name '*.sqlite' -not -path '*/node_modules/*' 2>/dev/null || true)
fi

STAMP="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
STAMP_FILE="$BACKUP_ROOT/.last-success"
printf '%s\n' "$STAMP" > "${STAMP_FILE}.tmp"
mv "${STAMP_FILE}.tmp" "$STAMP_FILE"
log "done (last-success=$STAMP)"
