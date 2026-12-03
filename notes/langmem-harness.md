# `langchain-ai/langmem`: First-Hand Harness Analysis

- **Repository:** [`langchain-ai/langmem`](https://github.com/langchain-ai/langmem) (`langmem==0.0.30`, Python, 31 `.py` files / ~9,061 LOC across `src/langmem/{knowledge/,prompts/,short_term/,reflection.py,utils.py,graphs/}` and `tests/`)
- **Pinned commit:** `4beb9c36a40953f09357e5b2dd62ecc726f22d13` (`4beb9c3`, committed `2026-11-16`, `Build(deps): Bump opentelemetry-api from 1.45.1 to 1.45.2 in the uv group across 1 directory (#216)`)
- **Read first-hand:** `2026-11-30` (`src/langmem/knowledge/{tools.py,extraction.py}`, `src/langmem/reflection.py`, `src/langmem/prompts/{optimization.py,gradient.py,metaprompt.py,stateless.py,stateful.py,prompt.py}`, `src/langmem/short_term/summarization.py`, `src/langmem/utils.py`, `tests/`)
- **Evidence kind:** *described* (outside, LangChain; full Python library and unit/docstring tests inspected; `pyproject.toml:60` declares `members = ["evals/gen"]`, but no `evals/` directory or benchmark scores exist in-repo)

## Tradeoffs Summary (Through the Lens of Harness Lab)

| Design Choice | What It Buys | What It Costs / Open Tension | Related Lesson |
|---|---|---|---|
| **Hot-path memory tools (`create_manage_memory_tool`, `create_search_memory_tool`) vs. background `MemoryStoreManager`** (`knowledge/tools.py:25-304`, `knowledge/extraction.py:845-1137`) | Hot-path gives immediate same-turn persistence and lets the main agent decide what matters; background removes memory latency and tool-choice distraction from the user-facing loop. | Hot-path adds turn latency, burns main-agent tool budget, and does full-value overwrites (`store.put`); background delays visibility across turns and requires a separate LLM extraction call per window. | [`05 · Memory`](../docs/guides/memory.md) (`05e`), [`06 · Control`](../docs/guides/control.md) (`06c`) |
| **Debounced background execution (`ReflectionExecutor` with `after_seconds` + thread-keyed cancellation / `multitask_strategy="rollback"`)** (`reflection.py:143-387`) | Coalesces rapid multi-turn bursts into a single reflection pass per `thread_id`, cutting redundant extraction calls. | Memories are stale during active conversations; `LocalReflectionExecutor` spawns a non-daemon thread (`daemon=False`) and has cancellation/drain race bugs; remote mode requires LangGraph Platform. | [`05 · Memory`](../docs/guides/memory.md) (`05e`), [`06 · Control`](../docs/guides/control.md) (`06c`) |
| **Trustcall structured extraction + JSON-patch updates (`enable_inserts`/`enable_updates`/`enable_deletes`, `RemoveDoc`, `phases`)** (`knowledge/extraction.py:253-339, 1087-1135`) | Surgical updates to existing memories/profiles without rewriting untouched fields; explicit multi-step consolidation (`max_steps` + `Done` tool) and post-extraction dedup `phases`. | Extra dependency (`trustcall`), opaque patch mechanics inside `create_extractor`, and `enable_deletes` defaults diverge between `create_memory_store_manager` (`False`) and `MemoryStoreManager.__init__` (`True`). | [`05 · Memory`](../docs/guides/memory.md) (`05e`), [`06 · Control`](../docs/guides/control.md) (`06c`) |
| **Pre-update retrieval: `get_dialated_windows` (default) vs. dedicated `query_model`** (`knowledge/extraction.py:1015-1039`, `utils.py:103-119`) | Default dilated trailing windows avoid an extra LLM call before extraction; `query_model` generates targeted hypothetical-memory queries via parallel tool calls. | Default `self.query_limit // 4` with `query_limit=5` evaluates to `1` (searches only the single last message) and drops to `0` windows when `query_limit < 4`, creating silent duplicate/staleness blind spots. | [`05 · Memory`](../docs/guides/memory.md) (`05e`), [`06 · Control`](../docs/guides/control.md) (`06c`) |
| **Procedural prompt optimization tiers (`prompt_memory` vs. `metaprompt` vs. `gradient`) + `MultiPromptOptimizer` credit assignment** (`prompts/{optimization,stateless,metaprompt,gradient}.py`) | Concrete cost-vs-deliberation ladder: 1 call (`prompt_memory`), reflection-then-edit (`metaprompt`), or decoupled critique-then-apply (`gradient`); `get_var_healer` preserves `{f_string}` placeholders; `Classify` routes updates across multi-prompt systems. | Higher latency/cost (up to 5–10+ calls); no offline eval gate before accepting an edit; `MetaPromptOptimizer` fails to short-circuit early; `PromptMemoryMultiple` wipes the prompt to `""` when `update_prompt=False`; `MultiPromptOptimizer` omits `when_to_update` from the classifier prompt. | [`07 · Evals`](../docs/guides/evals.md) |
| **Incremental `RunningSummary` + decoupled `summarized_messages` key (`SummarizationNode`)** (`short_term/summarization.py:42-67, 152-222, 675, 824-827`) | Avoids re-summarizing old messages via `last_summarized_message_id`; keeps raw message log intact in graph state by default; preserves `AIMessage` -> `ToolMessage` pairs at the cutoff boundary. | Prepends/mutates a leading `SystemMessage("Summary of the conversation so far: ...")` and slices history, busting Anthropic prefix prompt caching on every summary cycle and invalidating thinking blocks if applied in-place (`REMOVE_ALL_MESSAGES`); `max_summary_tokens` is a budget estimate only, not enforced on the LLM. | [`05 · Long sessions`](../docs/guides/long-sessions.md) (`05d`), [`05 · Caching`](../docs/guides/caching.md) |

---

## Concrete Architecture & Mechanisms

### 1. Hot-Path Memory Tools vs. Debounced Background `ReflectionExecutor`
- **Hot-path tools (`src/langmem/knowledge/tools.py:25-39, 271-304, 362-486`):** `create_manage_memory_tool` wraps `store.aput` / `store.adelete` with `action: Literal["create", "update", "delete"]` and full-value overwrites (`await store.aput(namespace, key=str(id), value={"content": ...})`). `create_search_memory_tool` calls `store.search(namespace, query=query, filter=filter, limit=limit, offset=offset)`. Both resolve dynamic namespaces like `("memories", "{langgraph_user_id}")` via `NamespaceTemplate` (`src/langmem/utils.py:15-92`).
- **Background debouncing (`src/langmem/reflection.py:182-195, 254-329`):**
  - `RemoteReflectionExecutor.submit` delegates to LangGraph Platform's `runs.create(..., multitask_strategy="rollback", after_seconds=after_seconds, if_not_exists="create")`.
  - `LocalReflectionExecutor` runs a background thread (`_process_queue`) over a `queue.PriorityQueue` keyed by `execute_at = time.time() + after_seconds`, cancelling any pending task for the same `thread_id` (`existing.cancel_event.set(); existing.future.cancel()`, `reflection.py:308-312`).

### 2. Trustcall JSON-Patch Consolidation & Multi-Phase Deduplication
- **Extractor wiring (`src/langmem/knowledge/extraction.py:253-287`):** `MemoryManager` delegates extraction/patching to `trustcall.create_extractor(self.model, tools=list(self.schemas), enable_inserts=self.enable_inserts, enable_updates=self.enable_updates, enable_deletes=self.enable_deletes, existing_schema_policy=False)`, passing existing memories as `(id, kind, value)` tuples and receiving deletions as `RemoveDoc` objects carrying `json_doc_id`.
- **Store reconciliation (`extraction.py:1006-1137`):** `MemoryStoreManager` retrieves existing memories (via `query_gen` LLM tool calls or `utils.get_dialated_windows(input["messages"], self.query_limit // 4)`), runs primary extraction, optionally runs sequential dedup/consolidation `phases` (`include_messages=False`), and performs diff-only `store.aput` / `store.adelete`. Setting `enable_inserts=False` + `default_factory` switches to single-document profile patching under key `"default"` (`extraction.py:1040-1063`).

### 3. Three-Tier Procedural Prompt Optimization Ladder
Behind `create_prompt_optimizer` (`src/langmem/prompts/optimization.py:50-269`):
1. **`prompt_memory` (`prompts/stateless.py:149-259`):** 1 LLM call using `model.with_structured_output(GeneralResponse, method="json_schema")` (`{logic, update_prompt, new_prompt}`).
2. **`metaprompt` (`prompts/metaprompt.py:59-260`):** Multi-step reflection loop using `think(thought)` and `critique(criticism)` dummy tools via Trustcall before forcing `tool_choice="OptimizedPromptOutput"`.
3. **`gradient` (`prompts/gradient.py:105-419`):** Decouples Stage 1 diagnosis (`think`, `critique`, `recommend(warrants_adjustment, hypotheses, full_recommendations)` — returns original prompt untouched if `not warrants_adjustment`) from Stage 2 editing (`_aupdate_prompt` with `tool_choice="OptimizedPromptOutput"`).
- **Placeholder protection (`utils.py:165-248`):** `get_var_healer` extracts `{var}` placeholders, enforces via Pydantic `@model_validator` that all survive, masks them with UUIDs, escapes stray `{`/`}`, and unmasks.
- **Multi-prompt credit assignment (`prompts/optimization.py:272-468`):** `MultiPromptOptimizer` uses a Trustcall `Classify` tool (`reasoning`, `which`) to pick which prompt modules caused trajectory failures, then optimizes only `which_to_update` concurrently via `asyncio.gather`.

### 4. Incremental `RunningSummary` (`SummarizationNode`)
- `RunningSummary` (`short_term/summarization.py:52-67, 152-222`) tracks `summary`, `summarized_message_ids`, and `last_summarized_message_id` to skip already-summarized turns, pulling matching `ToolMessage`s into `messages_to_summarize` whenever the cutoff lands on an `AIMessage` with `tool_calls` (`summarization.py:204-214`).
- `DEFAULT_FINAL_SUMMARY_PROMPT` (`summarization.py:42-49`) inserts `("system", "Summary of the conversation so far: {summary}")` right after `{system_message}`. `SummarizationNode` defaults to writing to `output_messages_key = "summarized_messages"` (`summarization.py:675`), or prepends `RemoveMessage(REMOVE_ALL_MESSAGES)` (`summarization.py:824-827`) for in-place replacement — neither preserves Anthropic prefix caching or signed thinking blocks across summary boundaries.

---

## Tests, Benchmarks & Verified Bugs / Doc-vs-Code Gaps

- **Test coverage:** Only `short_term/summarization.py` has real offline unit tests (15 sync + 15 async tests using `FakeMessagesListChatModel`, `tests/short_term/utils.py:10-33`). `knowledge/`, `reflection.py`, and `prompts/` have **zero unit tests** — only `tests/test_docstring_examples.py` executing docstrings against live APIs. `.github/workflows/` has no CI test workflow.
- **Verified bugs & doc-vs-code gaps (at `4beb9c3`):**
  1. **Dilated-window blind spot (`extraction.py:1032-1034`, `utils.py:103-119`):** Passes `N = self.query_limit // 4`. With default `query_limit=5`, `5 // 4 == 1`, searching only the single last message; with `query_limit < 4`, `N == 0` retrieves **zero** existing memories before extraction.
  2. **Sync `MemoryStoreManager.invoke` runs `store.search` twice (`extraction.py:1170-1183`):** Runs synchronous search, then submits the identical queries to `executor.submit(...)` and overwrites the results.
  3. **`enable_deletes` default contradiction:** `create_memory_store_manager` defaults to `False` (`extraction.py:1675`), `MemoryStoreManager.__init__` defaults to `True` (`extraction.py:845`), and the docstring says `Defaults to True` (`extraction.py:1707`).
  4. **Inaccurate docstrings in `create_memory_store_manager`:** Claims `"maintains a versioned history of all changes"` (`extraction.py:1685` — unimplemented; `store.aput` overwrites in place) and claims `query_model=None` `"uses the primary model"` (`extraction.py:1710` — actually sets `self.query_gen = None` and uses `get_dialated_windows`).
  5. **`LocalReflectionExecutor` lifecycle/concurrency bugs (`reflection.py`):** Non-daemon thread (`daemon=False`, line 268) hangs exit without `shutdown()`; `_pending_tasks.pop(task.thread_id, None)` (lines 406, 415, 422, 443) can pop a newly submitted replacement task; shutdown drain loop (lines 452-471) executes cancelled tasks; `store=None` never assigns `self._store = existing_store` (line 299).
  6. **`PromptMemoryMultiple` wipes the prompt to `""` on `update_prompt=False` (`prompts/stateless.py:211-214, 242-243`):** Prompt instructs returning `update_prompt = False` and `""`, but code ignores `update_prompt` and unconditionally returns `healer(_output["new_prompt"])`.
  7. **`MetaPromptOptimizer` never short-circuits (`prompts/metaprompt.py:186-204`):** Always burns all `max_reflection_steps` (default 5) even if `OptimizedPromptOutput` is emitted early.
  8. **`MultiPromptOptimizer` drops `when_to_update` (`prompts/optimization.py:339-350, 426-438`):** Documented as gating updates, but omitted from `classification_prompt`.
  9. **Hardcoded `temperature=0` (`prompts/stateless.py:46-52, 156-160`):** Fails on models/APIs that reject `temperature`. `max_summary_tokens` is also un-enforced (`summarization.py:381-386`).

---

## How It Expands Harness Lab's Tradeoff Map

1. **Hot-path vs. debounced background memory formation ([`05 · Memory`](../docs/guides/memory.md), [`06 · Control`](../docs/guides/control.md) `06c`):** Adds a timing/ownership axis beyond flat files vs. vector stores — hot-path tools buy immediate same-turn visibility at the cost of turn latency and full-key overwrites; debounced background reflection buys zero user-facing latency and multi-turn consolidation at the cost of intra-session staleness and queue-lifecycle complexity.
2. **JSON-patch consolidation vs. full-document rewrites ([`05 · Memory`](../docs/guides/memory.md)):** Passing retrieved memories into a patch/delete extractor preserves untouched fields in structured profiles and bounds duplicate growth, provided retrieval (`query_limit`) actually surfaces the contradicted record first.
3. **Structured procedural self-improvement ladder ([`07 · Evals`](../docs/guides/evals.md)):** Contrasts 1-call (`prompt_memory`), reflection-loop (`metaprompt`), and decoupled critique-then-apply (`gradient`) prompt optimization plus `{var}` healing and multi-prompt credit assignment — underscoring the risk of online prompt mutation without a held-out eval gate.
4. **Incremental ID-tracked summarization vs. append-only context ([`05 · Long sessions`](../docs/guides/long-sessions.md), [`05 · Caching`](../docs/guides/caching.md)):** `RunningSummary` avoids re-summarizing old turns and protects `AIMessage` -> `ToolMessage` boundaries, while illustrating how rewriting a leading summary `SystemMessage` trades prompt-cache hit rate for bounded context length.

## Moved from docs/sources.md (walls step 5)

- **Trustcall JSON-patch consolidation & 3-tier prompt optimization (`knowledge/extraction.py:253-339`, `prompts/optimization.py:50-468`, `utils.py:165-248`):**
  Uses `trustcall.create_extractor` for surgical updates/deletes (`RemoveDoc`)
  and multi-phase dedup; provides `prompt_memory` (1 call), `metaprompt`, and
  `gradient` (decoupled critique-then-apply) with `{var}` placeholder healing
  (`get_var_healer`) and `MultiPromptOptimizer` credit assignment;
  `SummarizationNode` tracks `RunningSummary` and preserves `AIMessage`→`ToolMessage`
  pairs at cutoffs (`short_term/summarization.py:152-222`).
- **Read with care:** Zero offline unit tests outside `short_term/summarization.py`;
  default `self.query_limit // 4` with `query_limit=5` searches only the single
  last message (`extraction.py:1032-1034`); `PromptMemoryMultiple` wipes the
  prompt to `""` when `update_prompt=False` (`prompts/stateless.py:242-243`);
  `MultiPromptOptimizer` omits `when_to_update` (`optimization.py:339-350`);
  `LocalReflectionExecutor` has non-daemon thread and `_pending_tasks` pop-race
  bugs (`reflection.py:268, 406`).
