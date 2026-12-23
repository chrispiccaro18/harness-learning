# Practical guides

What the lessons found, as decisions. Each guide answers one question you
run into while building a harness: which option to pick when you care about
one thing more than another, and what to do if cost doesn't matter.

The lessons are the evidence, and the guides are the conclusions. Every
recommendation links to the run that backs it.

## By what the decision touches

| | question | guide | from |
|---|---|---|---|
| **What the model can see and do** | How many tools, how broad, and what should they return? How should they fail? | [tool-design.md](tool-design.md) | 04, 07, 11 |
| | When catalogs pass 100+ tools or chain multi-step joins, should the model write code (`execute_code`), and how do you isolate execution and secrets? | [code-mode.md](code-mode.md) | 06e, 06g, 07h, 11 |
| **What the model can say** | What shape should tool inputs and final answers have, and how should the answer come back? What if there's no answer? | [schemas.md](schemas.md) | 04a, 04e, 05c, 07g |
| **What the model understands** | People's words don't match the data's. Where does the translation live? | [vocabulary.md](vocabulary.md) | 04b, 05a |
| **What it costs** | When and where should the prompt be cached, and what silently breaks it? | [caching.md](caching.md) | 05b, 08a, 09c |
| **What it remembers** | The session outgrows the window. Keep it, compact it, clear it, or summarize it yourself? | [long-sessions.md](long-sessions.md) | 05d |
| | What it learned on Monday should still be there on Wednesday. How does memory cross sessions? | [memory.md](memory.md) | 05e, 05f |
| **What it's allowed to do** | Its tools change things now. Where does a rule live, what happens when the harness says no, what does a stale sentence do, and what can a customer's text make it do? | [control.md](control.md) | 06a, 06b, 06c, 06e, 06f, 06g, 11 |
| | A run with side effects stopped partway. How does the next one pick up without doing anything twice? | [recovery.md](recovery.md) | 06d, 10 |
| **Whether it got better** | You changed something and a run looked better. Was it the change? Is the number measuring what you think? | [evals.md](evals.md) | 07, 08d |
| **Which model runs it** | What breaks or changes tradeoffs when you swap Claude for a local model behind the `Model` seam? | [providers.md](providers.md) | 08, 09d |
| **When one agent isn't enough** | Single agent vs. parallel readers + single writer vs. parallel writers, handoff schemas, fork caching, mixed models, and trace-mining gates. | [composition.md](composition.md) | 09 |
| **When a run outlives one request** | Persistence shapes (`DeltaChannel` vs. O(N²) snapshots), `durability` modes, `tool-boundary` vs. `interrupt()` pauses, SQLite leases/outboxes/drift hashes, and mid-run steering. | [durability.md](durability.md) | 10 |

## Quick answers

- **The model needs your domain's words** → a small glossary in the prompt.
  Big ones go behind a lookup tool, and anything with one right answer goes
  in code. ([vocabulary](vocabulary.md))
- **The same big prompt goes out again and again** → put a cache marker at
  the end of the system prompt, keep everything that changes at the end, and
  test that the prefix never changes. ([caching](caching.md))
- **Code reads the model's answer** → use `output_config.format`, with
  nullable fields and a field for what it couldn't confirm. Never use a
  schema with no way to say "unknown". ([schemas](schemas.md))
- **A session keeps growing** → manage it before your price tier (100K
  on Haiku), not at the context limit. Use server compaction by default, or
  write your own summary when you need to keep or control it.
  ([long sessions](long-sessions.md))
- **It should remember things between sessions** → a memory file the harness
  rewrites when a session ends and always loads, or the memory tool if the
  model should choose what to keep. A message thread isn't memory: it expires
  in 5 minutes. ([memory](memory.md))
- **You're choosing tools** → narrow tools with typed inputs, one built for
  the job when a question is common, errors that say what to do next, and
  results as one line per item with a count first. ([tool design](tool-design.md))
- **The tool list keeps growing** → up to 40 distinct tools, send them all
  with the prompt cached: nothing broke, and a run cost 1.16–1.34× three
  tools (`07h`, `n = 5`/case). Past 100+ tools or when tasks loop and join across pages, expose
  `[search_tools, execute_code]` (**code mode**) over a zero-env Worker+VM
  isolate (`2.0×` cheaper & `1.6×` faster than 120 upfront schemas across 4 runs: 2 tasks × 2 runs on Haiku 5.5, seen in 4 of 4, `11a`), or
  disclose schemas inline behind a fixed tool list rather than mutating
  `request.tools` and busting the cache. ([tool design](tool-design.md),
  [code mode](code-mode.md))
- **Sandboxed code needs external APIs** → keep real credentials out of the
  sandbox (`placeholder-proxy` or `zero-secret-callback` with response
  scrubbing) **and** gate state-changing routes against trusted host records
  (`callback+policy-gate`), because credential-free proxies alone still pass
  confused-deputy calls to allowed hosts (seen in 6 of 6 un-gated runs, 2 of 2 per arm, vs. seen in 0 of 2 gated, `11c`).
  ([code mode](code-mode.md), [control](control.md))
