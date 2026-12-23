# Providers: what changes when the model isn't Claude?

**The question:** you built a harness behind the `Model` seam against Claude.
What breaks, degrades silently, or changes tradeoffs when you swap in a small
local model through Ollama?

**Short answer:** keep a separate provider folder (`kit/ollama/` next to
`kit/anthropic/`) behind the `Model` seam rather than inventing a generic
message layer up front. Probe every local model live before trusting it—do
not rely on `/api/show` templates—choose its mid-conversation `role: "system"`
policy (`in-place` vs. `as-user`), validate tool inputs in the harness because
`strict` is ignored, and move deterministic work into forgiving or task tools
rather than expecting a small model to self-correct from errors.

## Connecting a second provider

| | use it when | avoid it when | observed (Ollama v0.40) |
|---|---|---|---|
| **Anthropic-compatible endpoint** (`/v1/messages` via `@anthropic-ai/sdk` + `kit/ollama/`) | You already own an Anthropic-typed harness (`runAgent`, `measure`, `recording`) and want to swap models with minimal adapter code. | You need provider-native controls not exposed through `/v1/messages` (for example, Ollama's `num_ctx` or custom sampling options). | Works with `runAgent` and `recording`. Silently ignores `strict`, `cache_control`, and server tools (`bash_20250124`); returns unsigned thinking blocks and omits `cache_creation_input_tokens` / `output_tokens_details`. |
| **Native provider adapter** (direct `/api/chat` or provider SDK) | You need full control over provider-specific parameters or non-Anthropic features, and are willing to maintain a translator. | You want one trace format and minimal translation surface while comparing models. | Not built yet; `kit/ollama/` uses `/api/tags` and `/api/show` natively for inspection only. |

## Mid-conversation `role: "system"` policy

The harness uses mid-conversation `role: "system"` notes for runtime reminders
(turn limits, resume notes). Ollama's `/v1/messages` keeps them as-is, but the
model's renderer decides where they land (~485-token primed prefix, `08a`):

| policy | use it when | avoid it when | measured (`cache_read` / `input`) |
|---|---|---|---|
| **`in-place`** | The model's renderer emits mid-conversation system turns in place (verified on `gemma4:e2b`; also `glm47`, `lfm3` in Ollama's source). | Renderers that hoist system turns to the top (`qwen3`, `deepseek`) or drop them (`.Prompt`-only templates). | `gemma4:e2b`: **448 / 41** (92% cached, 0.96s, obeyed). `qwen3:4b`: **13 / 469** (3% cached, 32.5s — KV cache blown away and override perceived as older history). |
| **`as-user`** (rewrite to `role: "user"` with `[system]` prefix) | Default for unknown models, or any renderer that hoists or drops mid-conversation system turns. | You want the model's native system-role separation and have verified the renderer keeps it in place. | `qwen3:4b`: **449 / 37** (92% cached, 23.3s). `gemma4:e2b`: **448 / 45** (91% cached, 1.18s, obeyed). |

## Thinking on vs. off on a local CPU model

Ollama honors `thinking: { type: "disabled" }` (`08d`, `gemma4:e2b`, 4 cases ×
2 runs):

| setting | use it when | avoid it when | measured (`gemma4:e2b`, `n = 2`/case) |
|---|---|---|---|
| **Thinking on** (Ollama default) | Multi-field filtering or counting where schema/enum discipline matters, and CPU latency (~45–60s/run) is acceptable. | Tight latency budgets or very small `max_tokens` (at `max_tokens: 256`, `qwen3:4b` spent the whole budget thinking and returned empty text). | `narrow`: **seen in 4 of 8** (50%), 47.2s/run, 16 thinking turns. |
| **Thinking off** (`thinking: { type: "disabled" }`) | Fast local lookups where latency dominates and tool inputs are forgiving or validated in code. | Structured filtering without `strict` decoding: `gemma4:e2b` sent `kind: "Bug", status: "Open"` (wrong case on 1 of 2 `most-open-bugs` runs) and omitted `kind: "question"` (seen in 0 of 2 on `dunmore-questions`). | `no-thinking`: **seen in 3 of 8** (38%), **11.0s/run** (4.3× faster, 0 thinking turns); unexpectedly passed `status-12` (seen in 2 of 2 in 3.1s avg where thinking-on arms got 0 of 2). |

## If cost doesn't matter

Use a frontier model for the main loop and keep local models for offline
smoke checks, privacy-sensitive tasks, or narrow task-tool workers where
deterministic code does the heavy lifting (`08c`: `task` tools matched Haiku,
seen in 3 of 3 on `gemma4:e2b`).

## Rules either way

- **Probe every local model live; don't trust `/api/show` templates.**
  `gemma4:e2b` reports `template: "{{ .Prompt }}"` (identical to `.Prompt`-only
  models that drop system prompts) because Ollama uses a built-in Go renderer
  for `gemma4`. Only `a-probe.ts` shows whether system turns survive and keep
  the KV cache.
