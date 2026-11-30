# `NVIDIA/auto-ontology`: First-Hand Harness Analysis

- **Repository:** [`NVIDIA/auto-ontology`](https://github.com/NVIDIA/auto-ontology) (Apache-2.0, Python 3.12+ / FastAPI / FastMCP / Next.js / PostgreSQL 17 + `pgvector` + `pg_trgm`)
- **Pinned commit:** `a00a390604be56e06ef317dbeedcf725e05c572d` (`a00a390`, committed `2026-11-30`)
- **Read first-hand:** `2026-11-30` (`auto_ontology/retrieval/text_to_sql/react/`, `auto_ontology/semantic/`, `auto_ontology/catalog/diff.py`, `auto_ontology/ingestion_service/semantic_scheduler.py`, `auto_ontology/retrieval/entity_coverage/`, `mcp/auto_ontology_mcp/`, `skills/nvidia-ontology-query/BENCHMARK.md`, `docs/architecture.md`)
- **Evidence kind:** *described* (outside, NVIDIA; architecture, prompts, guardrails, and 193 test files inspected directly; BEAVER/BIRD-Interact `#1` claims run in separate `NVIDIA/auto-ontology-eval`) + *measured* (NVSkills 15-task skill-uplift benchmark in `BENCHMARK.md` and inline BEAM observation-cap ablation in `react/config.py:72-73`)

## Tradeoffs Summary (Through the Lens of Harness Lab)

| Design Choice | What It Buys | What It Costs / Open Tension | Related Lesson |
|---|---|---|---|
| **Zero-schema start + deterministic `tables_not_shown` gate** (`react/prompts.py:90`, `react/run_sql.py:307-337`) | Hard-enforces lookup-before-query inside the ReAct loop: the model starts with no schema and `run_sql`/`submit` reject any table not previously returned by `retrieve`, preventing hallucinated or uncontextualized table reads. | Enforces *table* retrieval, not *metric/definition* retrieval: once a table is in view, a model can still compute raw arithmetic on a column instead of adopting a named `SqlAttribute` ("revenue"), though default `retrieve` searches all four kinds (`term`, `attribute`, `definition`, `analysis`) together. | [`04 · Tool design`](../docs/guides/tool-design.md), [`05 · Vocabulary`](../docs/guides/vocabulary.md), [`06 · Control`](../docs/guides/control.md) |
| **Hybrid `pgvector` + `pg_trgm` substring + SQL-view graph (`join_path_edge`)** (`alembic/.../c778a7d94c20:13-43,69-86`, `react/catalog.py:21-40`) | No separate graph DB to operate: Postgres holds catalog/ontology tables, trigram GIN indexes catch cryptic schema codes (`CDSCode`, `T-BIL`) embeddings miss, and `join_path_edge` computes join paths on the fly. | Vectors live in a runtime-managed `vdb` schema (`langchain_postgres`) outside Alembic migrations; `join_path_edge` view is hand-maintained outside Alembic table diffs. | [`05 · Vocabulary`](../docs/guides/vocabulary.md), [Phase 3](../docs/syllabus.md#phase-3-customer-ops-orchestrator) |
| **Data-confirmed semantic FK inference + term-family partitioning** (`semantic/semantic_fk.py:11-36`, `semantic/term_families.py:5-32`) | Inferred FKs are confirmed via distinct-value containment and a live SQL join returning >=1 row; prefix-based term families (`OLD_ROOMS` vs `NEW_ROOMS`) prevent cross-copy FK links and surface `SIMILAR` warnings. | Live warehouse probes can be slow (>300s noted on one DB) and require disabling (`PREVENT_SEMANTIC_FK_DB_QUERIES`) on cost-sensitive warehouses, leaving LLM picks unconfirmed. | [`05 · Vocabulary`](../docs/guides/vocabulary.md), [`06 · Control`](../docs/guides/control.md) |
| **Append-only incremental compilation (`fetch_all_tables_without_term`) vs. full reset** (`semantic/pipeline.py:15`, `catalog/diff.py:128-150`, `docs/architecture.md:188-194`) | Preserves human edits to existing terms across 24h scheduled recompilations; catalog diffing refreshes source-owned `table_type`/`pk` while protecting UI-curated `description`. | Staleness trap: placeholder `fallback` terms permanently block recompilation until hand-edited or reset; schema changes on already-compiled tables don't re-trigger term extraction; `select_semantic_fk_join_defaults` re-runs every pass and overwrites manual default-join toggles. | [`06 · Control`](../docs/guides/control.md) (`06c`), [Phase 3](../docs/syllabus.md#phase-3-customer-ops-orchestrator) |
| **One-shot soft-retry hard guardrails (`fanout.py`, `empty_result.py`)** (`react/fanout.py:34-36`, `react/empty_result.py:19-25`) | Rejects a suspicious `submit` *once* with concrete evidence (repeated join keys from profiling, or single-filter live probes for 0-row queries) and accepts the exact same SQL on the second attempt—catching silent SQL bugs without deadlocking legitimate empty/detail-grain answers. | Costs an extra LLM turn (and up to 12 DB probes per empty query) on false positives; both checks are **off by default**, and empty-result probing is skipped on charged connectors. | [`04 · Tool design`](../docs/guides/tool-design.md), [`06 · Control`](../docs/guides/control.md) (`06b`), [`07 · Evals`](../docs/guides/evals.md) |
| **Short system prompt + code-enforced SQL rules** (`react/prompts.py:7-15`, `react/run_sql.py:54-88,250-284`) | Avoids prompt bloat ("rule blocks in the writer prompt lost accuracy every time they were measured") and keeps trajectories clean for RL training; `sqlglot` AST walk blocks writes/locks and side-effecting PG functions. | Output column ordering and result-shape expectations cannot be checked statically, so `SHORT_ANSWER_RULES` (`prompts.py:183-219`) still reintroduces a dense prose rule block when exact positional grading is enabled. | [`04 · Schemas`](../docs/guides/schemas.md), [`06 · Control`](../docs/guides/control.md), [`07 · Evals`](../docs/guides/evals.md) |
| **Curated 9-tool read-only MCP allow-list vs. 87-route OpenAPI spec** (`mcp/auto_ontology_mcp/tools.py:5-19,60-133`, `server.py:44-84`) | Prevents tool-count degradation and intentionally omits raw schema/column browsers so external agents must work through glossary terms; `INSTRUCTIONS` advertise `check_readiness` → `search_terms` → `check_answerable` → `ask_question`. | External MCP agents are steered only by soft `INSTRUCTIONS`—nothing stops them from jumping straight to `ask_question` or skipping `search_terms` on plain-English words; write/publish workflows must fall back to the Next.js REST gateway. | [`04 · Tool design`](../docs/guides/tool-design.md), [`05 · Vocabulary`](../docs/guides/vocabulary.md), [`07 · Evals`](../docs/guides/evals.md) |
| **Pre-flight entity coverage (`check_answerable`) + AST 3-tier provenance (`retrieved` / `reference` / `executed`)** (`entity_coverage/agents/coverage.py:5-118`, `react/provenance.py:5-45`) | Cheaply grades `covered / total` entities (PII excluded) before paying tens of seconds for `ask_question`; deterministically tracks whether saved analyses were shown, heuristically mirrored, or AST-equivalently executed. | Built-in Chat skips `check_answerable`; `reference` provenance is heuristic (requires >=1 `WHERE`/`HAVING` predicate); certification flags (`certified`) have 0 effect on retrieval (`docs/architecture.md:195-196`). | [`07 · Evals`](../docs/guides/evals.md) (`07g`), [Phase 3](../docs/syllabus.md#phase-3-customer-ops-orchestrator) |

---

## Architecture & Concrete Mechanisms

### 1. Semantic Compilation & Staleness Upkeep
- **Single-Postgres stack (`alembic/.../c778a7d94c20`):** Relational catalog/ontology tables in `public`, SQL view `join_path_edge`, `pg_trgm` GIN indexes on 9 tables for cryptic identifiers, and `vdb` `pgvector` schema managed by `langchain_postgres`.
- **Per-table & cross-table compilation (`semantic/pipeline.py`, `visit_enter.py`, `compile.py`):** 3 table workers under a 6-inflight LLM semaphore with `_OrderedCommitQueue` for deterministic naming; samples up to 1,000 rows (`distinct_ratio >= 0.95` uniqueness, `<= 25` low-cardinality distinct values, 3-failure `_SamplingCircuitBreaker`), partitions prefix-separated twin schemas (`term_families.py`), and confirms inferred semantic FKs with live SQL joins (`semantic_fk.py`).
- **24h incremental upkeep (`catalog/diff.py:76-150`, `semantic_scheduler.py`):** Diffs schema incrementally while preserving UI-curated `description`; only compiles tables without a `Term` (`fetch_all_tables_without_term`), though post-compile cross-table stages (including `select_semantic_fk_join_defaults`) re-run every 24h.

### 2. Plain-Python ReAct Loop, Lookup Gate & MCP Boundary
- **Plain-Python ReAct loop (`react/loop.py:5-15,301-499`):** Zero LangGraph so production trajectories equal RL rollouts; zero sub-LLMs inside tools (`react/catalog.py:17-19`). Default 24-call budget; identical repeated calls short-circuit while still incrementing `calls` (`467-473`); `last_turn` rebinds tools to the answering tool only (`392-410`).
- **Hard table grounding (`react/run_sql.py:307-337`):** Zero schema upfront; `run_sql`/`submit` reject any unretrieved table: `"Not in view: {table}. Retrieve it (its exact name works) before using it."` (`334-335`). `retrieve` searches `term`, `attribute`, `definition`, and `analysis` simultaneously (`pgvector` + `pg_trgm` + 1-hop graph expansion, capped at 6 new tables and 8,000 chars).
- **One-shot soft-retry guardrails (`fanout.py:34-36`, `empty_result.py:19-25`):** Rejects suspicious `submit` once with profiled fanout evidence or up to 12 single-filter probes for 0-row queries, and accepts unchanged SQL on resubmit.
- **Curated 9-tool read-only MCP (`mcp/auto_ontology_mcp/tools.py:5-19,60-133`):** Exposes 9 of 87 routes, deliberately omitting raw schema browsers (`"a tool that lists schemas or columns invites an agent to bypass it"`, `tools.py:15-17`), and forwards caller OAuth bearer tokens while stripping `x-api-key`.

---

## Tests, Benchmarks & Verified Limitations

- **Tests:** `193` Python test files including `ScriptedModel` + `FakeCatalog` + `:memory:` `SQLiteConnector` (`tests/react_fakes.py:16-106`) and `test_pii_canaries.py`.
- **Measured data:**
  - *NVSkills 15-task skill-uplift benchmark (`skills/nvidia-ontology-query/BENCHMARK.md`, 1 run/task):* Claude Code correctness `53.3% → 98.7%` at `+45.8%` tokens; Codex `58.7% → 94.7%` at `+262.9%` tokens (skewed by one `+2,354%` outlier).
  - *BEAM observation-cap ablation (`react/config.py:72-73`):* `8,000` chars scored `0.828` vs. `24,000` chars `0.868`.
  - *BEAVER / BIRD-Interact `#1` claims* run in external `NVIDIA/auto-ontology-eval`.
- **Verified limitations:**
  1. `_usage_score()` in `sql_attribute_suggester.py:69-118` unconditionally returns `0.0` (known regex mismatch preserved on purpose).
  2. Placeholder `fallback` terms permanently block recompilation; schema changes on compiled tables don't re-trigger extraction; `select_semantic_fk_join_defaults` overwrites manual default-join toggles every 24h.
  3. Certification flags have 0 occurrences in `auto_ontology/retrieval/` (UI metadata only).
  4. High-value guardrails (`fanout`, `empty_result`, semantic compilation, PII tagging) are all **off by default**.
  5. FastAPI (`:3001`) trusts `x-auto-ontology-user-id` and ingestion (`:3002`) has no auth (private network required behind Next.js `:3000`).

---

## How It Expands Harness Lab's Tradeoff Map

1. **Zero-schema start + hard `retrieve`-before-use gate ([`05 · Vocabulary`](../docs/guides/vocabulary.md), [Phase 3](../docs/syllabus.md#phase-3-customer-ops-orchestrator)):** Fourth option for large glossaries beside `05a`'s in-prompt, resolve-tool, and forgiving-tool setups—making table lookup structurally mandatory inside the loop while still leaving metric-definition adoption soft once a table is in view.
2. **One-shot soft-retry hard guardrails ([`06 · Control`](../docs/guides/control.md)):** Middle ground between soft prompt warnings and unconditional hard blocks for checks with legitimate false positives (0-row queries, intentional detail-grain sums).
3. **Edit-preserving incremental compilation vs. aggressive gardening ([`06 · Control`](../docs/guides/control.md), [Phase 3](../docs/syllabus.md#phase-3-customer-ops-orchestrator)):** Contrasts directly with [`poteto/brainmaxxing`](brainmaxxing-harness.md) and OpenAI's doc-gardening PRs—protecting human edits at the cost of stuck `fallback` terms and unrefreshed schema changes.
4. **Pre-flight answerability (`check_answerable`) ([`07 · Evals`](../docs/guides/evals.md)):** Cheap embedding+sample-value coverage gate ahead of an expensive agent loop.

---

## Related Repos, Papers & Tools Referenced

- **[`NVIDIA/auto-ontology-eval`](https://github.com/NVIDIA/auto-ontology-eval)** & **[`NVIDIA-NeMo/Gym`](https://github.com/NVIDIA-NeMo/Gym)** — companion eval harness.
- **BIRD-Interact**, **BEAVER**, **Apache Ossie**, **KumoRFM**, **`sqlglot`**, **FastMCP**, **`pgvector`**, **`pg_trgm`**.
