# 08 · Providers: what changes when the model isn't Claude?

Swapping the model behind the `Model` seam (`kit/anthropic/fakes.ts`) shows
which parts of a harness are truly model-independent and which ones quietly
rely on Anthropic-specific behavior.

Ollama v0.40+ serves an Anthropic-compatible endpoint at
`localhost:11434/v1/messages`, so `kit/ollama/` plugs into `runAgent`,
`measure`, `recording`, and lesson 07's eval runner without inventing a
provider-agnostic message format first. Keeping `kit/ollama/` next to
`kit/anthropic/` lets two concrete providers show what (if anything) should
become neutral.

| file | shows |
|---|---|
| `a-probe.ts` | Inspects installed Ollama models (`/api/tags`, `/api/show`) and probes top-level `system`, mid-conversation `role: "system"` (`in-place` vs `as-user` and KV cache impact), tool calling, and thinking blocks. |
| `b-compat.ts` | Wraps `fetch` (like 03d) to show the exact wire request after `adaptRequest`, what Ollama's compatibility layer drops or changes (`strict`, `cache_control`, unsigned thinking, usage fields), and normalized usage. |
| `c-guardrails.ts` | Reruns lesson 04's key mechanisms on a local model: terse vs. helpful vs. forgiving errors (`04b`), wide `bash` vs. `narrow` vs. `task` (`04c`), and `enum` vs. `other` without `strict` decoding (`04a`). |
| `d-evals.ts` | Runs a slice of `evals/desk.jsonl` dev cases across lesson `07i`'s ablation arms (`narrow`, `no-desc`, `no-hints`, `no-system`, `no-thinking`) to test whether parts idle on Haiku still carry weight on a local model. |
| `providers.test.ts` | Offline unit tests for `d-evals.ts` grading, ablation arms, and interleaved sweeps using `scripted` fake models. |

```bash
npm test                                                               # offline unit tests (kit/ollama + providers.test.ts)
./run lessons/08-providers/b-compat.ts --offline                       # inspect wire diffs & compat notes with no server
./run lessons/08-providers/a-probe.ts --list                           # list installed Ollama models and capabilities
./run lessons/08-providers/a-probe.ts --model qwen3:4b                 # probe Qwen3 4B live
./run lessons/08-providers/a-probe.ts --model gemma4:e2b               # probe Gemma 4 E2B live
./run lessons/08-providers/b-compat.ts --model qwen3:4b                # live wire + compatibility report
./run lessons/08-providers/c-guardrails.ts --model gemma4:e2b --runs 3 --quiet
./run lessons/08-providers/d-evals.ts --model gemma4:e2b --cases most-open-bugs,dunmore-questions,timeouts-open,status-12 --runs 2
```

## What we found

Live probes on `qwen3:4b` (2.50 GB, 4.0B, `completion, tools, thinking`) and
`gemma4:e2b` (4.59 GB, 4.6B, `completion, vision, audio, tools, thinking`) on
2026-11-30 (CPU-only, Ollama `localhost:11434/v1/messages`):

### Mid-conversation `role: "system"` (`~485`-token primed prefix)

| model | policy | obeyed | `input_tokens` | `cache_read` | latency |
|---|---|---|---:|---:|---:|
| `qwen3:4b` | `in-place` | cut off at `max_tokens=256` | 469 | 13 (3%) | 32.5s |
| `qwen3:4b` | `as-user` | cut off at `max_tokens=256` | 37 | 449 (92%) | 23.3s |
| `gemma4:e2b` | `in-place` | yes (`… CEDAR`) | 41 | 448 (92%) | 1.0s |
| `gemma4:e2b` | `as-user` | yes (`… CEDAR`) | 45 | 448 (91%) | 1.2s |

