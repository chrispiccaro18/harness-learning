# `Aider-AI/aider`: First-Hand Harness Analysis

- **Repository:** [`Aider-AI/aider`](https://github.com/Aider-AI/aider) (Apache-2.0, Python 3.10–3.14, multi-provider transport via lazy-loaded `litellm`)
- **Pinned commit:** `5dc9490bb35f9729ef2c95d00a19ccd30c26339c` (`5dc9490`, committed `2026-05-22`)
- **Read first-hand:** `2026-11-30` (`BaseCoder` text loop & reflections, `ArchitectCoder` two-model split, `EditBlockCoder`/`UnifiedDiffCoder`/`PatchCoder` matching & repair, per-model edit-format matrix, tree-sitter + PageRank `RepoMap`, `ChatChunks` prompt caching & keepalive pings, background `ChatSummary`, git `dirty_commit`/`auto_commit`/`/undo`, `explicit_yes_required` shell gate, and Polyglot Exercism benchmark)
- **Evidence kind:** *described* (outside, Aider; primary-source Python code, unit tests, and benchmark runner read directly; no live API runs executed)

## Tradeoffs Summary (Through the Lens of Harness Lab)

| Design Choice | What It Buys | What It Costs / Open Tension | Related Lesson |
|---|---|---|---|
| **Plain-text edit blocks (`SEARCH/REPLACE`, `udiff`, `patch`, `whole`) instead of tool/function calling** (`base_coder.py:88-2485`, `editblock_func_coder.py:60-61`) | Works across every LLM (including reasoning models without tool-call support); avoids JSON string-escaping errors on code; streams partial diffs directly to the terminal. | Requires bespoke regex/line parsers and heuristics per format; malformed blocks burn a reflection turn; no native structured tool-call protocol. | [`04 · Tool design`](../docs/guides/tool-design.md), [`04 · Schemas`](../docs/guides/schemas.md) |
| **Model-specific edit-format selection (`models.py` + `model-settings.yml`)** (`aider/models.py:131,385-645`) | Adapts output protocol to each model's strengths (`diff` 289 entries, `diff-fenced` 35, `udiff` 4, `whole` 4) and quirks (`examples_as_sys_msg`, `reminder="user"\|"sys"`, `use_system_prompt=False`). | Large hand-maintained model matrix; new models fall back to `whole` or brittle substring matching until registered. | [`08 · Providers`](../docs/guides/providers.md), [`04 · Tool design`](../docs/guides/tool-design.md) |
| **Disabled edit-distance fuzzy apply; structured reflection on mismatch (`max_reflections = 3`)** (`editblock_coder.py:157-187`, `base_coder.py:101,939-941`) | Prevents silent wrong-location edits; gives the LLM actionable `Did you mean...` context (`find_similar_lines`) and preserves already-applied blocks in the same turn. | Costs an extra LLM round-trip on minor whitespace/typo mismatches (unlike `udiff`/`search_replace.py`'s multi-strategy fallback); capped at 3 reflections. | [`06 · Recovery`](../docs/guides/recovery.md), [`06 · Control`](../docs/guides/control.md) |
| **Two-model Architect/Editor split (`ArchitectCoder`)** (`aider/coders/architect_coder.py:6-48`) | Lets a strong reasoning model design changes in free prose while a cheaper/faster model formats exact edits with `map_tokens=0` and empty history. | Doubles latency per edit; disables prompt caching on the editor call (`cache_prompts=False`); editor sees only the architect's reply + current files, not prior turns. | [`09 · Composition`](../docs/guides/composition.md), [`06 · Control`](../docs/guides/control.md) |
| **Static tree-sitter + personalized PageRank `RepoMap` with binary-search token budget** (`aider/repomap.py:279-746`) | Gives global cross-file symbol visibility in a fixed token budget (default `1024`, `8×` when chat has no files) in zero extra LLM turns. | Static AST graph misses dynamic dispatch, runtime configs, and prose docs; requires language-specific `.scm` tag queries (with Pygments ref fallback); stale until refreshed. | [`05 · Memory`](../docs/guides/memory.md), [`05 · Long sessions`](../docs/guides/long-sessions.md) |
| **Explicit `/add`/`/drop` + user-confirmed file mentions vs. autonomous file discovery** (`commands.py:799,912`, `base_coder.py:1761-1781,2202-2226`) | Keeps working-set tokens small and predictable; user controls exact write scope (`allowed_to_edit` gates unadded/new files). | Adds human-in-the-loop friction on multi-file tasks; relies on word-splitting heuristics (`get_file_mentions`) to notice when the LLM asks for another file. | [`06 · Control`](../docs/guides/control.md), [`05 · Long sessions`](../docs/guides/long-sessions.md) |
| **Chunked prompt layout (`ChatChunks`) + 3 cache breakpoints + 295s keepalive pings** (`chat_chunks.py:6-64`, `main.py:954-955`, `base_coder.py:1340-1394`) | Preserves Anthropic ephemeral prompt cache across turns; auto-switches `map_refresh="files"` when `--cache-prompts` is on to prevent RepoMap cache busting. | Keepalive thread (`warm_cache`) sends `max_tokens=1` pings every 295s (billing extra cache-read tokens while idle); edits mutate `chat_files` and `done`, invalidating the 3rd breakpoint. | [`05 · Caching`](../docs/guides/caching.md), [`05 · Long sessions`](../docs/guides/long-sessions.md) |
| **Recursive background chat summarization (`ChatSummary`)** (`aider/history.py:7-124`, `base_coder.py:1002-1046`) | Bounds `done_messages` to `max_tokens` (default `1024`) off the main thread while keeping the most recent half of history verbatim. | Lossy compression of earlier rationale; race condition in `move_back_cur_messages` can silently discard a finished summary. | [`05 · Long sessions`](../docs/guides/long-sessions.md), [`05 · Memory`](../docs/guides/memory.md) |
| **Git-backed safety: `dirty_commit` + `auto_commit` + `/undo` + `explicit_yes_required` shell gate** (`base_coder.py:2175-2485`, `io.py:866-867`, `commands.py:553-645`) | Every AI edit is an isolated, attributed git commit; even `--yes` mode refuses LLM-suggested shell commands. | Creates noisy micro-commits unless squashed; `/undo` fails on commits that added brand-new files (`commands.py:597-605`); no autonomous test/build exploration without `--test-cmd`. | [`06 · Control`](../docs/guides/control.md), [`06 · Recovery`](../docs/guides/recovery.md) |
| **Polyglot Exercism edit-format benchmark (`benchmark/benchmark.py`)** (`benchmark/benchmark.py:822-907`) | Measures end-to-end coding + edit-format conformance across languages with 2-try test feedback, `--replay` mode, and Docker sandboxing. | Benchmarks isolated exercises with pre-selected solution files (`get_file_mentions` stubbed out at `:838`), so it does not test repo-scale localization or RepoMap quality. | [`07 · Evals`](../docs/guides/evals.md) |

---

## Architecture & Concrete Mechanisms

### 1. Text-Based Loop, Reflections & Architect/Editor Split
- **Text-based loop (function calling deprecated):** `Coder` (`aider/coders/base_coder.py:88-2485`) runs a single-turn text completion loop with bounded reflections (`max_reflections = 3`, `:939-941`). Function-calling coders are deprecated (`editblock_func_coder.py:60-61` raises `RuntimeError`). `reflected_message` fires on (1) file mentions, (2) malformed/unmatched edits, (3) `auto_lint` failures (`aider/linter.py:82-120`), and (4) `auto_test` failures.
- **Architect/Editor split (`aider/coders/architect_coder.py:6-48`):** `ArchitectCoder` designs changes in free prose, then spawns a fresh `editor_coder` (`:23-39`):
  > `"kwargs[\"map_tokens\"] = 0 ... kwargs[\"cache_prompts\"] = False ... editor_coder.cur_messages = []; editor_coder.done_messages = []"`
  After the editor applies changes, the turn collapses back into the architect's history via `move_back_cur_messages("I made those changes to the files.")` (`:46`).

### 2. Edit Formats, Strict-Match Reflection & Model Matrix
- **Active formats (`aider/coders/__init__.py:18-34`):** `diff` (`EditBlockCoder`), `diff-fenced`, `whole`, `udiff`, `udiff-simple`, `patch` (`PatchCoder`, adapted from OpenAI's `apply_patch.py`, `patch_coder.py:11`), plus stripped-down `editor-*` variants. Selected via `model-settings.yml` (`diff`: 289, `diff-fenced`: 35, `udiff`: 4, `whole`: 4) and substring rules (`models.py:437-598`).
- **`EditBlockCoder` matching cascade (`editblock_coder.py:157-187`):** Exact match → uniform leading-whitespace shift → drop spurious blank line → `...` elisions. Edit-distance fuzzy apply (`replace_closest_edit_distance`) is explicitly disabled behind an early `return` (`:183-187`; `test_editblock.py:52`). Failed blocks raise `SearchReplaceNoExactMatch` with `find_similar_lines()` (`±5` lines) and preserve already-applied blocks.

### 3. Static Tree-Sitter + Personalized PageRank `RepoMap`
- **AST tags + SQLite cache (`aider/repomap.py:177-363`):** Extracts `def`/`ref` tags with `tree_sitter` (`.scm` queries, Pygments fallback for ref-less languages) cached by `(fname, mtime)` in `.aider.tags.cache.v{3|4}`.
- **Personalized PageRank (`repomap.py:365-574`):** Builds a `networkx.MultiDiGraph` (`referencer → definer`) weighted by `use_mul * sqrt(num_refs)` (`10×` for mentioned/multi-word idents, `0.1×` for `_`-private or `>5`-file symbols, `50×` from `chat_rel_fnames`), runs `nx.pagerank` personalized toward chat/mentioned files, and binary-searches ranked tags within 15% of `map_tokens` (`1024`, `8×` when chat has no files) to render compact AST skeletons (`grep_ast.TreeContext`, `:666-746`).

### 4. Prompt Caching, Background Summarization & Git/Shell Safety
- **Cache-friendly chunking (`chat_chunks.py:6-64`, `main.py:954-955`, `base_coder.py:1340-1394`):** Places `system + examples + readonly_files + repo + done + chat_files + cur + reminder` with 3 `ephemeral` breakpoints, auto-sets `map_refresh="files"` when `--cache-prompts` is enabled so mention-churn doesn't bust the RepoMap prefix, and optionally runs a 295s `warm_cache` keepalive thread (`max_tokens=1`).
- **Git safety & hard shell gate (`base_coder.py:2175-2485`, `io.py:866-867`, `commands.py:553-645`):** Commits pre-existing user changes via `dirty_commit()` before AI edits, attributes every AI commit, and gates LLM-suggested shell blocks with `explicit_yes_required=True`:
  > `"if self.yes is True: res = \"n\" if explicit_yes_required else \"y\""` (`aider/io.py:866-867`)

---

## Test/Eval Coverage & Verified Sharp Corners

- **Tests & benchmarks:** 36 offline `unittest` files (`MagicMock` + `GitTemporaryDirectory`) plus `benchmark/benchmark.py` running Exercism polyglot tasks in Docker with 2-try unit-test feedback, `--replay` mode, and `lazy_comments` detection (pre-adding solution files so localization/RepoMap isn't tested).
- **Verified sharp corners:**
  1. **Chat summary race condition (`base_coder.py:1014-1046`):** `move_back_cur_messages()` spawns `summarize_start()` *before* appending the `[user, assistant]` pair to `self.done_messages`; if the worker snapshots before line 1042, `summarize_end()`'s equality check (`:1031`) fails and silently discards the summary.
  2. **RepoMap loop dedent bug (`repomap.py:306-310`):** Two lines sit outside the inner `for node in nodes:` loop, duplicating the last node in `captures_by_tag` and risking `UnboundLocalError` on empty `nodes`.
  3. **Operator-precedence bug in reminder insertion (`base_coder.py:1315-1319`):** `not max_input_tokens or total_tokens < max_input_tokens and self.gpt_prompts.system_reminder` evaluates with `and` tighter than `or`, appending `"\n\n"` even when `system_reminder == ""` if `max_input_tokens == 0`.
  4. **`/undo` cannot undo commits creating new files (`commands.py:597-605`):** Aborts when `fname` wasn't in `HEAD~1`.
  5. **Commented-out uniqueness check in `search_replace.py:438-439`:** Literal `original_text.replace()` replaces *all* occurrences instead of raising `SearchTextNotUnique`.

---

## How It Expands the Tradeoff Map

- **Plain-text edit protocols vs. native tool calling:** Trades autonomous multi-tool exploration for provider portability, zero JSON-escaping overhead, and streamable diffs.
- **Static upfront `RepoMap` vs. agentic `grep`/`read`:** Spends ~1k–8k cacheable tokens once in 0 turns instead of multi-turn search loops, trading runtime/dynamic precision for fixed low latency.
- **Strict-match + actionable reflection vs. aggressive fuzzy patching:** Tolerates uniform indentation shifts while rejecting ambiguous fuzzy matches so the model self-corrects with ±5-line context.
- **Human-gated git commits vs. sandboxed autonomous execution:** Trades autonomous shell loops for deterministic per-edit git commits and hard-blocked shell execution even under `--yes`.

## Moved from docs/sources.md (walls step 5)

- **Plain-text edit loop & Architect/Editor split:** Deprecated function calling (`editblock_func_coder.py:60-61` raises `RuntimeError`) in favor of plain-text edit formats (`diff`, `diff-fenced`, `udiff`, `patch`, `whole`) selected per model (`models.py:385-645`) with bounded reflections (`max_reflections = 3`). `EditBlockCoder` disables edit-distance fuzzy apply (`editblock_coder.py:183-187`) and returns `find_similar_lines()` context on mismatch. `ArchitectCoder` (`architect_coder.py:6-48`) splits prose design from a fresh, uncached, `map_tokens=0` editor call.
- **Read with care:** `benchmark/benchmark.py:838` stubs out `get_file_mentions` and pre-adds solution files (does not ablate `RepoMap`); `base_coder.py:1014-1046` has a race that can silently discard finished background summaries; `repomap.py:306-310` has a dedented capture loop bug; `/undo` fails on commits adding new files (`commands.py:597-605`).
