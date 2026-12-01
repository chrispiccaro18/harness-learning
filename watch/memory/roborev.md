# Repo Memory: `kenn-io/roborev`

> Per-repo longitudinal learning for the watch pipeline. Updated after human-gated reviews (never auto-mutated). Fed into LLM triage alongside `notes/roborev-harness.md` and `watch/patterns.md`.

## Harness Map
- `internal/{agent,agenthook,sandbox,prompt}/` — strict-mode agent wrappers, `nono` + `systemd-run` cgroup sandbox (`CODEX_PHANTOM` credential proxy), `PostToolUse`/`Stop` interactive `agent-hook`, observation-driven error classifier (`limit.go`).
- `internal/{daemon,storage,proctrack}/` — SQLite job queue (`retry_not_before` WAL-contention backoff), bounded output ring buffers, post-commit coalescing, `BudgetRouter` daily reserve routing.
- `internal/{review,autofix,goalreview}/` + `cmd/roborev/refine*.go` — worktree-isolated `refine` loop + heuristic stall tracker.
- `internal/{config,mcpserver}/` — branch-scoped A/B experiments (`ExperimentDefinition`) and MCP server.

## Evolution Log
- **2026-11-30 (`3582c9ab`)**: Initial first-hand deep read logged in `notes/roborev-harness.md` and `docs/sources.md#kenn-ioroborev`.

## Filter & Signal Lessons
- `watch`-tier Go repo; ignores `*_test.go` and Svelte `web/**` frontend.

## Open Questions / Watch-For
- Fixes to provider-routing env var scrubbing (`OPENAI_BASE_URL`/`ANTHROPIC_BASE_URL`) in untrusted CI, `refine_stall.go` stall detection, and `BudgetRouter` cost rules.
