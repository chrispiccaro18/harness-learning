# Repo Memory: `langchain-ai/open-swe`

> Per-repo longitudinal learning for the watch pipeline. Updated after human-gated reviews (never auto-mutated). Fed into LLM triage alongside `notes/open-swe-harness.md` and `watch/patterns.md`.

## Harness Map
- `mda/agent.py` + `mda/rt/` — shared runtime graph (`model_calls.py` alternating provider retry backoff, `run_prompt.py` 5-tier cache ordering + parallel `ToolMessage` canonical reordering, `run_tools.py` QuickJS `eval` + `search_tools`, `subdir_agents.py` compaction-aware JIT `AGENTS.md`, `outbox.py` transactional outbox, `auto_review.py` hybrid `Jev` reviewer).
- `openswe/` — stateless control plane (`reviewer.py` deterministic pre-loop diff/line-set prep, `credential_scope.py`, `event_claims.py`, `sandboxes/proxy_callback.py` short-lived credential proxy, `agent_api/shell_guards.py` SHA-pinned `--force-with-lease`).
- `docs/tla/` — `SteerRace.tla` formal model of mid-run steer/queue races.
- `evals/` — 5 eval suites (`trajectories`, `reviewer`, `terminal_bench`, etc.).

## Evolution Log
- **2026-11-30 (`8d96298`)**: Initial first-hand deep read logged in `notes/open-swe-harness.md` and `docs/sources.md#langchain-open-swe-robin`.

## Filter & Signal Lessons
- Monorepo splits control plane (`openswe/`), runtime (`mda/`), UI (`ui/`, `desktop/`, `mobile/`), and evals (`evals/`); UI directories are excluded.

## Open Questions / Watch-For
- Changes to `mda/rt/run_prompt.py` canonical reordering, `subdir_agents.py` JIT `AGENTS.md` reload, or QuickJS `slow_eval_seconds` fixes.
- Updates to `SteerRace.tla`, `outbox.py`, or `shell_guards.py`.
