# Repo Memory: `openclaw/openclaw`

> Per-repo longitudinal learning for the watch pipeline. Updated after human-gated reviews (never auto-mutated). Fed into LLM triage alongside `notes/openclaw-harness.md` and `watch/patterns.md`.

## Harness Map
- `packages/agent-core/src/` — internalized Pi agent loop, parallel tool calls, mid-turn steering, arguments-only tool-repeat guard (note@3, stop@20).
- `packages/ai/src/` + `src/provider-runtime/` — internalized provider transport & streaming adapters.
- `src/agents/embedded-agent-runner/` + `src/context-engine/` — outer attempt loop, cache-TTL frozen tool-result projection, 3-region system prompt manifest (`stable`/`dynamic`/`runtime`), `AGENTS.md` 45/35/15 policy-digest truncation.
- `src/memory/` + `src/memory-host-sdk/` + `extensions/memory-core/src/` — pre-compaction delta-only memory flush and 3-phase calibrated cron "Dreaming" (`light`/`deep`/`rem`, `minScore: 0.75`).
- `src/security/` + `src/agents/tool-policy*.ts` + `src/agents/sandbox/` — external-content delimiter/homoglyph/special-token wrapping, taint attenuation, 8-layer tool policy pipeline, two-phase exec approvals, Docker/Podman/SSH sandboxing with dynamic `agent -> session` escalation.
- `src/agents/subagents/` + `src/acp/` + `src/agents/auth-profiles/` — lineage-tracked subagents (`depth < 5`), `WeakMap` run receipts, model-scoped transient cooldowns + `stickyRateLimitFallback`.

## Evolution Log
- **2026-11-30 (`198cb20d`)**: Initial first-hand deep read logged in `notes/openclaw-harness.md` and `docs/sources.md#openclawopenclaw`.
- **2026-12-01 (`pr:#210125`, experimented)**: Haiku 5.5 (n=3/cell, 30 runs): unattended A->B->A + arg-jitter leaked 2 sends/run in 3/3 args-repeat runs vs 0/3 under effect-budget (cap=1, releasing failed calls), while 3-ticket fanout saw effect-budget block 2/3 legitimate sends (0/3 vs 3/3 for args-repeat and intent-budget); interactive chats sent 0/12 duplicates (experiments/02-limit-repeated-actions-by/README.md)

## Filter & Signal Lessons
- 68k-file monorepo with heavy channel/extension/UI churn; `watch_paths` intentionally scopes tightly to the core harness subsystems listed above (excluding channel integrations, UI/TUI, tests, and docs).
- Fast-moving `main` branch hits GitHub Compare API's 300-file cap within ~24h; rely on Tier-2 local blobless mirror for untruncated subsystem diffs.
- 300-commit archaeology (2026-12-01, ~200 commits/day): `memory-host-sdk` migrated to `packages/memory-host-sdk/src/**` (watch for `src/` → `packages/` moves); also added `src/agents/worktrees/**`, `embedded-agent-subscribe*.ts`, and `agent-bundle-mcp-runtime-shared.ts`, and excluded `**/*.test-support.ts`.

## Open Questions / Watch-For
- Whether the arguments-only tool-repeat guard evolves to detect `A -> B -> A -> B` oscillations or outcome-based loops.
- Whether sandbox defaults change from opt-in (`mode: "off"`) or fix the `allow: []` allow-all legacy policy foot-gun.
- How cache-TTL tool-result projection (`tool-result-truncation.ts`) interacts with newer provider caching semantics or compaction.
- Changes to taint attenuation (`external-content.ts`, `dangerous-tools.ts`) or 8-layer tool-policy composition.
