# Repo Memory: `openai/codex`

> Per-repo longitudinal learning for the watch pipeline. Updated after human-gated reviews (never auto-mutated). Fed into LLM triage alongside `notes/codex-harness.md` and `watch/patterns.md`.

## Harness Map
- `codex-rs/core/src/session/` + `tasks/` + `client.rs` — turn loop, mid-turn steering (`sess.input_queue`), turn-scoped WebSocket `ModelClientSession` with `x-codex-turn-state` sticky routing.
- `codex-rs/core/src/compact*.rs` + `async_compaction.rs` + `codex-rs/memories/src/` — 3-tier compaction (local, remote v2, speculative `async_compaction`) and 2-phase DB-leased + git-baselined background memory pipeline.
- `codex-rs/core/src/tools/` + `codex-rs/apply-patch/src/` + `codex-rs/code-mode*/src/` — freeform Lark-grammar `apply_patch` + 4-pass fuzzy matcher, `Arc<RwLock<()>>` parallel/exclusive tool scheduling, BM25 `tool_search`, V8 JS/TS `code_mode` worker.
- `codex-rs/sandboxing/src/` + `linux-sandbox/` + `execpolicy/` + `network-proxy/` + `core/src/guardian/` — `bwrap`+`seccomp`/Seatbelt/RestrictedToken sandboxes, Starlark `execpolicy`, `ToolOrchestrator` escalation retry, Guardian LLM risk reviewer.
- `codex-rs/core/src/agent/` + `codex-rs/hooks/src/` + `codex-rs/protocol/src/` — MultiAgent V2 mailbox tree (`max_threads`), 14-event sync/async hooks, SQ/EQ async protocol.

## Evolution Log
- **2026-11-30 (`1ba4c7b`)**: Initial first-hand deep read logged in `notes/codex-harness.md` and `docs/sources.md#openai-codex`.

## Filter & Signal Lessons
- 130+ Rust workspace crates; `watch_paths` targets core harness crates (`core/src/{session,tasks,tools,unified_exec,guardian,agent}`, `code-mode*`, `sandboxing`, `execpolicy`, `memories`, `hooks`, `protocol`, `exec-server`) while excluding `tui/`, `cli/`, `tests/`, and `.snap` snapshots.
- 300-commit archaeology (2026-12-01, ~40 commits/day): added `codex-rs/rmcp-client/src/**`, `codex-rs/codex-mcp/src/**`, `codex-rs/app-server/src/**`, and `codex-rs/skills/src/**`, and excluded exact `**/tests.rs` (e.g., `session/tests.rs` had 12 test-only commits in 7 days).

## Open Questions / Watch-For
- Whether `code-mode*` crates expand programmatic tool composition or add critical-path timing capture (`parallel.rs:88`).
- Whether pre-turn compaction (`turn.rs:270-273`) fixes under-estimating incoming user input / context diffs.
- Whether MultiAgent V2 adds depth enforcement (`agent_max_depth`) or changes subagent budget/mailbox controls.
- Evolution of Guardian LLM risk reviewer and Starlark `execpolicy` / `bwrap` sandbox escalation retries.
