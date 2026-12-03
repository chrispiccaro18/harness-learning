# `langchain-ai/openevals` & `langchain-ai/agentevals`: First-Hand Harness Analysis

- **Repositories:**
  - [`langchain-ai/openevals`](https://github.com/langchain-ai/openevals) (`v0.2.5`, Python + JS/TS, ~95 source/test files across `llm.py`, `prompts/`, `simulators/`, `code/`, `json/`, `trajectory/`, `graph/`) — **pinned commit `999e3251d6093314e139b33ab9fe206720acab90` (`999e325`, committed `2026-11-29`)**
  - [`langchain-ai/agentevals`](https://github.com/langchain-ai/agentevals) (`v0.0.9` Py / `v0.0.7` JS, ~40 source/test files across `trajectory/` and `graph_trajectory/`) — **pinned commit `946ad15b9f2ce9bc9843edd2bb773bd07d78ca7e` (`946ad15`, committed `2026-07-13`)**
- **Structural relationship:** `openevals` has **absorbed `agentevals`'s entire `trajectory/` module** (Python & JS/TS) and fixed 4 bugs present in `agentevals` (input-dict mutation, swapped matcher args in `subset`/`unordered`, `None == None` missing-key false positives, and missing `system` param on `create_trajectory_llm_as_judge`). Only `graph_trajectory/` (LangGraph `StateSnapshot` / subgraph / `__interrupt__` extraction) remains unique to `agentevals`.
- **Read first-hand:** `2026-11-30` (`openevals`: `python/openevals/{llm.py,json/match.py,simulators/{multiturn,prebuilts}.py,code/{base,pyright,e2b/*}.py,trajectory/,prompts/,graph/__init__.py}`, `js/src/code/typescript.ts`, `python/tests/conftest.py`; `agentevals`: `python/agentevals/{trajectory/*,graph_trajectory/*}`)
- **Evidence kind:** *described* and *argued* (outside, LangChain; full evaluator code, prompts, and mixed offline/live tests inspected; no published judge-calibration or inter-rater agreement benchmarks in either repo)

## Tradeoffs Summary (Through the Lens of Harness Lab)

| Design Choice | What It Buys | What It Costs / Open Tension | Related Lesson |
|---|---|---|---|
| **Structured-output judge with `reasoning` before `score` + forced tail anchor** (`openevals/llm.py:113-122`) | Guarantees parseable scores (`boolean` / `choices` / `continuous`) and forces chain-of-thought before committing to the score token. | Requires provider structured-output support (`with_structured_output` or OpenAI `json_schema`); `continuous=True` sets no JSON-schema `minimum`/`maximum` bounds (`llm.py:99-104`), and `choices` silently overrides `continuous`. | [`07 · Evals`](../docs/guides/evals.md), [`08 · Providers`](../docs/guides/providers.md) |
| **4-mode deterministic trajectory matching (`strict`, `unordered`, `subset`, `superset`) + per-tool arg overrides** (`openevals/trajectory/`, `agentevals/trajectory/`) | Zero-cost, fast, reproducible tool-call regression checks; separates "must call these tools" (`superset`) from "must not call extra tools" (`subset`) with per-tool arg matchers. | Brittle to valid alternative plans; `strict` ignores all message text & tool outputs (`strict.py:36-76`); greedy first-match in `_is_trajectory_superset` can fail valid matchings under non-exact arg matchers; shallow top-level key matching only. | [`07 · Evals`](../docs/guides/evals.md) |
| **Hybrid exact + per-key LLM JSON matcher (`create_json_match_evaluator`)** (`openevals/json/match.py:169-203, 269-315`) | Exact fields cost zero tokens and have zero variance; fuzzy fields get per-key rubrics and dynamic JSON schemas; supports list-of-dicts (`ordered`, `superset`, `subset`, `same_elements`). | With `aggregator=None`, each rubric key triggers a separate LLM call (`match.py:607-666`); `same_elements` uses exact-multiset pre-pass then greedy fallback; needs `_EMPTY_RECORD_KEY` sentinel so `{}` isn't dropped. | [`07 · Evals`](../docs/guides/evals.md) |
| **Role-inverted multi-turn user simulation (`run_multiturn_simulation`)** (`openevals/simulators/{multiturn,prebuilts}.py`) | Tests stateful multi-turn agents dynamically without hand-writing every turn; hides internal tool calls (`_is_internal_message`) and strips Responses-API reasoning blocks (`_strip_unsupported_blocks`). | App must track thread state via `thread_id` (receives only latest user message, contradicting docstring); evaluator exceptions are caught and `print()`-swallowed (`multiturn.py:284-285`); simulated user adds a second source of LLM variance. | [`07 · Evals`](../docs/guides/evals.md), [`08 · Providers`](../docs/guides/providers.md) |
| **Local static typecheck (suppressing missing imports) vs. E2B sandboxed install + execution** (`openevals/code/{base,pyright,e2b/*}.py`, `js/src/code/typescript.ts`) | Local Pyright/TS runs in milliseconds with zero cloud infra; E2B microVM installs AST-extracted imports via `uv`/`pip` and executes untrusted code safely. | Local checkers explicitly ignore `reportMissingImports` / `"Cannot find module"`, missing hallucinated packages; E2B adds cloud latency/infra and `execution.py` checks only exit code 0. | [`07 · Evals`](../docs/guides/evals.md), [`06 · Control`](../docs/guides/control.md) |
| **LangGraph `StateSnapshot` recursive graph-trajectory extraction** (`agentevals/graph_trajectory/utils.py:17-122`) | Captures node-level execution steps across nested subgraphs (`checkpoint_ns`) and `__interrupt__` / `__resuming__` HITL boundaries. | Tightly coupled to LangGraph internals; keeps only `messages[-1]` per turn (`utils.py:39-44`, crashing on empty lists) and leaves `trajectory["inputs"]` permanently `[]` (`utils.py:21-25`). | [`07 · Evals`](../docs/guides/evals.md), [`09 · Composition`](../docs/guides/composition.md) |
| **Experimental DAG evaluator `Graph` (`@node`, `LLM`, `DecisionModel`)** (`openevals/graph/__init__.py`) | Composes deterministic extractors, LLM judges, and typed classifiers with static output-key and cycle checks before any model call. | Experimental, Python-only, zero tests in repo, tightly coupled to LangSmith `Run`/`Example` context. | [`07 · Evals`](../docs/guides/evals.md), [`09 · Composition`](../docs/guides/composition.md) |

---

## Concrete Architecture & Mechanisms

### 1. Structured-Output LLM-as-Judge (`openevals/llm.py`)
- **Reasoning-before-score schema (`python/openevals/llm.py:113-122`):**
  > `"reasoning": {"type": "string", "description": "A human-readable explanation of the score. You MUST end the reasoning with a sentence that says: Thus, the score should be: SCORE_YOU_ASSIGN."}`
  `score` follows `reasoning` in `json_schema["properties"]` (`required = ["reasoning", "score"]`). Few-shot `<example>` blocks append to the last user message (`llm.py:37-78`). Dual client path supports LangChain `BaseChatModel.with_structured_output(...)` (`llm.py:276-295`) or direct OpenAI `response_format={"type": "json_schema", ..., "strict": True}` (`llm.py:302-346`).
- **Prebuilt rubrics (`openevals/prompts/*`):** 26+ transparent f-string rubrics (`<Rubric>`, `<Instruction(s)>`, `<Reminder>`, XML variables). `RAG_GROUNDEDNESS_PROMPT` (`rag/groundedness.py:38`) enforces context-only truth even when context conflicts with common knowledge.

### 2. Trajectory Grading (`openevals/trajectory/` & `agentevals/`)
- **4 deterministic modes (`trajectory/match.py`, `strict.py`, `unordered.py`, `subset.py`, `superset.py`):** `strict` compares message count, roles, and per-turn tool-call presence/args (ignoring text content and tool outputs). `unordered`, `subset`, and `superset` flatten tool calls across all messages and reduce to greedy `_is_trajectory_superset` matching (`utils.py:96-135`).
- **Trajectory LLM-as-judge (`trajectory/llm.py`):** Serializes trajectories into XML `<role>`, `<tool_call><name>...</name><arguments>...</arguments></tool_call>`, `<tool_result>` blocks for reference-based or reference-free grading.
- **LangGraph `graph_trajectory/` (`agentevals/graph_trajectory/utils.py:17-122`):** Walks `graph.get_state_history(config)` and nested `checkpoint_ns` subgraphs, prefixing subgraph nodes and injecting `"__interrupt__"` / `"__resuming__"` sentinels.

### 3. Hybrid JSON Matching, Multi-Turn Simulation & Code Evaluators (`openevals`)
- **Hybrid JSON (`json/match.py:169-203, 269-315`):** Exact-matches keys not in `exclude_keys` or `rubric`, synthesizes a per-key JSON schema for rubric keys, and runs an exact-multiset pre-pass before greedy fallback on `same_elements` lists of dicts.
- **Multi-turn simulation (`simulators/multiturn.py:53-68, 227-271`; `simulators/prebuilts.py:11-15, 88-109`):** Filters internal tool calls (`_is_internal_message`), inverts `user` <-> `assistant` roles so the simulated user LLM plays the user, strips Responses-API `"reasoning"` / `"function_call"` blocks, and stops on `max_turns` or `stopping_condition(trajectory, turn_counter=...)`.
- **Code evaluators (`code/base.py:24-106`, `code/pyright.py:23-31`, `code/e2b/{execution,pyright}.py`):** 3-way code extraction (`"none"`, `"markdown_code_blocks"`, `"llm"` via `ExtractCode`/`NoCode` tools); local Pyright/TS suppresses missing-import errors; E2B extracts imports via AST, installs with `uv`/`pip`, and executes/typechecks inside a Firecracker sandbox.

---

## Tests, Fake-Model Coverage & Verified Bugs / Doc-vs-Code Gaps

- **Fake-model coverage:** Sparse across both repos. `agentevals` has zero offline mocks for LLM or graph-strict evaluators (calls live `o3-mini` / `gpt-4o-mini`). `openevals` runs deterministic matchers, exact/Levenshtein, extraction, and local typecheck offline, while most LLM-judge, RAG, simulator, and E2B tests call live APIs. Notably, `openevals/python/tests/conftest.py:35-70` monkey-patches OpenAI/Anthropic SDKs with a 90s read / 10s connect timeout because LangChain initializes them with `timeout=None` (infinite hang in CI).
- **Verified bugs & doc-vs-code gaps:**
  1. **`agentevals` bugs fixed in `openevals`:** In-place message dict mutation (`agentevals/trajectory/utils.py:25-36`); swapped `(ref, out)` args in `subset`/`unordered` (`subset.py:28-30`, `unordered.py:35-37`); `None == None` missing-key false positive (`utils.py:174-191`); documented `system` param missing from `create_trajectory_llm_as_judge` (`llm.py:133`).
  2. **`agentevals` unfixed `graph_trajectory/` bugs:** `snapshot.values["messages"][-1]` raises `IndexError` on empty lists (`utils.py:40`); `trajectory["inputs"]` is always `[]` (`utils.py:21-25`), causing `create_graph_trajectory_llm_as_judge` to render an empty `<reference_thread>`; `len(inputs)` crashes before `if inputs is not None` (`graph_trajectory/llm.py:66-70`).
  3. **`openevals` bugs:** `HALLUCINATION_PROMPT` raises `KeyError: 'reference_outputs'` when `reference_outputs=None` (`prompts/quality/hallucination.py:39-43`, `llm.py:206-237`); `TOOL_SELECTION_PROMPT` mentions a reference tool sequence without a `{reference_outputs}` placeholder (`prompts/trajectory/tool_selection.py:8, 18-20`); LLM code extractor crashes on `res.tool_calls[0]` when no tool is called (`code/base.py:153, 231`); `_stringify_prompt_param` mutates `param["messages"]` in place (`llm.py:136-142`); `run_multiturn_simulation` docstring claims `app` gets full trajectory but passes only latest `current_inputs` (`multiturn.py:179-184, 259`) and swallows evaluator exceptions via `print()` (`multiturn.py:284-285`); JS `typescript.ts:18-19` leaks `os.tmpdir()/temp-<uuid>.ts`; `openevals/graph/__init__.py` has zero tests.

---

## How They Expand Harness Lab's Tradeoff Map

1. **Final-answer grading vs. process/trajectory grading ([`07 · Evals`](../docs/guides/evals.md)):** Harness Lab's `evals.md` prioritizes cheap final-answer code graders; `openevals`/`agentevals` add `strict`/`unordered`/`subset`/`superset` trajectory checks and XML trajectory judges for workflows where intermediate tool compliance (e.g., policy lookup before refund) matters as much as the final string.
2. **Code graders vs. LLM-as-judge vs. hybrid field-level JSON matching ([`07 · Evals`](../docs/guides/evals.md), [`08 · Providers`](../docs/guides/providers.md)):** `create_json_match_evaluator` occupies a clean middle ground — zero-cost exact equality on rigid fields (`id`, `status`, `amount`) paired with per-key LLM rubrics only on free-text fields — while `llm.py`'s `reasoning`-before-`score` schema gives a concrete judge-harness pattern to A/B test across models.
3. **Single-turn fixture sweeps vs. role-inverted multi-turn simulation ([`07 · Evals`](../docs/guides/evals.md)):** Role-inverted LLM user simulators test interactive clarification and recovery loops that static fixtures miss, at the cost of a second source of LLM variance.
4. **Local static checks vs. sandboxed execution for code outputs ([`07 · Evals`](../docs/guides/evals.md), [`06 · Control`](../docs/guides/control.md)):** Millisecond local Pyright/TS checks trade missing-import blindness for speed, whereas E2B sandboxes catch real runtime/import failures at higher latency and infra cost.

## Moved from docs/sources.md (walls step 5)

- **Judge schemas, hybrid JSON, multi-turn simulation & code evals (`openevals/llm.py:113-122`, `json/match.py:269-315`, `simulators/`, `code/`):**
  Places `"reasoning"` before `"score"` in strict JSON schemas with a forced
  closing sentence; `create_json_match_evaluator` mixes exact equality on rigid
  keys with per-key LLM rubrics; `run_multiturn_simulation` uses role-inverted
  LLM users (filtering internal tool calls and Responses-API reasoning blocks);
  `code/` contrasts fast local Pyright/TS (suppressing missing imports) against
  E2B Firecracker sandboxes.
- **Read with care:** Sparse fake-model coverage (most judge/simulator tests
  call live APIs; `openevals/python/tests/conftest.py:35-70` monkey-patches
  OpenAI/Anthropic timeouts because LangChain defaults to `timeout=None`);
  `HALLUCINATION_PROMPT` raises `KeyError` without `reference_outputs`,
  `run_multiturn_simulation` swallows evaluator exceptions via `print()`, and
  `agentevals/graph_trajectory/utils.py:21-25, 40` leaves `inputs` empty and
  crashes on empty `messages`.
