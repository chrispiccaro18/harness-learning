# Repo Memory: `stablyai/orca`

> Per-repo longitudinal learning for the watch pipeline. Updated after human-gated reviews (never auto-mutated). Fed into LLM triage alongside `notes/orca-harness.md` and `watch/patterns.md`.

## Harness Map
- `src/shared/orchestration/` + `src/main/runtime/` + `src/main/workspaces/` — SQLite Run/Task DAG/Dispatch/Mailbox engine, 20-commit stale-base guard, 3-failure circuit breaker, strict pane-identity completion.
- `src/shared/worktree/` + `src/main/ephemeral-vm/` — one Git worktree per parallel agent (`sharedDirectories`, `.worktreeinclude`) + optional ephemeral VM.
- `src/main/daemon/` + `src/main/pty/` — out-of-process PTY daemon with atomic socket handover and 30m agent hibernation/resume.
- `src/main/agent-hooks/` + `src/main/claude/` + `src/shared/claude-*.ts` — dual-channel loopback HTTP + OSC 7501 hooks, 3-party approvals (`allow_once` / `personOnly`), wire-ordered Claude permission ladder.
- `src/main/bots/` + `src/main/memory/` + `src/main/mcp-servers/` — Markdown bot homes (`SOUL.md`, `MEMORY.md`), host-relayed MCP credentials.

## Evolution Log
- **2026-11-30 (`4821bdf7`)**: Initial first-hand deep read logged in `notes/orca-harness.md` and `docs/sources.md#stablyai-orca`.

## Filter & Signal Lessons
- Large Electron ADE monorepo with 20+ CLI connector adapters and heavy UI (`src/renderer/`); `watch_paths` intentionally ignores `src/renderer/**` and unrelated integration/UI folders.

## Open Questions / Watch-For
- Whether `merge_ready` remains unhandled or adds automated worktree merge/conflict resolution.
- Whether blocking pre-tool hooks expand beyond Claude Code POSIX (`agent.tool.before`).
- Changes to `hibernation` resume or `ephemeral-vm` isolation guarantees.
