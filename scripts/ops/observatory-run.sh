#!/usr/bin/env bash
# Twice-weekly Observatory pipeline runner on spain (Mon/Thu 06:00).
#
# Runs `watch-repos.ts --advance` (Haiku triage + optional local Ollama shadow
# comparison) followed by `watch-meta.ts`, writing all mutable state, mirrors,
# digests, handoffs, comparisons, and meta briefs under $OBSERVATORY_DIR
# (default /srv/observatory) so /srv/harness-lab/repo stays read-only.

set -euo pipefail

REPO="${RIOJA_REPO:-/srv/harness-lab/repo}"
OBS_DIR="${OBSERVATORY_DIR:-/srv/observatory}"

mkdir -p "$OBS_DIR/state" "$OBS_DIR/scratch" "$OBS_DIR/traces/raw"

echo "$(date -Iseconds) observatory: starting watch-repos (workDir=$OBS_DIR, shadow=${WATCH_SHADOW_OLLAMA_MODEL:-off})"
/usr/bin/node "$REPO/scripts/watch-repos.ts" --advance --work-dir "$OBS_DIR"

echo "$(date -Iseconds) observatory: starting drift check"
/usr/bin/node "$REPO/scripts/observatory/drift.ts" --work-dir "$OBS_DIR" || echo "$(date -Iseconds) observatory: WARN drift check exited non-zero"

echo "$(date -Iseconds) observatory: deriving field trace counters"
/usr/bin/node "$REPO/scripts/observatory/counters.ts" --work-dir "$OBS_DIR" || echo "$(date -Iseconds) observatory: WARN field counters exited non-zero"

if ls "$OBS_DIR/scratch/handoffs/"*.json >/dev/null 2>&1; then
  echo "$(date -Iseconds) observatory: starting watch-meta"
  /usr/bin/node "$REPO/scripts/watch-meta.ts" --work-dir "$OBS_DIR"
else
  echo "$(date -Iseconds) observatory: no handoff packets found; skipping watch-meta"
fi

echo "$(date -Iseconds) observatory: done"
