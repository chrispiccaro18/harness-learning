# Repo Memory: `NVIDIA/auto-ontology`

> Per-repo longitudinal learning for the watch pipeline. Updated after human-gated reviews (never auto-mutated). Fed into LLM triage alongside `notes/auto-ontology-harness.md` and `watch/patterns.md`.

## Harness Map
- `auto_ontology/retrieval/` — plain-Python ReAct text-to-SQL loop, zero-schema start + hard `tables_not_shown` retrieve gate, one-shot soft-retry guardrails (`fanout.py`, `empty_result.py`), AST provenance, pre-flight `check_answerable`.
- `auto_ontology/semantic/` + `catalog/` + `ingestion_service/` — hybrid `pgvector` + `pg_trgm` + `join_path_edge` view, data-confirmed semantic FKs, term-family partitioning, 24h incremental compilation (`fetch_all_tables_without_term`).
- `mcp/` — curated 9-tool read-only MCP allow-list over the semantic layer.
- `skills/` — `nvidia-ontology-query` skill & NVSkills 15-task benchmark.

## Evolution Log
- **2026-11-30 (`a00a390`)**: Initial first-hand deep read logged in `notes/auto-ontology-harness.md` and `docs/sources.md#nvidia-auto-ontology`.

## Filter & Signal Lessons
- Focused non-coding semantic-layer harness directly relevant to Phase 3 (`customer-ops` shared glossary upkeep & curated read-only tools); ignores `frontend/` and test suites.

## Open Questions / Watch-For
- Whether `fanout.py` / `empty_result.py` one-shot rejections remain off by default or get turned on / calibrated.
- Fixes to incremental compilation staleness (`fallback` placeholder terms, overwriting manual default-join toggles) and metric-definition adoption vs. raw column arithmetic.