- **The renderer split is real and measurable in `cache_read_input_tokens`.**
  - On `qwen3:4b`, sending mid-conversation `role: "system"` `in-place` blew
    away the KV cache (`cache_read = 13`, `input = 469`) because the renderer
    hoisted it to the top of the prompt. In its thinking block, the model even
    treated the override as older history (*"Looking back at the history, I see
    they had a very specific instruction…"*). Rewriting it `as-user` kept 92%
    of the prompt in cache (`cache_read = 449`, `input = 37`) and kept its
    chronological position.
  - On `gemma4:e2b`, `in-place` kept 92% of the prompt in cache
    (`cache_read = 448`, `input = 41`, 0.96s) and obeyed the override
    (`Hello, how may I assist you? CEDAR`), matching `as-user` (`cache_read =
    448`, `input = 45`, 1.18s).
- **Don't trust `/api/show`'s `template` field alone.** `gemma4:e2b` reports
  `template: "{{ .Prompt }}"` (identical to the `.Prompt`-only cleanup models)
  because Ollama uses a built-in Go renderer for `gemma4` rather than the Go
  template. Only the live probe tells you whether system prompts survive and
  stay in place.
- **Thinking is unsigned whenever emitted.** Every `qwen3:4b` reply (7/7),
  3/7 `gemma4:e2b` probe replies (the 4 mid-system turns emitted no thinking
  block), and thinking-on `08d` replies included a `thinking` block with no
  `signature` field (`[response:unsigned_thinking]`), so those histories
  cannot be replayed back to Anthropic's API. At `max_tokens: 256`, `qwen3:4b`
  spent the whole budget thinking (`stop_reason: "max_tokens"`, zero text
  blocks); `a-probe.ts` now uses `max_tokens: 1024`.
- **`runAgent` tool calling worked end-to-end on both models.** With
  `lookup_code` (`strict: true`, accepted with HTTP 200 and ignored by Ollama),
  both called `lookup_code({ project: "apollo" })` on turn 1 and returned
  `APOLLO-42` on turn 2 (`qwen3:4b`: 55.3s; `gemma4:e2b`: 17.2s).
- **Usage fields:** Ollama reported `input_tokens`, `output_tokens`, and
  `cache_read_input_tokens`, and omitted `cache_creation_input_tokens` and
  `output_tokens_details` (normalized to `null` by `normalizeResponse`).

### c · Do guardrails let a cheaper model do the job?

Measured on `gemma4:e2b`: 3 runs/arm for errors (`04b`) and tool design
(`04c`); 1 run of 6 inbox messages for schemas (`04a`).

**1. Errors (`04b`: "tickets 12 and 31" with undocumented `get_ticket`):**

| variant | passed | avg turns | avg errors | avg sec |
|---|---:|---:|---:|---:|
| `terse` | 0/3 | 2.0 | 2.0 | 24.2s |
| `helpful` | 0/3 | 2.0 | 2.0 | 29.5s |
| `forgiving` | 3/3 | 2.0 | 0.0 | 24.7s |

- **Helpful errors were not enough for a 4.6B model.** In `04b` on Haiku 5.5,
  `helpful` recovered 4/4 in one extra turn. On `gemma4:e2b`, the trace shows
  it read the helpful error (*"The system appears to use a different format
  (e.g., T-XXXX)"*) and still stopped to ask the user to verify the IDs
  instead of retrying. Moving ID normalization into the tool (`forgiving`)
  closed the gap from 0/3 to 3/3 with zero errors.

**2. Tool design (`04c`: bugs question, wide `bash` vs. `narrow` vs. `task`):**

| design | passed | avg turns | avg calls | avg errors | avg sec |
|---|---:|---:|---:|---:|---:|
| `bash` (custom schema) | 0/3 | 7.7 | 6.7 | 3.0 | 194.7s |
| `narrow` | 1/3 | 2.0 | 1.0 | 0.0 | 40.0s |
| `task` (`count_tickets`) | 3/3 | 2.0 | 1.0 | 0.0 | 35.5s |

- **Deterministic tools closed the gap with Haiku; wide tools collapsed.**
  Because Ollama does not implement Anthropic's `bash_20250124`, `bash` had to
  be rewritten as a custom JSON-schema tool. Over `kit/shell.ts`, `gemma4:e2b`
  burned 7.7 turns and 195s trying `awk`/`sed`/`grep -o` pipelines and ended
  with `"ANSWER: Dunmore & Sons, 31"` (total open tickets, not Dunmore's bugs).
  With `narrow`, it fetched the right list in 1 call and miscounted in context
  2 of 3 times. With `task` (`count_tickets`), it passed 3/3 in 35.5s.
- **Tradeoff takeaway:** On a frontier model (`07b`), `bash`, `narrow`, and
  `task` all pass `most-open-bugs` every time, so a general tool can be an
  acceptable pick. On a small local model, moving deterministic work into a
  dedicated or forgiving tool is the difference between 0/3 and 3/3.

**3. Schemas without `strict` decoding (`04a`: 6 inbox messages, 3 out-of-domain):**

| schema | calls | schema valid | OOD forced into wrong area | OOD routed to `"other"` | sec |
|---|---:|---:|---:|---:|---:|
| `enum` | 6 | 5/6 | 2/3 | 0/3 | 50.5s |
| `other` | 6 | 6/6 | 1/3 | 2/3 | 51.2s |

- **Without Anthropic's `strict`, invalid enum values leak through.** On
  message 5 ("Any chance of a dark mode?"), `enum` emitted `area: "feature"`
  (not in the 4-area enum) and forced the other two out-of-domain messages
  into `"login"` and `"sync"`. Adding `"other"` + `area_note` produced 6/6
  schema-valid calls and caught 2/3 out-of-domain items cleanly. On a provider
  that ignores `strict`, the harness itself must validate tool inputs.

### d · Ablating the harness on a local model (`gemma4:e2b`, 4 cases × 2 runs × 5 arms = 40 runs)

| arm | passed | rate | avg turns | avg sec | thinking turns |
|---|---:|---:|---:|---:|---:|
| `narrow` (baseline) | 4/8 | 50% | 2.0 | 47.2s | 16 |
| `no-desc` | 0/8 | 0% | 2.3 | 62.2s | 18 |
| `no-hints` | 2/8 | 25% | 2.0 | 51.3s | 16 |
| `no-system` | 2/8 | 25% | 1.9 | 56.2s | 15 |
| `no-thinking` | 3/8 | 38% | 2.3 | 11.0s | 0 |

By case:

| case | `narrow` | `no-desc` | `no-hints` | `no-system` | `no-thinking` |
|---|---:|---:|---:|---:|---:|
| `most-open-bugs` | 2/2 | 0/2 | 1/2 | 1/2 | 1/2 |
| `dunmore-questions` | 2/2 | 0/2 | 1/2 | 1/2 | 0/2 |
| `timeouts-open` | 0/2 | 0/2 | 0/2 | 0/2 | 0/2 |
| `status-12` | 0/2 | 0/2 | 0/2 | 0/2 | 2/2 |

- **Parts that were idle on Haiku 5.5 earned their place on `gemma4:e2b`.** In
  lesson `07i`, removing tool descriptions changed nothing on Haiku 5.5 across
  36 cases. On `gemma4:e2b`, removing descriptions (`no-desc`) collapsed pass
  rate from **50% (4/8) to 0% (0/8)**: without `list_tickets`' description,
  the model sent natural-language queries to `search_tickets` (`"open bug"`,
  `"Dunmore & Sons open questions"`) instead of filtering with `list_tickets`.
- **Ollama honored `thinking: { type: "disabled" }`, cutting latency 4.3× with
  a mixed accuracy tradeoff.** `no-thinking` produced `0` thinking turns (vs.
  `15–18`) and averaged 11.0s/run (vs. 47.2s). Without thinking, `gemma4:e2b`
  dropped on structured filtering (`dunmore-questions` 0/2 — omitting
  `kind: "question"` — and `most-open-bugs` 1/2: run 1 passed capitalized
  `kind: "Bug", status: "Open"` because Ollama ignores `strict`, while run 2
  passed with `ANSWER: Corvid Labs, 5`; run 2 initially graded as fail because
  `textOf()` collapsed newlines before `^ANSWER:`, fixed in `answerLine()`).
  Unexpectedly, `no-thinking` was the *only* arm to pass `status-12` (2/2,
  calling `get_ticket("T-0012")` directly in an average of 3.1s, while every
  thinking-on arm called `get_ticket("12")` and gave up after the error).
- **Wording traps stayed broken across every arm.** All five arms scored 0/2
  on `timeouts-open`: `gemma4:e2b` searched `"timeout"` (or `"timing out"`)
  once and stopped, even with the warning in `search_tickets`' description.
- **Noise caveat:** At 2 runs per case, the 1/2 dips for `no-hints` and
  `no-system` on `most-open-bugs` (miscounting Corvid Labs as 4 instead of 5
  in context) and `dunmore-questions` are within noise; the clear signals are
  `no-desc` (0/8, wrong tool choice) and `no-thinking` (0 thinking turns,
  4.3× faster, broken enum casing / filter selection).

## Try

1. Run `b-compat.ts --offline` and compare `--policy in-place` vs `--policy as-user`.
2. Run `a-probe.ts --model qwen3:4b` and `a-probe.ts --model gemma4:e2b` and compare `mid cache_read` between `in-place` and `as-user`.
3. Look at the recorded trace in `traces/raw/probe-*.jsonl`: compare its `content` blocks and `usage` fields against one of `traces/golden/`'s Anthropic traces.

## Break it

1. Send a tool with `strict: true` and an invalid enum or missing required field to a local model — without Anthropic's constrained decoding, what does the model emit, and does `runAgent` recover via tool error results?
2. Take a trace recorded from Ollama that contains a `thinking` block (with `signature: ""`) and try replaying that history into Anthropic's API — observe why unsigned thinking blocks cannot cross provider boundaries.
3. Point `a-probe.ts` at a `.Prompt`-only model (such as `xhisper-cleanup-1:latest`) and watch the top-level `system` prompt vanish with HTTP 200 and no error.

## Persist vs. iterate

- **Persists:** `kit/ollama/`'s `Model` adapter, per-model `MidSystemPolicy` findings, and the fake-`fetch` tests in `kit/ollama/ollama.test.ts`.
- **Iterates:** probe prompts, model choices, and local eval sweeps.

## Graduate it

Nothing is left to graduate, because the lesson's reusable part was written
in the kit from the start. The Ollama adapter (`model.ts` and `compat.ts`)
went straight into `kit/ollama/`: CLAUDE.md adds a `kit/<provider>/` folder
once a second provider is in use, and this lesson added the second.
`model.ts` has a second user, `09d`'s mixed-model orchestrator, while
`compat.ts` is still used only here. Nothing has moved into the neutral
`kit/` yet. The four scripts are the lesson's experiments.

## Journal prompts

- Which Anthropic-specific features (`strict`, `cache_control`, thinking signatures, mid-conversation `role: "system"`) did your harness actually depend on, and which ones degraded silently?
- When is an Anthropic-compatible endpoint (`localhost:11434/v1/messages`) worth its tradeoffs versus writing a native provider adapter?
- After seeing two providers side by side (`kit/anthropic/` and `kit/ollama/`), what—if anything—has earned a move into neutral `kit/`?

## Sources tested here

The outside claims this lesson tested, with what its runs found. Each row in
[docs/sources.md](../../docs/sources.md) has the details and its *revisit when*.

- [Anthropic's long-running apps post](../../docs/sources.md#anthropic-harness-design-for-long-running-application-development)
  and [Marmelab](../../docs/sources.md#marmelab-the-state-of-ai-harness-engineering-2026):
  parts that helped an older model become dead weight on a newer one.
  **Held** across Haiku 5.5 and `gemma4:e2b`, in `07i` and `08d`.
- [mirai-s-ada](../../docs/sources.md#cary-palmer-mirai-s-ada): guardrails around a small
  local model close much of its gap on exact work. **Partly**, in `08c`.
- [opencode](../../docs/sources.md#opencode): off Claude, a harness loses things it relies
  on (mid-conversation system messages, thinking replay, `strict`).
  **Held**, in `08a` and `08c`.
- [Measuring on a local rig](../../docs/sources.md#alexey-fateev-measuring-on-a-local-rig):
  on a local server, changing the start of the prompt is what kills the
  cache. **Held**, in `08a`.