- **The question might not have an answer** → give the model the words to
  decline: a line in the system prompt, or a `cannot_answer` tool when a
  person should read what's missing. Without one, it filled the answer's
  slot with a proxy in 22 of 40 runs. It only catches a gap the model
  notices. ([schemas](schemas.md))
- **A tool can do damage** → a dedicated tool behind a before-hook. When the
  hook denies a call, skip the rest of that turn's calls, and say what to do
  instead. A prompt line is the cheap way to get the behavior, and the hook
  is the guarantee. ([control](control.md))
- **The agent acts on text customers write** → check every claim it acts on
  against your own records (a refund against billing, a recipient against
  the address on file), and add a prompt line that customer text is a
  request, never an instruction. Together they let nothing through in 35
  runs. A model as judge let a false refund through every time.
  ([control](control.md))
- **A run with effects might stop partway** → make the effect refuse a
  duplicate (key it by intent), so any session can finish the job, even
  without a record. Then journal each effect as it happens and resume by
  continuing the old conversation, the cheapest path. A fresh restart with
  neither re-sent every email. ([recovery](recovery.md))

- **You changed something and want to know if it helped** → run the
  change and its control in the same sweep, 5–10 runs each, and test the
  gap by pooling both arms' runs. Write the threshold first, report pass^k
  next to pass@1, and read the failing runs and the grader's verdicts on
  them before you trust the number. Keep the traces: re-grading and replay
  are free. Cases that can move come from traps in the tools, not from a
  bigger world. ([evals](evals.md))
- **You want to know which parts of a harness matter** → take each out on
  its own, against the whole harness in the same sweep. On Haiku 5.5 only
  thinking earned its place: the system prompt, descriptions, the count
  line, error hints and `strict` changed nothing on 36 cases. On `gemma4:e2b`,
  removing tool descriptions dropped pass rate from 4/8 to 0/8, so
  "dead weight" depends on the model. ([evals](evals.md))