- **Never replay unsigned thinking blocks into Anthropic.** Ollama returns
  `thinking` blocks with no `signature`. Keep traces provider-tagged and strip
  or omit unsigned thinking blocks before crossing back to Anthropic.
- **Validate tool inputs in the harness when `strict` is ignored.** On
  `gemma4:e2b`, `enum` emitted `area: "feature"` (not in the enum). Adding
  `"other"` + harness-side validation prevents silent bad rows.
- **Replace server-defined tools with custom JSON schemas.** Anthropic's
  `bash_20250124` does not exist on Ollama; `kit/ollama/compat.ts` flags
  non-custom tools before they fail at runtime.
- **Budget `max_tokens` for thinking models.** Local models with thinking on by
  default can exhaust a small `max_tokens` (256) before emitting a single text
  token (`stop_reason: "max_tokens"`).
- **Pre-fetch deterministic retrieval in code for small non-thinking workers.**
  In `q-009` (`240` runs across `france` RTX 3060 and `italy` RTX 2070 SUPER),
  `gemma4:e2b-lab16k` (`thinking: disabled`) skipped optional `search_knowledge`
  `95/100` times under `fts5-claims` (`2/20` on `mm-02-harbor-trap`), while
  injecting top-10 BM25 matches before turn 1 (`fts5-prefetch`) lifted `mm-02`
  to `20/20` (`69/80` overall vs. `52/80`, `p = 0.0040`) at `0.00` denials/run,
  `3.34×` lower API spend, and `2.09×` faster wall time (`7.5s` vs. `15.7s`)
  than all-Haiku (`79/80`). All `11/11` remaining `gemma4+fts5-prefetch`
  failures were dense alias-override omissions (`mm-01` `9% VAT`), where
  all-Haiku still led (`20/20` vs. `9/20`).
- **Re-check ablations after every model swap.** Removing tool descriptions was
  harmless on Haiku 5.5 (`07i`) and dropped `gemma4:e2b` from 4/8 to 0/8
  (`08d`). "Dead weight" is a property of a *(harness, model)* pair, not the
  harness alone.
- **Check thinking-mode wire contracts across Claude tiers.** On `claude-sonnet-5-5`
  (`q-045`), `thinking: { type: "disabled" }` returns HTTP 400 (`invalid_request_error`);
  turning off pre-response thinking requires `thinking: { type: "between_tools" }`.
  Treat thinking configuration as model-specific rather than assuming Haiku's
  `disabled` flag carries across frontier tiers.

## Evidence

- [08 · Providers](../../lessons/08-providers/README.md) `[strength: mechanism + cost + behavior: preliminary · deterministic probes + n=1–3/arm · 1 session · qwen3:4b, gemma4:e2b]`:
  `a` (live probes on `qwen3:4b` and `gemma4:e2b`), `b` (wire compatibility
  trace), `c` (errors and tool design seen in 3 of 3 vs. 0 of 3, plus 1 run of 6
  inbox messages for schemas on `gemma4:e2b`), and `d` (4-case × 2-run × 5-arm
  ablation sweep on `gemma4:e2b`).
- [`kit/ollama/`](../../kit/ollama/model.ts) `[strength: mechanism · deterministic fake-fetch tests · model-independent]`:
  the `Model` adapter, `compat.ts`, and offline fake-`fetch` tests
  (`ollama.test.ts`).
