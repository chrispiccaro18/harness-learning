# External Repo Watch Pipeline

Monitors high-signal external LLM harness repositories for **harness-relevant** changes (the loop, tools, context/compaction, caching, permissions/sandboxing, subagents, evals) while filtering out UI, packaging, locale, and support-issue churn.

## Commands

```bash
npm run watch                              # check all repos (dry-run; does not advance cursors)
npm run watch -- --repo codex              # check a single repo (writes YYYY-MM-DD-codex.md)
npm run watch -- --no-triage               # deterministic collection + dossier only ($0 LLM cost)
npm run watch -- --advance                 # advance state/watch-state.json & append watch/history.jsonl
npm run watch:meta                         # synthesize convergences + Top-3 Track B picks across all handoffs
npm run watch:meta -- --model claude-opus-5-5  # optional stronger model (or META_MODEL=...) for weekly meta pass
npm run watch:eval                         # grade triage prompt against watch/eval/opencode-sample.json
npm run watch:record -- --repo opencode --id commit:0d11353 --outcome integrated --note "..." --log-memory
```

Requires `gh auth status` (GitHub CLI). If `.env` has `ANTHROPIC_API_KEY`, Haiku (`MODEL`, default `claude-haiku-5-5`) runs structured JSON triage and records raw traces to `traces/raw/watch-*.jsonl`.

## 3-Tier Escalation Ladder

| Tier | Trigger | Output |
|---|---|---|
| **Tier 0 (quiet)** | `total_score < 5` | One-line summary; skips triage and digest body. |
| **Tier 1 (digest)** | `5 <= total_score < 25` | Filtered code (`weight 1.0`), releases (`0.9`), PRs (`0.4`), and dual-gated issues (`0.2`) → LLM-readable Markdown + JSON sidecar in `scratch/digests/YYYY-MM-DD.{md,json}`. |
| **Tier 2 (deep dossier)** | `total_score >= 25`, GitHub Compare truncated at 300 files, or actionable triage verdict | Updates a shallow, zero-blob bare mirror (`state/mirrors/<repo>.git`, `--depth=500`, tree-only `--name-status`, auto-rebuilt if `> 50 MiB`), maps every watched commit to its harness subsystem, enriches top PRs with watched file patches, and writes `scratch/dossiers/<repo>-<range>.{md,json}`. Built *before* triage when score/truncation triggers so triage sees all subsystems. |

Whenever triage flags actionable items (`revisit` or `new-idea`), the pipeline also generates a self-contained **Agent Handoff Packet** in `scratch/handoffs/<repo>-<range>.{md,json}` with per-file prioritized patches fetched via the GitHub Commit/PR APIs (keeping local mirrors blob-free at ~1–5 MiB/repo), Harness Lab integration targets (`npm run new` commands), and per-finding `npm run watch:record` close-out commands.

Running `npm run watch:meta` reads all latest `scratch/handoffs/*.json` packets, `watch/patterns.md`, and open `*Revisit when*` triggers in `docs/sources.md` to emit a cross-repo synthesis in `scratch/meta/YYYY-MM-DD.{md,json}` (convergences, Top-3 Track B lab experiment picks, and proposed `watch/patterns.md` additions).

## Longitudinal Learning Store (`watch/`)

Committed files in `watch/` persist learning across runs without auto-mutating `notes/` or `docs/sources.md`:

- [`watchlist.json`](watchlist.json) — watched repos, pinned `seed_sha`, harness `subsystems`, `watch_paths`, `ignore_paths`, keywords, and tier thresholds.
- `memory/<repo>.md` — per-repo Harness Map, Evolution Log, Filter & Signal Lessons, and Open Questions (fed into triage).
- [`patterns.md`](patterns.md) — cross-repo harness patterns framed as options with tradeoffs (fed into triage so Haiku tags matching items with `pattern_tag`).
- [`decisions.jsonl`](decisions.jsonl) — append-only per-finding dispositions (`integrated`, `experimented`, `deferred`, `noise`). Settled IDs are suppressed from future triage prompts and handoff packets; `deferred` items stay active.
- `history.jsonl` *(created on `--advance`)* — append-only run metrics log across all watched repos.
- [`eval/opencode-sample.json`](eval/opencode-sample.json) — balanced golden triage fixture (`must_flag` vs. `must_skip`) graded by `npm run watch:eval`.

Local mutable cursors (`state/watch-state.json`), bare git mirrors (`state/mirrors/`), digests, dossiers, handoffs (`scratch/`), and raw triage traces (`traces/raw/`) are all gitignored.
