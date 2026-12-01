# Repo Memory: `NousResearch/hermes-agent`

> Per-repo longitudinal learning for the watch pipeline. Updated after human-gated reviews (never auto-mutated). Fed into LLM triage alongside `notes/hermes-agent-harness.md` and `watch/patterns.md`.

## Harness Map
- `run_agent.py` + `agent/conversation_loop*.py` + `agent/turn_*.py` — phased turn loop, persist-before-execute tool rounds, path-overlap parallel batching, `IterationBudget` with PTC refunds.
- `agent/context_compressor*.py` + `agent/prompt_caching*.py` — auxiliary-model middle compaction, adaptive `auto` 5m→1h cache TTL, one-shot summary cache suppression.
- `agent/*memory*.py` + `agent/background_review*.py` + `agent/curator*.py` + `tools/memory_tool*.py` — frozen-snapshot curated memory, background-fork review, inactivity Curator archiving stale skills.
- `tools/code_execution*.py` + `tools/tool_search*.py` + `tools/file_operations*.py` + `tools/approval*.py` — `execute_code` PTC, 3-tool progressive disclosure, 10-strategy fuzzy `patch_replace` + V4A, Guardian LLM + 3-denial circuit breaker.
- `evals/` — compaction recall and agent eval suites.

## Evolution Log
- **2026-11-30 (`c700d85c`)**: Initial first-hand deep read logged in `notes/hermes-agent-harness.md` and `docs/sources.md#nousresearch-hermes-agent`.

## Filter & Signal Lessons
- High commit velocity and active helper migrations between `tools/` and `agent/`; ignores browser/voice/video/tts/image-gen/billing files to stay focused on harness mechanics.

## Open Questions / Watch-For
- Whether persist-before-execute (`turn_tool_round.py`) or path-overlap batching (`tool_dispatch_helpers.py`) changes semantics as `tools/` helpers move into `agent/`.
- Route-specific `auto` prompt-cache TTL clamps and whether background-fork review changes its cancellation handshake.
- `evals/compaction/` measurements on middle compaction vs. tool-output pruning.