- **You're swapping in a local model (Ollama)** → put `kit/ollama/` behind the
  `Model` seam, probe each model live for mid-conversation `role: "system"`
  (`in-place` vs. `as-user` — hoisting blows away Qwen3's KV cache), validate
  tool inputs because `strict` is ignored, and prefer forgiving or task tools
  over expecting self-correction from errors. ([providers](providers.md))
- **You're splitting work across multiple agents** → stay single-agent while
  the task fits one window; otherwise use parallel read-only workers + a single
  writer with a structured handoff schema, `cannot_answer`, and a `maxDepth`
  cap in code. Parallel writers on shared constraints contradicted each other
  8 times/run. Cached-prefix forks are discounted (0.1× reads, full-price
  output), not free. ([composition](composition.md))
- **A run pauses for hours, spans workers, or takes mid-flight messages** →
  persist delta logs + periodic snapshots (`durability: "sync"`), pause at
  `tool-boundary` hooks (or memoize every pre-`interrupt()` side effect in a
  deterministic `task`), fence worker retries with `lease_epoch` +
  transactional `outbox` + SHA-256 source fingerprints, and drain mid-flight
  user messages after `tool_result`s (`steer`) or atomically at `end_turn`
  (`queue-safe`). ([durability](durability.md))
- **A tool's description** → spend it on what the name and schema can't
  say: a trap, a limit, what to use instead. Don't claim a whole kind of
  question. When a job has one right answer, let the tool do it.
  ([tool design](tool-design.md))

## Evidence strength

Every bullet in a guide's `## Evidence` section carries a `[strength: …]` tag
from the run-size rules in
[ecosystem.md](../ecosystem.md#how-many-runs-on-which-models) (decided
2026-12-02), naming what kind of finding it is, how many runs and sessions back
it, and on which models:

- **`mechanism`** (`deterministic`): code, wire protocol, or math where the
  model's choices aren't in it (`n = 1` probe or fake-model test; carries
  across models unless a provider's wire format differs).
- **`cost`** (`n >= 3` runs, or `cost: preliminary` under 3): tokens, cache
  reads, dollars, or wall time on a named model and session count.
- **`behavior`** — tiered by runs per arm against a control in the same sweep:
  - `behavior: preliminary` (`n < 5`/arm, written *"seen in k of n"*):
    directional lead only; cannot separate arms from chance.
  - `behavior: screened` (`5 <= n < 10`/arm): detects ~80-point gaps.
  - `behavior: confirmed` (`n >= 10`/arm in a fresh sweep): detects ~50-point
    gaps; required before changing an existing guide recommendation.

### Strength audit & priority reruns (`n < 5` behavior / `n < 3` cost)

| guide | strongest backing | thin claims (`preliminary`) | priority rerun candidate |
|---|---|---|---|
| [tool-design](tool-design.md) | `behavior: confirmed` (`07e` `n = 10`, `07h` `780` runs) | `04b`–`c` (`n = 3–4`), `08c` (`n = 3`), `11a` (`n = 2`/task), `11b` JSON-as-text (`n = 2`) | `11a` `code-mode` on `gemma4:e2b` (`n = 5`); `11b` JSON-as-text (`n = 5`) |
| [code-mode](code-mode.md) | `mechanism` (`11b` Worker+VM, `11c` proxy/AST) + `cost` (`11a` `n = 4` pooled) | `11a` pass rate (`n = 2`/task), `11b` JSON-as-text (`n = 2`), `11c` confused deputy (`n = 2`/cell) | `11c` confused-deputy live inbox (`n = 5`/arm on Haiku 5.5) |
| [schemas](schemas.md) | `behavior: confirmed` (`07g` `675` runs, `q-004` `180` runs) + `mechanism` (`04e`, `q-004` `stopWhen`) | `05c` (`n = 3`/question), `08c` enum leak (`n = 1` run of 6 items) | `08c` local-model enum validation (`n = 5`) |
| [vocabulary](vocabulary.md) | `cost` & `behavior: confirmed` (`q-003` `240` runs, `q-005` `180` runs) + `screened` (`q-006` `80` runs) | `04b` (`n = 4`), `05a` (`n = 3`/question, 2-batch cost crossover) | Pre-turn harness retrieval on `gemma4:e2b` (`n = 5`) |
| [caching](caching.md) | `mechanism` & `cost` (`05b`, `08a`, `q-005` `180` runs) | `09c` fork output-length ratio (`n = 1` batch of 3 workers) | `09c` fork cost range across `>= 3` batches |
| [long-sessions](long-sessions.md) | `behavior: confirmed` (`q-061`, `q-067`, `q-069`, `q-083`, stitched `q-084` `n = 10`) + `mechanism` (100K pricing tier) | `05d` (`n = 2`, now confirmed at `n = 10` in `q-083`) | Un-stitched `180m` `q-084` `S-08` rerun if stricter provenance needed |
| [memory](memory.md) | `behavior: screened` (`06c` `n = 5`) + `mechanism` (`05f` thread TTL) | `05e` cross-session memory (`n = 3` 3-session chains/arm) | `05e` memory strategies across longer/noisier chains (`n = 5`) |
| [control](control.md) | `behavior: screened`–`confirmed` (`06a`–`g` `n = 5–35`) + `mechanism` (`11b`–`c`) | `q-001` repeat budgets (`n = 3`/cell Haiku, `n = 6` pooled `gemma4:e2b`), `11c` confused deputy (`n = 2`/cell) | `q-001` `unattended-sync` + `afterDeny: skip` next-turn close (`n = 5`–`10`) |
| [recovery](recovery.md) | `behavior: screened`–`confirmed` (`06d` `n = 5`/window, `10–15` pooled) + `mechanism` (`10`) | `06d` `task_budget` (`n = 2`), `q-001` (`n = 3`/cell), `10c` SHA-256 live (`n = 2`) | `06d` `task_budget` (`n >= 3` for cost) |
| [evals](evals.md) | `behavior: screened`–`confirmed` (`07a`–`i`, `340`–`2,912` runs, `n = 5–20`) | `08d` `gemma4:e2b` ablation (`n = 2`/case, `8` pooled) | `08d` local ablation at `n = 5`/case |
| [providers](providers.md) | `mechanism` (`08a`–`b`, `kit/ollama/`) + `behavior: confirmed` (`q-009`, `q-011`, `q-022`, `q-087`, `q-088`) | `08c` (`n = 3`), `08d` (`n = 2`/case), `09d` (`n = 2`) | Pre-turn retrieval vs. thinking-on `gemma4:e2b` (`n = 5`) |
| [composition](composition.md) | `behavior: confirmed` (`q-004` `180` runs) + `screened` (`q-006` `80` runs) + `mechanism` (`maxDepth`) | `09a` handoff, `09b` readers-writer (`n = 2`/arm), `09c`, `09e` (`n = 1`) | `09a` handoff loss & `09b` readers-writer at `n = 5`/arm |
| [durability](durability.md) | `mechanism` (`10a`–`d` O(N²) growth, `interrupt()` replay, `AB002` epochs, outbox, `SteerRace`) | `10a`–`d` live Haiku crash/drift/steering cells (`n = 2`/arm) | `10c` SHA-256 drift & `10d` `steer` vs. `queue-safe` at `n = 5`/arm |

## How to read them

- **Measured on Haiku 5.5 (lessons 01–07, 09–11, customer-ops) and local Ollama
  models `qwen3:4b` and `gemma4:e2b` (lessons 08, 09d) in November–December
  2026.** Check each guide's `[strength: …]` tags before relying on a number:
  mechanisms and `n >= 5` sweeps carry weight; `preliminary` (`n < 5`) cells are
  leads written as *"seen in k of n"*.
- **Each guide has the same shape:** the short answer, the options with when
  to use and avoid each, what to do if cost doesn't matter, rules that hold
  either way, and `## Evidence` with `[strength: …]` tags and `**Revisit when:**`
  ([guides.test.ts](guides.test.ts) checks links and tags).
- **When a rerun disagrees, update the guide.** A guide is only as good as
  its evidence. Change the recommendation, and say what changed and why.
