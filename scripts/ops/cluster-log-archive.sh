#!/usr/bin/env bash
# Nightly pull-based cluster log & trace archival onto spain's /srv/archive RAID-1.
#
# Installed on spain at /usr/local/sbin/cluster-log-archive.sh and run as
# `agent-worker` via cluster-log-archive.timer (see docs/cluster-logging.md).
#
# Design:
# - Pull-only over Tailscale SSH (workers and portugal never push to spain).
# - Non-destructive on /srv/archive (keeps rotated/compressed files even after
#   hosts rotate them locally).
# - Best-effort per host so one offline host never blocks archiving the others.

set -euo pipefail

ARCHIVE_ROOT="${CLUSTER_ARCHIVE_ROOT:-/srv/archive/hosts}"
RETENTION_DAYS="${CLUSTER_JOURNAL_RETENTION_DAYS:-90}"
SSH_KEY="${CLUSTER_SSH_KEY:-/srv/chorizo/.ssh/id_ed25519}"
SSH_KNOWN_HOSTS="${CLUSTER_SSH_KNOWN_HOSTS:-/srv/chorizo/.ssh/known_hosts}"
SSH_USER="${CLUSTER_SSH_USER:-chris}"
YESTERDAY="$(date -d 'yesterday' +%F)"

SSH_OPTS=(-o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=5 -o ServerAliveCountMax=2)
if [ -r "$SSH_KEY" ]; then
  SSH_OPTS+=(-i "$SSH_KEY" -o IdentitiesOnly=yes)
fi
if [ -r "$SSH_KNOWN_HOSTS" ]; then
  SSH_OPTS+=(-o "UserKnownHostsFile=$SSH_KNOWN_HOSTS")
fi
RSYNC_SSH="ssh ${SSH_OPTS[*]}"

log() {
  printf '%s cluster-log-archive: %s\n' "$(date -Iseconds)" "$*"
}

archive_local_journal() {
  local dir="$ARCHIVE_ROOT/spain/journal"
  local out="$dir/${YESTERDAY}.log.gz"
  mkdir -p "$dir"
  if [ -s "$out" ]; then
    log "spain journal for $YESTERDAY already archived"
    return 0
  fi
  if journalctl --since "$YESTERDAY 00:00:00" --until "$YESTERDAY 23:59:59" --no-pager 2>/dev/null | gzip -9 > "${out}.tmp"; then
    mv "${out}.tmp" "$out"
    log "archived spain journal -> $out"
  else
    rm -f "${out}.tmp"
    log "WARN: failed to export spain journal for $YESTERDAY"
  fi
}

archive_remote_journal() {
  local host="$1"
  local dir="$ARCHIVE_ROOT/$host/journal"
  local out="$dir/${YESTERDAY}.log.gz"
  mkdir -p "$dir"
  if [ -s "$out" ]; then
    log "$host journal for $YESTERDAY already archived"
    return 0
  fi
  if ssh "${SSH_OPTS[@]}" "${SSH_USER}@${host}" \
    "journalctl --since '${YESTERDAY} 00:00:00' --until '${YESTERDAY} 23:59:59' --no-pager" 2>/dev/null \
    | gzip -9 > "${out}.tmp"; then
    if [ -s "${out}.tmp" ]; then
      mv "${out}.tmp" "$out"
      log "archived $host journal -> $out"
    else
      rm -f "${out}.tmp"
      log "WARN: empty journal output from $host for $YESTERDAY"
    fi
  else
    rm -f "${out}.tmp"
    log "WARN: could not pull journal from $host"
  fi
}

pull_remote_dir() {
  local host="$1"
  local remote_dir="$2"
  local dest_dir="$3"
  mkdir -p "$dest_dir"
  if rsync -a --timeout=30 -e "$RSYNC_SSH" "${SSH_USER}@${host}:${remote_dir}/" "${dest_dir}/" 2>/dev/null; then
    log "synced ${host}:${remote_dir} -> ${dest_dir}"
  else
    log "WARN: rsync skipped/failed for ${host}:${remote_dir}"
  fi
}

# 1. Local spain journal snapshot
archive_local_journal

# 2. GPU workers: cheese-agent traces (/srv/traces) + daily journal
for host in france italy; do
  pull_remote_dir "$host" "/srv/traces" "$ARCHIVE_ROOT/$host/traces"
  archive_remote_journal "$host"
done

# 3. Edge proxy (portugal): Caddy logs + daily journal
pull_remote_dir "portugal" "/var/log/caddy" "$ARCHIVE_ROOT/portugal/caddy"
archive_remote_journal "portugal"

# 4. Prune archived journals older than RETENTION_DAYS
find "$ARCHIVE_ROOT" -path "*/journal/*.log.gz" -type f -mtime "+${RETENTION_DAYS}" -delete 2>/dev/null || true
log "done (retention=${RETENTION_DAYS}d)"
