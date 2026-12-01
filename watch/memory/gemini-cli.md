# Repo Memory: `google-gemini/gemini-cli`

> Per-repo longitudinal learning for the watch pipeline. Updated after human-gated reviews (never auto-mutated). Fed into LLM triage alongside `notes/gemini-cli-harness.md` and `watch/patterns.md`.

## Harness Map
- `packages/core/src/{policy,safety,confirmation-bus,sandbox}/` — numeric tier-banded TOML policy engine (`tier + priority/1000`), default-deny Plan Mode layer (`plan.toml`) + static tool removal / schema rewriting, `web-tree-sitter` shell AST policy + `bwrap`/Seatbelt OS sandboxes.
- `packages/core/src/{agent,agents,core,scheduler}/` — agent loop, tool scheduler, loop detection, subagents.
- `packages/core/src/{context,prompts,services,skills}/` — 4 static memory scopes + Tier-3 JIT subdirectory `GEMINI.md`, tool spillover (40k/64KB), backward-FIFO tool masking (50k/30k), 2-pass `<state_snapshot>` compression.
- `packages/core/src/{tools,hooks,mcp}/` + `evals/` — tool registry, hooks, MCP, behavioral eval specs.

## Evolution Log
- **2026-11-30 (`60f8082`)**: Initial first-hand deep read logged in `notes/gemini-cli-harness.md` and `docs/sources.md#google-gemini-cli`.

## Filter & Signal Lessons
- `watch`-tier repo (slower merge cadence between batches); watches `packages/core/src/**` and `evals/**` while ignoring `packages/cli/**`, mocks, and tests.

## Open Questions / Watch-For
- Changes to Plan Mode static tool removal / `setTools()` cache invalidation tradeoff, shell AST wrapper parsing, or backward-FIFO tool-output masking thresholds.
