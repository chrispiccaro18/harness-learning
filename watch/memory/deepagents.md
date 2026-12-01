# Repo Memory: `langchain-ai/deepagents`

> Per-repo longitudinal learning for the watch pipeline. Updated after human-gated reviews (never auto-mutated). Fed into LLM triage alongside `notes/deepagents-harness.md` and `watch/patterns.md`.

## Harness Map
- `libs/deepagents/deepagents/` — ordered middleware pipeline (`graph.py`, `DeltaChannel`), zero-prose prompt + model-specific `HarnessProfile`, proactive tool-result spill (20k tokens + 5+5 head/tail), non-destructive event-based compaction (`summarization.py`, `_drop_bound_reasoning`), mid-conversation inline tool disclosure, `FilesystemPermission` symlink/glob gate, `isolated` vs. cached-prefix `mode="fork"` subagents, `RubricMiddleware`.
- `libs/code/deepagents_code/` — CLI harness (`mcp_middleware.py`, `approval_mode.py`, `unicode_security.py`, `skills/trust.py`, `output_truncation.py`).
- `libs/evals/` — 136 evals + external benchmark adapters.

## Evolution Log
- **2026-11-30 (`865eacb`)**: Initial first-hand deep read logged in `notes/deepagents-harness.md` and `docs/sources.md#langchain-deepagents`.

## Filter & Signal Lessons
- Clean Python package layout under `libs/`; excluding `tests/` isolates middleware, profile, subagent, and eval changes cleanly.

## Open Questions / Watch-For
- Graduation or cache-safety fixes for experimental `mode="fork"` subagents and `_tool_disclosure.py`.
- New `HarnessProfile` shims across Claude/Codex/open-weight models and `RubricMiddleware` iteration limits.
