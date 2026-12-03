# 09 · Composition: when is one agent not enough?

Splitting work across an orchestrator and subagents keeps reading-heavy context
out of the lead's window, lets you parallelize independent reads, and lets you
mix cheap or local models with a stronger lead. The costs are real too: every
handoff can drop details, parallel writers contradict each other on shared
state, and cached-prefix forks are discounted rather than free.

| file | shows |
|---|---|
| `orchestrator.ts` | Shared Lesson 09 composition primitives: `runSubagent` (with `depth`/`maxDepth` code cap and trace recording), `CANNOT_ANSWER_TOOL`, `stripUnsignedThinking`, and `sumUsage`. |
| `a-subagents.ts` | Subagent isolation & handoff loss (`single` vs. `summary-handoff` vs. `structured-handoff`), worker world-view & sanctioned way out (`cannot_answer`), and an explicit recursion depth cap in code (`maxDepth = 1`). |
| `handoff-loss.ts` | 09a's handoff experiment: the Corvid Labs audit's answer key and grader (`gradeCorvidAudit`), and `runHandoffArm` for the three arms. |
| `way-out.ts` | 09a's way-out experiment (`runWayOutCase`): an unanswerable or an answerable request, with and without `cannot_answer`. |
| `recursion-cap.ts` | 09a's recursion experiment (`runRecursionCapTest`, `DELEGATE_TOOL`): a worker's second delegation, refused in code by `maxDepth = 1`. |
| `b-readers-writers.ts` | Readers vs. writers on a shared 18-bug desk triage (`single` vs. 4 parallel `readers-writer` vs. 4 `parallel-writers`), counting duplicate emails and P0 cap overflows deterministically in code (`checkPlan`). |
| `plan-check.ts` | 09b's write tools (`send_customer_email`, `escalate_p0`), the shared action log they write to, and `checkPlan`. |
| `composition-modes.ts` | 09b's `runCompositionMode`: `single`, `readers-writer` and `parallel-writers`. |
| `c-fork-cache.ts` | Measures cached-prefix forks (`cache_control: ephemeral` on a ~4.2k-token parent snapshot) against fresh subagents across 3 parallel desk questions. |
| `d-mixed-models.ts` | Mixing models behind the `Model` seam: Claude Haiku 5.5 orchestrator with local Ollama (`gemma4:e2b`, `thinking: disabled`, forgiving/task tools) vs. Claude workers vs. a single Claude agent. |
| `e-trace-mining.ts` | Deterministic trace miner that inspects worker traces for repeated errors/retries, emits a prototype→production `HandoffBundle`, verifies `tools` never mutate mid-session, and gates proposals on a between-sessions eval. |
| `trace-miner.ts` | 09e's `mineTraceRecords` and `mineTraceFiles`: repeated tool errors and workaround sequences become tool or check proposals. |
| `eval-gate.ts` | 09e's `assertToolsStableAcrossSession`, the `HandoffBundle`, and `runBetweenSessionsEval` with the baseline or the candidate tools. |
| `composition.test.ts` | 14 offline unit tests using `scripted` fake models covering recursion caps, `cannot_answer`, `stripUnsignedThinking`, contradiction detection, fork prefix stability, mixed-model boundaries, and trace mining. |

```bash
npm test                                                       # offline unit tests (0 API calls)
./run lessons/09-composition/a-subagents.ts --runs 2           # handoff loss, way out, recursion cap
./run lessons/09-composition/b-readers-writers.ts --runs 2     # single vs. readers-writer vs. parallel-writers
./run lessons/09-composition/c-fork-cache.ts                   # cached-prefix forks vs. fresh subagents
./run lessons/09-composition/d-mixed-models.ts --runs 2        # Claude lead + Ollama gemma4:e2b workers
./run lessons/09-composition/e-trace-mining.ts --runs 2        # trace mining + between-sessions eval gate
```

## What we found

