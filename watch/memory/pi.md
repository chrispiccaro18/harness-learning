# Repo Memory: `earendil-works/pi`

> Per-repo longitudinal learning for the watch pipeline. Updated after human-gated reviews (never auto-mutated). Fed into LLM triage alongside `notes/pi-harness.md` and `watch/patterns.md`.

## Harness Map
- `packages/ai/src/` — multi-provider layer (`transformMessages()`, cross-model thinking/tool-ID translation, strict-tool caps).
- `packages/agent/src/` — core agent loop, diff-based `SystemMessage.sections` + `toolsAdded`/`toolsRemoved` deltas, `CacheWarmer`.
- `packages/coding-agent/src/{core,modes}/` + `examples/extensions/` — minimal 4-tool CLI (`read`, `bash`, `edit`, `write`), tree-structured append-only JSONL sessions, non-destructive compaction, extension patterns (`permission-gate`, `plan-mode`, `subagent`, `handoff`).
- `packages/codemode/src/` + `packages/mcp/src/` — background MCP connect + deferred QuickJS/`djs` `codemode` with BM25 `searchTools()`.
- `packages/durable/src/` + `packages/chord/src/` — crash-durable checkpointed agent runtime.

## Evolution Log
- **2026-11-30 (`b64d80094`)**: Initial first-hand deep read logged in `notes/pi-harness.md` and `docs/sources.md#mario-zechner-pi`.

## Filter & Signal Lessons
- Monorepo includes non-coding-agent commits (`ERNDL-*`) and TUI changes; `watch_paths` scopes strictly to `packages/{ai,agent,codemode,mcp,durable,chord,evals}/src/**` and `packages/coding-agent/src/{core,modes}/**`.

## Open Questions / Watch-For
- Evolution of `CacheWarmer` heuristics and `SystemMessage.sections` / `declareToolChanges` prefix-preserving deltas.
- Changes in `packages/durable/` or `packages/codemode/` (`djs`/QuickJS) vs. `openclaw`'s internalized fork.
