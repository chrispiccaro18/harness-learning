# `cwe6279/arml` (ARML 2.1): First-Hand Harness Analysis

- **Repository:** [`cwe6279/arml`](https://github.com/cwe6279/arml) (v2.1.0, Python >= 3.9, zero runtime dependencies, MIT, 4,701 LOC)
- **Pinned commit:** `bedb36a027eafdb742654ae15e2ad31f67bf3011` (`bedb36a`, committed `2026-11-28`, `Fine-tune script: QLoRA on a small student with the distill set, a quick check on held-out turns, merge for GGUF`)
- **Read first-hand:** `2026-11-30` (`arml/{types,parser,stream,lint,prompt,reply,validate,record}.py`, `bench/native_vs_arml.py`, `bench/results/`, `datagen/README.md`, `finetune/{README.md,train_qlora.py}`, `lessons/lessons.json`, `tests/test_{arml,lessons}.py`)
- **Evidence kind:** *measured* (outside; 4 local models × 2 thinking settings × 26 tasks × 3 runs on llama.cpp for Arms 1 & 2; Arm 3 fine-tuned model not yet benchmarked) + *described* (field incident counts in `lessons/lessons.json`) + *argued* (case for pooling open-format logs to distill small models)

## Tradeoffs Summary (Through the Lens of Harness Lab)

| Design Choice | What It Buys | What It Costs / Open Tension | Related Lesson |
|---|---|---|---|
| **Plain-text regex-parsed XML-like markup (`<think>`, `<tool>`, `<output>`, `<halt>`, `<code>`, `<validate>`) over native server tool-calling** (`arml/parser.py:54-63,237-245`) | Decouples tool calling from per-server chat templates and native tool parsers (llama.cpp, Ollama, LM Studio, vLLM); avoids template-specific failures like Gemma 4 E4B's 36/78 empty replies with thinking off (`bench/README.md:116,123-124`). | Untuned models trained on native formats suffer format errors (`NO_BLOCKS` ×32, `TOOL_BAD_JSON` ×6 on Qwen3-8B default), pay prompt tokens for `format_rules()`, and cannot nest a closing tag inside its own block content (`L17`, `lessons/lessons.json:400-422`). | [`04 · Tool design`](../docs/guides/tool-design.md), [`08 · Providers`](../docs/syllabus.md#08--providers) |
| **Strict separation of runtime repair vs. training-log lint** (`arml/types.py:168-207`, `arml/lint.py:12-19`, `arml/record.py:129-140`) | Runtime forgives minor JSON slips (`ToolBlock.params()` 4-step repair ladder) while `lint()` flags `TOOL_JSON_REPAIRED`/`OUTPUT_WITH_TOOL` and `training_example(..., strict=True)` excludes any turn with errors or warnings so *"a small model learns exactly what it is shown, forgiven mistakes included"* (`arml/lint.py:13-14`). | Requires maintaining two parallel validity views (permissive parser + strict linter) and lowers training-data yield from untuned teachers (e.g., 102/171 `OUTPUT_WITH_TOOL` warnings on Qwen3-8B thinking off). | [`04 · Schemas`](../docs/guides/schemas.md), [`07 · Evals`](../docs/guides/evals.md) |
| **Shared turn-level JSONL log (`arml.turn/1`) with outcomes, redaction & `system_sha256`** (`arml/record.py:43-174`) | Compact, poolable, model-agnostic training-data log storing `response`, `canonical`, `lint`, `blocks`, `context`, `system_sha256`, and post-hoc `outcome` (`tool_ok`, `task_ok`, `user` reaction), with built-in regex redaction (`basic_redact`). | Loses wire-level fidelity compared to Harness Lab's `TraceRecord` (`kit/anthropic/trace.ts:14-31`): omits raw API request/response envelopes, token usage/cache stats, latency (`ms`), provider `request_id`, and tool schema snapshots; regex redaction corrupts synthetic emails unless disabled (`L19`). | [`01 · Raw calls`](../lessons/01-raw-calls/README.md), [`07 · Evals`](../docs/guides/evals.md) |
| **Append-only mid-conversation `tools_notice()` instead of rewriting the system prompt** (`arml/prompt.py:35-61`, `arml/lint.py:69`) | Preserves local server (llama.cpp, Ollama, vLLM) prefix KV-cache when tools are added/removed/renamed mid-session; `FAKE_RESULT` lint stops the model from spoofing `TOOLS CHANGED`. | Relies on the model honoring a mid-conversation runtime override against the initial `AVAILABLE TOOLS` prefix; requires eval coverage to keep small models from calling removed tools. | [`05 · Caching`](../docs/guides/caching.md), [`08 · Providers`](../docs/syllabus.md#08--providers) |
| **Stateful streaming parser holding silent blocks & partial tags** (`arml/stream.py:20-30,49-170`) | Streams `<output>` tokens incrementally while guaranteeing `<think>`/`<tool>` never leak mid-sentence and unclosed blocks drop (`dangling`); property-tested across 40 random chunking seeds (`tests/test_arml.py:95-106`). | Adds buffering latency on `<` or silent blocks; an unclosed `<output>` that already streamed partial text cannot be retracted (`arml/stream.py:74-75`). | [`02 · Agent loop`](../lessons/02-agent-loop/README.md), [`06 · Control`](../docs/guides/control.md) |
| **CI-enforced incident-backed prompt rules (`lessons/lessons.json` + `tests/test_lessons.py`)** (`lessons/README.md:8-27`, `tests/test_lessons.py:66-79`) | Every bullet in `format_rules()` must link to a real failure in `lessons.json` (or sit explicitly on probation in `prompt_rules_without_a_lesson`), preventing unmeasured prompt bloat and doc/code drift. | Requires ongoing curation to prune stale lessons; `prompt_rules_without_a_lesson` still holds 7 probationary rules (`lessons/lessons.json:464-475`). | [`07 · Evals`](../docs/guides/evals.md) |
| **Multi-channel & native-dialect recovery (`reply_text`, `from_native`, `validate_arml`)** (`arml/reply.py:34-68`, `arml/validate.py:149-208`) | Recovers valid ARML from `reasoning_content` when `content` is empty, rewrites Qwen `<tool_call>` leaks (95/100 distill replies recovered), and refuses to dispatch truncated JSON bodies (`params=None`, `validate.py:181-188`). | Silent recovery can mask template non-compliance if applied before logging; single-tool-per-turn limit (`prompt.py:96`, `bench/README.md:55`) vs. native parallel tool calls. | [`06 · Control`](../docs/guides/control.md), [`08 · Providers`](../docs/syllabus.md#08--providers) |

---

## Architecture & Concrete Mechanisms

- **Grammar & streaming (`arml/parser.py`, `arml/stream.py`):** Six active block types (`THINK`, `TOOL`, `OUTPUT`/`o`, `HALT`, `CODE`, `VALIDATE`)—earlier speculative tags (`<plan>`, `<step>`, `<delegate>`, `<memory>`, `<error>`, `<status>`, `<file>`) were deleted because they had no runtime dispatch path (`arml/parser.py:47-50`). Negative lookbehind `(?<!`)` avoids matching backtick-quoted tags. `StreamParser` holds silent blocks and partial `<` prefixes until resolved.
- **`arml.turn/1` vs. Harness Lab `TraceRecord` (`arml/record.py:43-174` vs. `kit/anthropic/trace.ts:14-31`):** `TraceRecord` preserves full wire-level API requests/responses, signed thinking, `usage`, `ms`, and `request_id` for replay and cache auditing; `TurnRecord` strips wire envelopes in favor of compact `response`/`canonical`/`lint`/`outcome` records aimed at cross-harness log pooling and SFT/QLoRA distillation (`finetune/train_qlora.py`).
- **CI-enforced incident backing (`lessons/lessons.json`, `tests/test_lessons.py:66-79`):** Fails tests if any rule in `format_rules()` lacks a linked incident in `lessons.json` or an explicit probation entry, and uses `pytest.mark.xfail(strict=True)` for open issues.

---

## Tests, Benchmarks & Verified Limitations

- **Benchmark (`bench/native_vs_arml.py`, 26 tasks × 7 fake tools × 3 runs = 78/cell, llama.cpp, temp=0, 2026-11-27):**
  - *Gemma 4 E4B Q8_0:* thinking default → 78/78 both; thinking off → Native `45/78` (`EMPTY` ×36) vs. ARML **`75/78`** (`p = 0.0`).
  - *Qwen3-8B Q8_0:* thinking default → Native `70/78` vs. ARML **`78/78`** (`p = 0.008`, though 38/78 runs had format errors); thinking off → Native **`60/78`** vs. ARML `54/78`.
  - *Inkling 2 Mini:* Native `78/78` vs. ARML `72–78/78` with `--reasoning-fallback`.
- **Verified limitations:** Arm 3 (fine-tuned student) is not yet benchmarked (`bench/README.md:30`); closing-tag collision (`L17`, open); single tool per turn; heuristic behavioral lint regexes; partial PII redaction (`basic_redact` must be disabled on synthetic data, `L19`); benchmark saturation on several 78/78 cells.

---

## How It Expands Harness Lab's Tradeoff Map

1. **Text-block markup vs. native tool calling on local servers ([`04 · Tool design`](../docs/guides/tool-design.md), [`08 · Providers`](../docs/syllabus.md#08--providers)):** Third option when local server chat templates break (Gemma 4 E4B thinking-off `EMPTY` ×36), trading untuned format errors and single-tool-per-turn limits for template independence.
2. **Wire-faithful replay traces vs. outcome-annotated training logs ([`07 · Evals`](../docs/guides/evals.md)):** Clarifies why `TraceRecord` (exact replay & cache debugging) and `arml.turn/1` (pooled distillation & lint taxonomy) optimize for different jobs.
3. **CI-enforced incident-backed prompt rules ([`07 · Evals`](../docs/guides/evals.md)):** Turns Marmelab's "every rule needs an incident" advice into a passing/failing test (`tests/test_lessons.py`).

---

## Related Repos, Papers & Tools Referenced

- **`llama.cpp`**, **Ollama**, **LM Studio**, **vLLM**, **Hugging Face `transformers`/`peft`/`bitsandbytes`**, **Qwen3-8B**, **Gemma 4 E4B**, **Inkling 2 Mini**.