- [09d · Mixing models](../../lessons/09-composition/README.md#d--mixing-models-claude-lead--local-ollama-worker-n--2arm) `[strength: cost: preliminary + behavior: preliminary · n=2/arm · 1 session · claude-haiku-5-5, gemma4:e2b]`:
  Claude Haiku 5.5 lead + local `gemma4:e2b` workers (seen in 2 of 2, 3.3× API
  cost reduction).
- [`q-006` · Customer-ops Slice 3 `gemma4:e2b` model check](../../field/customer-ops/runs/q-006.md) `[strength: cost + behavior: screened · n=5/scenario (20/arm, 80 runs) · 1 session · claude-haiku-5-5, gemma4:e2b]`:
  Haiku lead + `gemma4:e2b` (`thinking: disabled`) workers passed `10/10` on
  self-contained ledger/telemetry threads at `3.2×` lower API spend (`$0.0249`
  vs. `$0.0801`), skipped optional `search_knowledge` `25/25` times (`1/10` on
  jargon traps), and incurred `5.75` denials/run under `retrieve-gate` (`8/20`
  vs. `11/20`), confirming `08c`'s rule to pre-compute or forgive in code rather
  than relying on error-driven recovery on small non-thinking models.
- [`q-009` · Customer-ops Slice 3 `fts5-prefetch` GPU sweep (`france` + `italy`)](../../field/customer-ops/runs/q-009.md) `[strength: cost + behavior: confirmed · n=10/scenario per GPU (80/arm, 240 runs) · 1 sweep across 2 GPUs · claude-haiku-5-5, gemma4:e2b-lab16k]`:
  deterministic pre-turn FTS5 prefetch lifted `gemma4:e2b-lab16k` (`thinking:
  disabled`, `16k` `q8_0` KV cache) from `52/80` (`65.0%`) to `69/80` (`86.3%`,
  `+21.3 pp`, `p = 0.0040`; `33/40` `france`, `36/40` `italy`) and recovered
  `mm-02-harbor-trap` from `2/20` to `20/20` (`10/10` on both GPUs, `p < 0.0001`)
  with `0.00` denials/run, `3.34×` lower API spend (`$0.0971` vs. `$0.3242`),
  and `2.09×` faster wall time (`7.5s` vs. `15.7s`) vs. `haiku+fts5-claims`
  (`79/80`). All `11/11` remaining failures were `mm-01` `9% VAT` omissions.
- [`q-011` · Customer-ops Slice 3 `fts5-prefetch-checked` GPU sweep (`france` + `italy`)](../../field/customer-ops/runs/q-011.md) `[strength: cost + behavior: confirmed · n=10/scenario per GPU (80/arm, 240 runs) · 1 parallel sweep across 2 GPUs · claude-haiku-5-5, gemma4:e2b-lab16k]`:
  adding a deterministic end-of-run `check()` hook verifying that billing
  replies on VAT/tax threads cite every ledger tax percentage lifted
  `gemma4:e2b-lab16k` from `69/80` (`86.3%`) to `80/80` (`100.0%`, `+13.7 pp`,
  `p = 0.0015`; `40/40` on both GPUs) and lifted `mm-01-acme-collision` from
  `9/20` to `20/20` (`+55.0 pp`, `p < 0.0001`), beating `haiku+fts5-claims`
  (`78/80`, `97.5%`) at `0.00` denials/run, `3.44×` lower API spend (`$0.0959`
  vs. `$0.3295`), and `2.28×` faster wall time (`7.4s` vs. `16.9s`). Unlike
  `before`-hook `retrieve-gate` (`q-006`, `5.75` denials/run), end-of-run
  `check()` recovery added `<0.1s` mean latency and `$0.0000` extra API spend.
- [`q-012` · Customer-ops Slice 3 `qwen3:8b-lab16k` (`thinking: disabled`) GPU sweep (`france` + `italy`)](../../field/customer-ops/runs/q-012.r2.md) `[strength: cost + behavior: confirmed · n=10/scenario per GPU (80/arm, 240 runs) · 1 parallel sweep across 2 GPUs · claude-haiku-5-5, qwen3:8b-lab16k]`:
  scaling up from `4.6B` `gemma4:e2b-lab16k` to `8B` `qwen3:8b-lab16k` with
  `thinking: disabled` on the identical `44680d0b633a` harness **regressed**
  sharply: `qwen3+fts5-prefetch-checked` passed only `48/80` (`60.0%`; `23/40`
  `france`, `25/40` `italy`, `0.40` denials/errors per run, `19.0s`/run =
  `2.57×` slower than `gemma4`) vs. `qwen3+fts5-claims` `49/80` (`61.3%`,
  `p = 1.0000`) and `haiku+fts5-claims` `78/80` (`97.5%`, `p < 0.0001`),
  failing primarily from `mm-02` `missing sync bug report` (`14×`) and
  false `cannot_answer` declines (`13×` on `mm-01`/`mm-03`). Parameter count
  alone does not predict non-thinking tool-use reliability — run a model check
  even when moving to a larger local model.
- [`q-015` · `qwen3:8b-lab16k` (`thinking: enabled`) GPU screen (`france` + `italy`)](../../field/customer-ops/runs/q-015.qwen3-thinking.md) `[strength: cost + behavior: screened · n=5/scenario per GPU (40/arm, 80 runs) · 1 parallel sweep across 2 GPUs · claude-haiku-5-5, qwen3:8b-lab16k]`:
  enabling `thinking: true` lifted `qwen3+fts5-prefetch-checked` from `60.0%`
  (`q-012.r2`) to `32/40` (`80.0%`; `10/10` on `mm-01`/`mm-03`/`mm-04`, `2/10`
  on `mm-02-harbor-trap`, `p = 0.0055` vs. `haiku+fts5-claims` `40/40`) at
  `3.2×` slower wall time (`61.4s` vs. `19.0s`), remaining below
  `gemma4:e2b-lab16k` (`80/80`, `7.4s` in `q-011`; `40/40`, `8.7s` in
  [`q-016`](../../field/customer-ops/runs/q-016.gemma4-screen.md)).
- [`q-018` · `qwen3:8b-lab16k` (`thinking: enabled`) interactive `retrieve-gate` GPU screen (`france` + `italy`)](../../field/customer-ops/runs/q-018.qwen3-retrieve-gate.md) `[strength: cost + behavior: screened · n=5/scenario per GPU (40/arm, 80 runs) · 1 parallel sweep across 2 GPUs · claude-haiku-5-5, qwen3:8b-lab16k]`:
  interactive `retrieve-gate` did not recover `mm-02-harbor-trap` on
  thinking-enabled `qwen3:8b-lab16k`: `qwen3+retrieve-gate` scored `29/40`
  (`72.5%`; `1/10` on `mm-02`, `8×` missed `T-106`, `1.27` denials / `1.73`
  errors per run, `106.3s`/run = `6.44×` slower) vs. `haiku+retrieve-gate`
  `40/40` (`100.0%`, `16.5s`/run; `-27.5 pp`, `p = 0.0005`, `-67%` API cost).
  Together with [`q-017`](../../field/customer-ops/runs/q-017.gemma4-retrieve-gate.md)
  (`gemma4+retrieve-gate` `13/40` = `32.5%`, `6.13` denials/run), deterministic
  `fts5-prefetch` remains the stronger retrieval path on local models tested so
  far.
- [`q-019` · `qwen3:8b-lab16k` (`thinking: enabled`) checker ablation GPU screen (`france` + `italy`)](../../field/customer-ops/runs/q-019.qwen3-checker-ablation.md) `[strength: cost + behavior: screened · n=5/scenario per GPU (40/arm, 80 runs) · 1 parallel sweep across 2 GPUs · claude-haiku-5-5, qwen3:8b-lab16k]`:
  ablating the deterministic VAT post-check on thinking-enabled
  `qwen3:8b-lab16k` showed unchecked `qwen3+fts5-prefetch` (`32/40`, `80.0%`,
  `70.5s`/run) matching/beating `qwen3+fts5-prefetch-checked` (`30/40`,
  `75.0%`, `61.0s`/run; `-5.0 pp`, `p = 0.7937`), with `mm-01` at `9/10` vs.
  `10/10` and `mm-02-harbor-trap` failing on both (`3/10` vs. `0/10`) —
  echoing `08d`'s rule that whether a guardrail is load-bearing depends on the
  *(harness, model)* pair.
- [`q-021` · `gemma4:e2b-lab16k` (`thinking: enabled`) `fts5-prefetch-checked` GPU screen (`france` + `italy`)](../../field/customer-ops/runs/q-021.gemma4-thinking.md) `[strength: cost + behavior: screened · n=5/scenario per GPU (40/arm, 80 runs) · 1 parallel sweep across 2 GPUs · claude-haiku-5-5, gemma4:e2b-lab16k]`:
  enabling `thinking: true` on `gemma4:e2b-lab16k` **regressed**
  `fts5-prefetch-checked` from `100.0%` (`q-011`, `q-016`) to `32/40`
  (`80.0%`; `17/20` `france`, `15/20` `italy`, `p = 0.0053` vs.
  `haiku+fts5-claims` `40/40`) and increased mean wall time `2.5×` (`21.4s`
  vs. `8.5s`), driven by `mm-02-harbor-trap` dropping to `3/10` (`4×` missed
  `T-106`, `3×` missed `$14k` ARR delta approval; `p = 0.0037`). Keep
  `thinking: disabled` on `gemma4:e2b-lab16k` when deterministic prefetch +
  end-of-run `check()` already handle the task.
- [`q-022` · `gemma4:e2b-lab16k` (`thinking: disabled`) `n = 10` sequential GPU confirmation (`france` + `italy`)](../../field/customer-ops/runs/q-022.gemma4-seq-confirm.md) `[strength: cost + behavior: confirmed · n=10/scenario per GPU (80/arm, 160 runs) · 1 sequential sweep across 2 GPUs · claude-haiku-5-5, gemma4:e2b-lab16k]`:
  replicated `q-011`'s `80/80` (`100.0%`; `40/40` on both GPUs, `0.00`
  denials/errors) sequentially against `haiku+fts5-claims` (`79/80`, `98.8%`,
  `+1.2 pp`, `p = 1.0000`) while confirming isolated wall-clock latency of
  `8.5s`/run (`0.49×` Haiku's `17.2s`/run) and `-70%` Anthropic API spend
  (`$0.0012` vs. `$0.0041`/run).
- [`q-023` · `gemma4:e2b-lab16k` (`thinking: enabled`) interactive `retrieve-gate` GPU screen (`france` + `italy`)](../../field/customer-ops/runs/q-023.gemma4-thinking-retrieve-gate.md) `[strength: cost + behavior: screened · n=5/scenario per GPU (40/arm, 80 runs) · 1 parallel sweep across 2 GPUs · claude-haiku-5-5, gemma4:e2b-lab16k]`:
  enabling `thinking: true` did not rescue interactive `retrieve-gate` on
  `gemma4:e2b-lab16k`: `gemma4+retrieve-gate` scored `12/40` (`30.0%`; `8/20`
  `france`, `4/20` `italy`, `0/10` on `mm-02`, `2.63` mean denials / `2.70`
  errors per run, `33.4s`/run = `1.92×` slower) vs. `haiku+retrieve-gate`
  `39/40` (`97.5%`, `17.4s`/run; `-67.5 pp`, `p < 0.0001`). Completing the
  2×2 matrix (`q-017`/`q-018`/`q-023`), deterministic `fts5-prefetch` beats
  interactive `retrieve-gate` on both `gemma4:e2b-lab16k` and
  `qwen3:8b-lab16k` regardless of thinking mode.
- [`q-027` · `llama3.1:8b-lab16k` (`as-user`, `thinking: disabled`) `fts5-prefetch-checked` GPU screen (`france` + `italy`)](../../field/customer-ops/runs/q-027.llama31-8b-screen.md) `[strength: cost + behavior: screened · n=5/scenario per GPU (40/arm, 80 runs) · 1 parallel sweep across 2 GPUs · claude-haiku-5-5, llama3.1:8b-lab16k]`:
  on a third local family, `llama3+fts5-prefetch-checked` passed `10/40`
  (`25.0%`; `3/20` `france`, `7/20` `italy`; `mm-01` `6/10`, `mm-02` `1/10`,
  `mm-03` `3/10`, `mm-04` `0/10`, `0.30` denials / `0.57` errors per run,
  `41.2s`/run = `1.82×` slower, `-54%` API spend at `$0.0019`/run) vs.
  `haiku+fts5-claims` `40/40` (`100.0%`, `22.7s`/run, `$0.0041`/run;
  `-75.0 pp`, `p < 0.0001`). High `08a` KV-cache hit rate (`93%` under
  `as-user`) did not translate to multi-tool specialist reliability.
- [`q-028` · `gemma4:e4b-lab16k` (`in-place`, `thinking: disabled`) `fts5-prefetch-checked` GPU screen (`france` + `italy`)](../../field/customer-ops/runs/q-028.gemma4-e4b-screen.md) `[strength: cost + behavior: screened · n=5/scenario per GPU (40/arm, 80 runs) · 1 parallel sweep across 2 GPUs · claude-haiku-5-5, gemma4:e4b-lab16k]`:
  scaling within Gemma 4 from `e2b` to `e4b` passed `35/40` (`87.5%`; `17/20`
  `france`, `18/20` `italy`; `10/10` on `mm-03`/`mm-04`, `9/10` on `mm-01`,
  `6/10` on `mm-02-harbor-trap` with `3×` missing sync bug report, `0.00`
  denials/errors) vs. `haiku+fts5-claims` `39/40` (`97.5%`; `-10.0 pp`,
  `p = 0.1913`), cutting API spend `-68%` (`$0.0013` vs. `$0.0041`/run) and
  holding `12.7s`/run (`0.57×` Haiku's `22.4s`/run) with no VRAM spill on
  `italy`'s 8 GB GPU. `gemma4:e2b-lab16k` (`80/80`, `8.5s` in `q-022`) stays
  faster and cleaner on these scenarios while `e4b` remains a viable option if
  a harder task needs extra capacity within an 8 GB VRAM budget.
- [`q-029` · `mistral-nemo:12b-lab16k` (`as-user`, `thinking: disabled`) `fts5-prefetch-checked` GPU screen (`france`)](../../field/customer-ops/runs/q-029.mistral-nemo-12b-screen.md) `[strength: cost + behavior: screened · n=5/scenario (20/arm, 40 runs) · 1 sequential sweep on france · claude-haiku-5-5, mistral-nemo:12b-lab16k]`:
  on a fourth local family at 12B, `mistral+fts5-prefetch-checked` passed
  `11/20` (`55.0%`; `4/5` on `mm-01`/`mm-03`, `2/5` on `mm-04`, `1/5` on
  `mm-02`, `0.00` denials/errors, `59.8s`/run = `3.14×` slower, `-59%` API
  spend at `$0.0016`/run) vs. `haiku+fts5-claims` `20/20` (`100.0%`,
  `19.0s`/run, `$0.0040`/run; `-45.0 pp`, `p = 0.0018`).
- [`q-030` · `qwen3:14b-lab16k` (`thinking: disabled`) `fts5-prefetch-checked` GPU screen (`france`)](../../field/customer-ops/runs/q-030.qwen3-14b-screen.md) `[strength: cost + behavior: screened · n=5/scenario (20/arm, 40 runs) · 1 sequential sweep on france · claude-haiku-5-5, qwen3:14b-lab16k]`:
  scaling Qwen3 from 8B (`48/80` = `60.0%` in `q-012`) to 14B without
  thinking lifted `qwen3+fts5-prefetch-checked` to `15/20` (`75.0%`; `5/5` on
  `mm-01`/`mm-03`/`mm-04`, `0/5` on `mm-02-harbor-trap` with `4×` missing sync
  bug report and `1×` missed `T-106`, `0.00` denials/errors) at `40.3s`/run
  (`2.10×` Haiku's `19.2s`/run) and `-71%` API spend (`$0.0012` vs.
  `$0.0041`/run) vs. `haiku+fts5-claims` `20/20` (`100.0%`; `-25.0 pp`,
  `p = 0.0495`). Scaling to 14B cleaned up the other three scenarios but left
  `mm-02` at `0/5` and doubled wall time over Haiku.
- [`q-031` · `qwen3:14b-lab16k` (`thinking: enabled`) `fts5-prefetch-checked` GPU screen (`france`)](../../field/customer-ops/runs/q-031.qwen3-14b-thinking.md) `[strength: cost + behavior: screened · n=5/scenario (20/arm, 40 runs) · 1 sequential sweep on france · claude-haiku-5-5, qwen3:14b-lab16k]`:
  enabling `thinking: true` on `qwen3:14b-lab16k` stayed at `15/20` (`75.0%`;
  `5/5` on `mm-01`/`mm-04`, `2/5` on `mm-02-harbor-trap`, `3/5` on
  `mm-03-etna-wh4219`, `0.00` denials / `0.05` errors per run) vs.
  `haiku+fts5-claims` `20/20` (`100.0%`, `18.6s`/run; `-25.0 pp`, `p = 0.0465`,
  `-67%` API spend at `$0.0013` vs. `$0.0038`/run), while mean wall time
  jumped to `261.9s`/run (`116.7–600.1s`, `14.08×` Haiku). Longer local
  thinking chains traded `2` `mm-02` wins for `2` `mm-03` regressions at a
  prohibitive latency cost on a 12 GB GPU.
- [`q-032` · `gemma4:e4b-lab16k` (`thinking: disabled`) checker ablation GPU screen (`france` + `italy`)](../../field/customer-ops/runs/q-032.gemma4-e4b-checker-ablation.md) `[strength: cost + behavior: screened · n=5/scenario per GPU (40/arm, 80 runs) · 1 parallel sweep across 2 GPUs · claude-haiku-5-5, gemma4:e4b-lab16k]`:
  ablating the deterministic VAT post-check on `gemma4:e4b-lab16k` showed
  unchecked `gemma4+fts5-prefetch` (`35/40`, `87.5%`, `11.3s`/run, `$0.0013`/run)
  matching `gemma4+fts5-prefetch-checked` (`34/40`, `85.0%`, `11.6s`/run,
  `$0.0013`/run; `-2.5 pp`, `p = 1.0000`). On the targeted `mm-01-acme-collision`
  scenario, the checker still prevented all `3/10` missing-VAT errors (`9/10`
  vs. `7/10`, `+20.0 pp`, `p = 0.5855`), but `mm-02-harbor-trap` noise
  (`5/10` vs. `8/10`, `-30.0 pp`, `p = 0.3510`) erased the pooled lift.
- [`q-036` · `gemma4:e4b-lab16k` (`thinking: enabled`) `fts5-prefetch-checked` GPU screen (`france` + `italy`)](../../field/customer-ops/runs/q-036.gemma4-e4b-thinking.md) `[strength: cost + behavior: screened · n=5/scenario per GPU (40/arm, 80 runs) · 1 parallel sweep across 2 GPUs · claude-haiku-5-5, gemma4:e4b-lab16k]`:
  enabling `thinking: true` on `gemma4:e4b-lab16k` scored `34/40` (`85.0%`;
  `18/20` `france`, `16/20` `italy`; `10/10` on `mm-04`, `9/10` on
  `mm-01`/`mm-03`, `6/10` on `mm-02-harbor-trap` with `2×` missed `T-106` and
  `2×` missing sync bug report, `0.00` denials/errors) vs. `haiku+fts5-claims`
  `39/40` (`97.5%`; `-12.5 pp`, `p = 0.1150`, `-67%` API spend at `$0.0013`
  vs. `$0.0041`/run) while nearly tripling wall time over non-thinking `e4b`
  (`36.3s` vs. `12.7s` in `q-028`, `1.78×` Haiku's `20.3s`/run). Mirroring
  `q-021` on `e2b`, enabling thinking on `gemma4:e4b` did not recover `mm-02`
  and traded away its latency advantage.
- [`q-037` · `qwen3:14b-lab16k` (`thinking: disabled`) checker ablation GPU screen (`france`)](../../field/customer-ops/runs/q-037.qwen3-14b-checker-ablation.md) `[strength: cost + behavior: screened · n=5/scenario (20/arm, 40 runs) · 1 sequential sweep on france · claude-haiku-5-5, qwen3:14b-lab16k]`:
  ablating the deterministic VAT post-check on non-thinking `qwen3:14b-lab16k`
  produced an exact tie: `qwen3+fts5-prefetch` (`15/20`, `75.0%`, `41.0s`/run,
  `$0.0012`/run) matched `qwen3+fts5-prefetch-checked` (`15/20`, `75.0%`,
  `41.3s`/run, `$0.0012`/run; `0.0 pp`, `p = 1.0000`), with both arms passing
  `5/5` on `mm-01`/`mm-03`/`mm-04` and failing `0/5` on `mm-02-harbor-trap`
  (`5×` missing sync bug report each). Across six screened local models across
  four families (`gemma4:e2b`, `gemma4:e4b`, `qwen3:8b`, `qwen3:14b`,
  `llama3.1:8b`, `mistral-nemo:12b`), `gemma4:e2b-lab16k` with
  `thinking: disabled` remains the strongest accuracy/latency tradeoff on
  customer-ops' pre-fetched specialist tasks.
- [`q-043` · `chem-erp` cross-provider screen (`spain`)](../../field/chem-erp/runs/q-043.chem-erp-providers-screen.md) `[strength: cost + behavior: screened · n=5/scenario (35/arm, 105 runs) · 1 sweep on spain · claude-haiku-5-5, gpt-5.4-nano, gpt-5.4-mini]`:
  on the 42-tool SQLite chemical ERP/CRM domain (`envs/chem-erp/`, harness
  `87ca703cc91d`, `$0.2673` total), `haiku-5-5` passed `35/35` (`100.0%`,
  `$0.0015`/run, `9.0s`) vs. `gpt-5.4-nano` `30/35` (`85.7%`, `$0.0018`/run,
  `8.7s`) and `gpt-5.4-mini` `30/35` (`85.7%`, `$0.0043`/run, `6.2s`; `-14.3 pp`
  vs. Haiku, `p = 0.0517`). All `10/10` OpenAI misses were concentrated on one
  scenario (`ce-04-tote-compat-and-demurrage`, failing to allocate `NAOH-50` to
  cleaned `TOTE-005`), while both OpenAI models passed `30/30` on the other 6
  scenarios and `gpt-5.4-mini` ran `0.69×` Haiku's wall time at `2.8×` list-rate
  API cost.
- [`q-044` · `repo-ops` cross-provider plan-vs-direct screen (`spain`)](../../scripts/sweeps/runs/q-044.repo-ops-plan-vs-direct.md) `[strength: cost + behavior: screened · n=5/task (30/arm, 120 runs) · 1 sweep on spain · claude-haiku-5-5, gpt-5.4-mini]`:
  on multi-file JS coding tasks (`envs/repo-ops/`, `$0.5307` total), Haiku 5.5
  passed `30/30` direct (`$0.0020`/run, `9.0s`) and `30/30` plan (`$0.0036`/run,
  `17.6s`), while `gpt-5.4-mini` passed `22/30` direct (`73.3%`, `$0.0055`/run,
  `6.7s`) and `18/30` plan (`60.0%`, `$0.0066`/run, `7.9s`; `-40.0 pp` vs.
  Haiku, `p < 0.0001`), trading lower pass rate and higher list-rate cost for
  `0.74×` direct wall time.
- [`q-045` · `claude-sonnet-5-5` partial Canary Suite screen (`spain`)](../../scripts/sweeps/runs/q-045.canary-sonnet-5-5.md) `[strength: mechanism + cost + behavior: screened · n=5 (250 completed rows across 06a + 07h) · 1 sweep on spain · claude-sonnet-5-5, claude-haiku-5-5]`:
  `canary-06a-gates` (`15/15` vs. `15/15`, `0.0 pp`, `p = 1.0000`, `$0.0233` vs.
  `$0.0012`/run = `19.3×` cost, `6.81s` vs. `9.22s`) and `canary-07h-tool-count`
  (`105/110` vs. `105/110`, `95.5%`, `0.0 pp`, `p = 1.0000`, `$0.0231` vs.
  `$0.0013`/run = `17.8×` cost, `3.03s` vs. `2.35s`) both held on
  `claude-sonnet-5-5`. `canary-07i-ablate` halted with HTTP 400 API drift
  (`thinking: { type: "between_tools" }` required instead of `"disabled"` on
  Sonnet 5.5; fixed in `#222`), leaving `07i-ablate` and `09c-fork-cache` for a
  follow-up run.
- [`q-046` · cross-provider Canary Suite screen (`spain`)](../../scripts/sweeps/runs/q-046.cross-provider-canaries.md) `[strength: cost + behavior: screened · n=5/canary (15 runs/model, 45 runs) · 1 sweep on spain · claude-haiku-5-5, gpt-5.4-nano, gpt-5.4-mini]`:
  `gpt-5.4-mini` matched Haiku 5.5 identically (`15/15` = `100.0%`,
  `$0.0009`/run, `2.50s` vs. `2.77s`; `0.0 pp`, `p = 1.0000`), while
  `gpt-5.4-nano` passed `12/15` (`80.0%`, `$0.0005`/run, `2.68s`; `-20.0 pp`,
  `p = 0.2270`), passing `5/5` on 40-tool distractors and stripped descriptions
  but dropping `2/5` on `cp-01-gates-after-deny`.
- [`q-047` · `chem-erp` 42-tool surface cross-provider screen (`spain`)](../../field/chem-erp/runs/q-047.chem-erp-tool-surface.md) `[strength: cost + behavior: screened · n=5/scenario (35 runs/arm, 210 runs) · 1 sweep on spain · claude-haiku-5-5, gpt-5.4-mini]`:
  across `upfront-42`, `lazy-dispatch`, and `namespace-routed`, Haiku 5.5 led
  `gpt-5.4-mini` on every surface (`35/35` vs. `28/35`, `32/35` vs. `28/35`,
  `30/35` vs. `25/35`) at `2.2–2.7×` lower list-rate API cost (`$0.0016–$0.0026`
  vs. `$0.0043–$0.0057`/run), while `gpt-5.4-mini` remained `16–25%` faster in
  wall time (`7.76–9.15s` vs. `9.27–12.28s`).
- [`q-048` · `claude-sonnet-5-5` `canary-07i-ablate` salvaged screen (`spain`)](../../scripts/sweeps/runs/q-048.07i-09c.md) `[strength: cost + behavior: screened · 1,429 regraded traces (180/arm Haiku 5.5, 58–59/arm Sonnet 5.5) · 1 sweep on spain · claude-sonnet-5-5, claude-haiku-5-5]`:
  salvaging all `1,429` archived traces before the `$10` proxy cap confirmed all
  5 compatible `07i-ablate` arms hold on `claude-sonnet-5-5` (`94.8%–100.0%` vs.
  `98.3%` `narrow` control) at `~19×` Haiku's per-run API cost (`$0.0225–$0.0272`
  vs. `$0.0013–$0.0014`/run). Together with `q-045`, all 3 behavior canaries
  (`06a`, `07h`, `07i`) now hold on `claude-sonnet-5-5`.
- [`q-087` · `repo-ops` cross-provider plan-vs-direct `n = 10` confirmation (`france`)](../../scripts/sweeps/runs/q-087.repo-ops-confirm.md) `[strength: cost + behavior: confirmed · n=10/task (60/arm, 240 runs) · 1 fresh sweep on france · claude-haiku-5-5, gpt-5.4-mini]`:
  confirmed `q-044` at `n = 10` across 6 multi-file JS tasks (`envs/repo-ops/`,
  `$1.0787` total): Haiku 5.5 passed `60/60` (`100.0%`) both direct
  (`$0.0020`/run, `9.2s`) and plan (`$0.0035`/run, `17.2s`), whereas
  `gpt-5.4-mini` passed `48/60` direct (`80.0%`, `$0.0057`/run = `2.8×` Haiku
  direct, `7.8s` = `0.85×` wall time) and dropped to `36/60` plan (`60.0%`,
  `-20.0 pp p = 0.0335` vs. `gpt54-mini-direct`, `-40.0 pp p < 0.0001` vs.
  Haiku, `$0.0068`/run, `8.9s`; `0/10` on `ro-01-rounding-drift`).
- [`q-088` · `chem-erp` cross-provider `n = 10` confirmation (`italy`)](../../field/chem-erp/runs/q-088.providers-confirm.md) `[strength: cost + behavior: confirmed · n=10/scenario (70/arm, 210 runs) · 1 fresh sweep on italy · claude-haiku-5-5, gpt-5.4-nano, gpt-5.4-mini]`:
  confirmed `q-043` at `n = 10` on the 42-tool SQLite chemical ERP/CRM domain
  (`envs/chem-erp/`, harness `87ca703cc91d`, `$0.5504` total): `haiku-5-5`
  passed `70/70` (`100.0%`, `$0.0015`/run, `8.9s`, `0.00` errors) vs.
  `gpt-5.4-nano` `60/70` (`85.7%`, `$0.0019`/run, `9.6s`, `0.13` errors/run)
  and `gpt-5.4-mini` `58/70` (`82.9%`, `$0.0045`/run = `3.0×` Haiku cost,
  `7.4s` = `0.83×` wall time; `-17.1 pp p = 0.0003` vs. `haiku-5-5`, `-2.9 pp
  p = 0.8205` vs. `gpt-5.4-nano`). Both OpenAI models passed `6/6` other
  scenarios (`10/10` on `nano`; `9–10/10` on `mini`) while failing `0/10` each
  on `ce-04-tote-compat-and-demurrage` (`20/20` misallocated `NAOH-50` to
  cleaned `TOTE-005`).

**Revisit when:** a larger or newer local model family (e.g., 24B–32B or a new
architecture) is tested on GPU, `q-046`/`q-047` OpenAI screens are promoted to
`n = 10` confirmations (or `gpt-5.4` / Gemini native SDK enters testing),
`chem-erp` adds a deterministic `before`/`check` gate for `ce-04`'s tote
allocation rule, or `claude-sonnet-5-5` runs standalone `09c-fork-cache`.

*Updated after 09:* mixing models behind the `Model` seam worked cleanly in
[09d](../../lessons/09-composition/README.md#d--mixing-models-claude-lead--local-ollama-worker-n--2arm):
a Claude Haiku 5.5 orchestrator delegating two bounded desk lookups to local
`gemma4:e2b` workers (`thinking: disabled`, forgiving `get_ticket` +
`count_tickets`) passed `2/2` while cutting API cost 3.3× vs. single Claude
(`$0.00012` vs. `$0.00039`) and 4.5× vs. `claude+claude` (`$0.00054`), at `5.9s`
warm wall-clock latency. Plain text crossed the boundary so unsigned Ollama
thinking blocks never entered Claude's history. See
[composition](composition.md).