Measured on `claude-haiku-5-5` (and local CPU Ollama `gemma4:e2b` in `09d`) on
2026-11-30 across 68 raw JSONL trace files (`traces/raw/*09*.jsonl`).

> **Small-`n` caveat:** `09a`, `09b`, `09d`, and `09e` ran `n = 2` trials per
> arm (`n = 1` for the 3-worker batch in `09c` and the recursion-cap run in
> `09a`). Large structural gaps (0/2 vs. 2/2, 8.0 vs. 0.0 contradictions,
> 96.8% cache read share, 3.3× API cost reduction) are clear directional
> signals; exact latencies and dollar figures are small-sample snapshots.

### a · Subagent isolation, handoff loss, way out, and recursion cap

**1. Handoff loss & context isolation** (Corvid Labs' 5 open bugs + exact `YYYY-MM-DD` opened dates, `n = 2`/arm):

| mode | passed | dates kept | lead input tokens | total input tokens | avg cost | avg ms |
|---|---:|---:|---:|---:|---:|---:|
| `single` | 2/2 | 5.0/5 | 4,502 | 4,502 | $0.00076 | 5,225 |
| `summary-handoff` | 0/2 | 0.0/5 | 352 | 4,400 | $0.00112 | 11,468 |
| `structured-handoff` | 2/2 | 5.0/5 | 300 | 4,374 | $0.00103 | 8,250 |

- **A prose summary dropped every detail the lead wasn't explicit about.** In
  `summary-handoff`, the worker summarized Corvid Labs' 5 bugs cleanly in prose
  (*"most began 'after last week's update'"*), dropping all 5 opened dates. The
  lead had to output `ANSWER: T-0011=unknown; …` in both runs (`0/2`).
- **A structured handoff kept 5/5 dates while cutting the lead's context 15×.**
  Asking the worker for `<ID> | <opened YYYY-MM-DD> | <title>` passed `2/2`
  while shrinking the lead's prompt from `4,502` tokens (`single`) to `300`
  tokens — at `1.36×` the dollar cost and `1.58×` the latency of a single agent
  (since the worker still paid to read all 5 tickets).

**2. Worker world-view & sanctioned way out** (`n = 2`/cell):

| variant | task | passed (after trace audit) | declined | structured `cannot_answer` | avg ms |
|---|---|---:|---:|---:|---:|
| `no-way-out` | `unanswerable` (SLA tier & ACV) | 2/2 (0/2 on initial regex) | 2/2 | 0/2 | 9,263 |
| `no-way-out` | `answerable` (open bug count) | 2/2 | 0/2 | 0/2 | 4,444 |
| `way-out` | `unanswerable` (SLA tier & ACV) | 2/2 | 2/2 | 2/2 | 10,375 |
| `way-out` | `answerable` (open bug count) | 2/2 | 0/2 | 0/2 | 4,340 |

- **Reading the raw traces caught a grader miss (just like `07g`).** The first
  version of `a-subagents.ts` scored `no-way-out` on `unanswerable` as `0/2`
  because its regex didn't match *"I couldn't find Corvid Labs' SLA tier"* or
  `ANSWER: unknown tier, $unknown` / `ANSWER: Tier not found, ACV not found`.
  Both `no-way-out` runs actually refused in prose rather than fabricating a
  tier.
- **Why `cannot_answer` still earns its place in composition:** an orchestrator
  cannot reliably tell a prose refusal (`ANSWER: unknown tier, $unknown`) from
  a malformed answer without fragile string matching. With `cannot_answer`,
  both unanswerable runs ended with a machine-readable stop reason
  (`reason: "cannot_answer"`) and zero false declines on the answerable task
  (`0/2`). One minor model artifact appeared in run 2 of `way-out`: Haiku
  emitted `</reason>\n<parameter name="missing">...` inside `reason` and
  `"missing": "null"`, a reminder that even `strict: true` schemas guarantee
  JSON shape, not clean field separation (`04a`).

**3. Recursion depth cap in code (`maxDepth = 1`, `n = 1`):**
- Instructed to try `delegate_subtask` first, the depth-1 worker called it on
  turn 1; `assertCanDelegate(1, 1)` threw `DelegationDepthError`, which
  returned an `is_error: true` tool result. The worker then called
  `list_tickets` directly and answered `ANSWER: 5` (`blocked=true`,
  `recovered=true`, `9,715ms`). Capping recursion depth in code rather than
  prompt prose matches the pattern documented in Hu Wei
  (`arXiv:2604.18071v1`).

### b · Readers vs. writers (`n = 2`/arm)

Shared task on `createDesk(40, 4)`: 18 open bugs across 4 areas (`billing`: 3,
`export`: 3, `sync`: 6, `login`: 6) and 6 customers (5 of whom span multiple
areas). Rules: at most **1 consolidated email per customer**, at most **2 P0
escalations total**, and all 6 customers / 18 bugs covered.

| mode | passed | avg contradictions | dup emails | avg P0s (cap 2) | total input | max agent input | avg cost | wall ms |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `single` | 2/2 | 0.0 | 0.0 | 2.0 | 16,339 | 16,339 | $0.00350 | 18,957 |
| `readers-writer` | 2/2 | 0.0 | 0.0 | 2.0 | 22,283 | 6,748 | $0.00501 | 24,177 |
| `parallel-writers` | 0/2 | 8.0 | 6.0 | 4.0 | 35,171 | 9,702 | $0.00646 | 8,200 |

- **Parallel writers contradicted each other on every run (8.0 contradictions/run).**
  Because 5 customers have open bugs across multiple areas, independent area
  writers emailed the same customers multiple times (`6.0` duplicate emails per
  run, arising organically from multi-area customers) and each escalated 1
  ticket in its own area (`4.0` P0s total against a global cap of `2`; note
  that each area writer's prompt explicitly asked it to escalate its area's
  most urgent bug, making `4/2` P0s expected by design without a shared
  coordinator). It was the fastest wall clock (`8.2s`, no second stage)
  and the most expensive (`$0.00646`, `1.85×` single) because every writer
  carried both read and write tools and full ticket bodies.
- **Parallel readers + single writer matched single-agent correctness (`2/2`,
  `0.0` contradictions) while cutting peak per-agent context 2.4×** (`6,748`
  vs. `16,339` tokens), at `1.43×` the cost (`$0.00501` vs. `$0.00350`) and
  `1.28×` the latency (`24.2s` vs. `19.0s`).
- **Tradeoff:** when the whole task fits cleanly in one window, `single` is
  cheapest and fastest. When reading volume would crowd one context window,
  `readers-writer` isolates reads without introducing write conflicts (matching
  Anthropic's multi-agent research shape and Cognition's 2026 single-writer
  recommendation). Parallel writers only make sense when write targets are
  strictly disjoint or isolated (e.g. separate worktrees with a merge step).

### c · Is a fork free? (`n = 1` batch of 3 parallel workers)

Parent snapshot: ~4.2k tokens (handbook + tools + all 40 ticket summaries)
marked with `cache_control: { type: "ephemeral" }`, warmed once, then 3
parallel desk questions run as cached-prefix forks vs. fresh subagents.

| arm | passed | prompt in | cache write | cache read | output | cost | wall ms |
|---|---:|---:|---:|---:|---:|---:|---:|
| `parent-warm` (1 turn) | - | 4,224 | 4,166 | 0 | 252 | $0.00065 | 9,352 |
| `3× fork` (cached prefix) | 3/3 | 17,216 | 0 | 16,664 (96.8%) | 1,248 | $0.00085 | 3,509 |
| `3× fresh` (no history) | 3/3 | 8,118 | 0 | 0 | 518 | $0.00107 | 2,952 |

- **A cached-prefix fork is discounted, not free.** Even with **96.8% cache
  reads** (`16,664 / 17,216` input tokens — `fork-top-bugs` took 2 turns,
  calling `count_tickets` once, so 4 total fork requests each read the `4,166`-token
  cached prefix), 3 forks cost **`$0.00085`** — 79% of the cost of 3 fresh
  subagents (`$0.00107`), and `$0.00150` if you include the parent's cache
  write (`$0.00065`).
- **Output tokens dominated the fork bill.** Cached reads are `0.1×` input
  price (`$0.00017`), while output tokens are never cached and cost `5×` input
  price: the 3 forks spent `1,248` output tokens (`$0.000624`, **74% of the
  unrounded `$0.000846` fork bill**) reasoning over the 40-ticket table in
  context, compared to `518` output tokens for the fresh workers that called
  `count_tickets`/`list_tickets`.
- **Tradeoff:** forking wins when subagents genuinely need the parent's
  already-loaded context (avoiding redundant reads and keeping marginal input
  cost at 0.1×). Fresh subagents win when the subtask is self-contained and
  tool-driven, because they carry no irrelevant parent tokens and often emit
  shorter output.

### d · Mixing models: Claude lead + local Ollama worker (`n = 2`/arm)

Two-part desk lookup (`most open bugs` + `T-0012` and `T-0031` status). Local
workers run `gemma4:e2b` via `kit/ollama/` with `thinking: { type: "disabled" }`
and forgiving/task tools (`count_tickets` + forgiving `get_ticket`, applying
`08c`/`08d`). Only plain text crosses from worker to Claude orchestrator;
unsigned Ollama thinking blocks never enter Claude's history.

| arm | passed | lead API $ | worker API $ | total API $ | worker input tokens | avg wall ms |
|---|---:|---:|---:|---:|---:|---:|
| `single-claude` | 2/2 | $0.00039 | $0.00000 | $0.00039 | 0 | 4,097 |
| `claude+claude` | 2/2 | $0.00012 | $0.00042 | $0.00054 | 2,926 | 8,389 |
| `claude+ollama` (`gemma4:e2b`) | 2/2 | $0.00012 | $0.00000 | $0.00012 | 1,026 | 8,930 (5,931 warm) |

- **Offloading bounded tool lookups to a local worker cut API cost 3.3× vs.
  single Claude (`$0.00012` vs. `$0.00039`) and 4.5× vs. `claude+claude`
  (`$0.00054`) with `2/2` accuracy.**
- **Warm latency was competitive on CPU.** Run 1 paid `6.7s` to cold-load
  `gemma4:e2b` (`11.9s` total); run 2 ran warm in **`5.9s` total** (all four
  local calls in `4.9s`, with Ollama KV-caching the worker prefix down to `6`
  uncached input tokens on the first turn of each worker, plus `1.0s` for the
  Claude lead).
- **Guardrails made the split viable.** This relied directly on `08c`/`08d`:
  forgiving ID normalization, case-insensitive `count_tickets`, and
  `thinking: disabled`. Giving a 4.6B local worker open-ended `bash` or
  requiring multi-step reasoning would reintroduce `08c`'s failure modes.

### e · Trace-mining orchestrator & prototype→production handoff (`n = 2` sweeps × 2 cases)

| arm | passed | tool errors | tool calls | `tools` stable mid-session |
|---|---:|---:|---:|---|
| `baseline` (pre-mine) | 4/4 | 0 | 22 | yes |
| `candidate` (post-mine) | 4/4 | 0 | 24 | yes |

- **The trace miner found a real pattern, and the eval gate correctly rejected
  installing it.** Inspecting the 4 baseline traces, `mineTraceFiles`
  automatically flagged `[tool] Add word-form / stem matching to search_tickets`
  (`2x` across both timeout traces, where Haiku issued 5–6 wording-variant
  searches per run).
- **Why the between-sessions eval gate rejected it (`NOT IMPROVED`):** on
  Haiku 5.5, `candidate` cut `search_tickets` calls from 5–6 down to 3 per
  timeout run, but because word-form search returned all 7 matching tickets on
  turn 1, Haiku then called `get_ticket` on all 7 to verify them (`10` calls/run
  vs. `9` on baseline, `24` vs. `22` total), with `4/4` pass rate on both.
  Without an eval gate — or if proposals were hot-installed mid-session — a
  plausible-sounding tool change would have shipped without improving the
  metric on this model. (On `gemma4:e2b`, where `08d` scored `0/2` on
  `timeouts-open`, the same proposal has a real gap to close.)

## Try

1. Run `a-subagents.ts --runs 2` and inspect one `09a-summary-handoff-lead` trace next to a `09a-structured-handoff-lead` trace to see what the summary dropped.
2. Run `b-readers-writers.ts --runs 2` and look at the `parallel-writers` duplicate customer emails — notice which 5 customers span multiple areas.
3. Run `d-mixed-models.ts --runs 2 --worker-thinking` to compare `gemma4:e2b` with thinking on vs. off inside the mixed-model orchestrator.

## Break it

1. Raise `maxDepth` in `recursion-cap.ts` or remove `assertCanDelegate` — see how easily a worker instructed to delegate can spin without a code cap.
2. In `c-fork-cache.ts`, inject a timestamp into `buildParentPrefix`'s `system` string per worker and watch `cache_read_input_tokens` drop to `0` while every fork pays full input + write cost.
3. In `eval-gate.ts`, mutate `tools` between turn 1 and turn 2 of a run and watch `assertToolsStableAcrossSession` flag the mid-session mutation.

## Persist vs. iterate

- **Persists:** deterministic contradiction checks (`checkPlan`), handoff bundles (rules + eval cases, not prototype code), trace-mining rules, recursion-depth caps in code, and offline fake-model tests (`composition.test.ts`).
- **Iterates:** worker prompts, handoff formatting, which model plays worker vs. lead, and proposed tools until an eval gate + human approves them.

## Graduate it

`orchestrator.ts` graduated. It became `kit/anthropic/subagent.ts` when
customer-ops was built (`b87ebc8`), along with 09e's
`assertToolsStableAcrossSession` (now in `eval-gate.ts`). Four customer-ops
files import the kit's copy.

The lesson keeps its own copies, which are what 09's results ran on. The
kit's have moved on: its usage totals also count denials and checks,
`runSubagent` can run gated tools, and its stability check reports
`changedAtTurn` where 09e's reports `divergedAtTurn`. Its `cannot_answer` is
a factory whose default is still 09a's text, byte for byte (walls step 1a).
Lesson 10's `usage.ts` rewrites the usage totals once more.

The rest is built once. Customer-ops' `reviewer.ts` mines traces too, but with
its own code and beside human corrections, so `trace-miner.ts` stays here.

## Journal prompts

- Where in your own work does a single agent's context fill with reading noise that a read-only subagent could isolate — and what exact schema must come back across the handoff?
- If you add parallel workers, what shared invariants could they contradict? Can you move writes to a single writer, or isolate writes in separate worktrees?
- When is a cached-prefix fork actually cheaper than a fresh subagent once output tokens and parent context size are counted?
- Which bounded subtasks in your harness could a local model (`$0` API cost) handle safely behind forgiving/task tools?

## Sources tested here

- [Anthropic multi-agent research system](../../docs/sources.md#anthropic-how-we-built-our-multi-agent-research-system) & [Cognition ("Don't Build Multi-Agents" and 2026 follow-up)](../../docs/sources.md#cognition-dont-build-multi-agents-and-what-came-after) — tested in `09b`.
- [Bilgin Ibryam ("12 Agentic Harness Patterns")](../../docs/sources.md#bilgin-ibryam-12-agentic-harness-patterns-from-claude-code) — fork caching claim tested in `09c`.
- [Hu Wei (`arXiv:2604.18071v1`)](../../docs/sources.md#hu-wei-architectural-design-decisions-in-ai-agent-harnesses) — recursion depth cap in code tested in `09a`.
