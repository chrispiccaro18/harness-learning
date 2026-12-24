# The lab

What the lab has run and what's still open, by category. It replaced
`docs/syllabus.md` on 2026-12-01, when the repo stopped being a course and
became a lab that agents run.

| file | what it holds |
|---|---|
| [ecosystem.md](ecosystem.md) | how the lab connects to the watch, the builder and the field harnesses, plus the four threads and the ground rules |
| this file | for each category: what's been run, and what's open |
| [guides/](guides/README.md) | what the runs concluded, as decisions |
| [queue.jsonl](queue.jsonl) | the hypotheses being run now (at most 3) |
| [changes.md](changes.md) | the weekly log of what changed |
| [`field/`](../field/) | the harnesses that do real work, each with its plan: [spygame](../field/spygame/PLAN.md), [customer-ops](../field/customer-ops/PLAN.md). Their domains are in `envs/` |
| [`experiments/`](../experiments/README.md) | where agents run queue items and watch picks |
| [templates/CANDIDATES.md](../templates/CANDIDATES.md) | harness shapes, and how close each is to becoming a template |

## How to use it

- **Lesson IDs are run IDs.** `07i` is lesson 07, script `i`. Everything
  cites them, so they stay as they are. A queue item runs in `experiments/`
  (`npm run new`) and is cited by its `q-` ID and a link to its folder pinned
  to a commit, so the folder can be retired without breaking the citation.
  `npm run retire` refuses a folder that a file outside the logs names by
  plain path.
- **Each category lists what's been run and what's open.** A "Run" line
  points at the lesson that holds the details. The category's guide holds the
  decision. An "Open" item hasn't been run.
- **Any agent can add an open item.** Mark it *(from sources)* when an
  outside source suggested it, and give the source an entry in
  [sources](sources.md). An item tied to one field harness goes in that
  harness's plan (`field/<name>/PLAN.md`) instead.
- **When a lesson finishes,** set its status in the [lesson index](#lesson-index)
  and move its items from Open to Run in each category it touched.
- **The queue draws from the open items,** and from watch handoffs and field
  findings. See [The queue](#the-queue).

## The queue

[`docs/queue.jsonl`](queue.jsonl) holds the hypotheses being run now. It has
one writer, the **queue keeper**: one agent session at a time, which also
writes [changes.md](changes.md). Every other agent reads the queue and
proposes through the places hypotheses already come from:
- an open item here
- a watch handoff
- a field harness's finding
- a gap the builder printed

The keeper picks from those, so two agents never edit the queue at once.
This is readers with one writer, as in `09b`.

**Limits** (decided 2026-12-01, see [ecosystem.md](ecosystem.md#observatory--lab-hypotheses)):
- at most 3 open
- up to $10 of API spend each, with a control in the same sweep as every arm
- dropped after 14 days untouched, or when testing what would falsify it
  would cost more than its budget

**Format.** One JSON object per line, appended and never edited. The queue's
state is derived from the lines:
- an item is open until it gets a `closed` or `dropped` line
- its spend is the sum of its `ran` lines
- its age is the time since its last line

Every `opened` line carries the same envelope. It's what the keeper needs to
hold the limits and write the weekly log:
- `source`: `{ "kind": "watch" | "field" | "lab", "ref": … }`
- `claim`, `expect`, and `falsified_if`: written before the run
  ([ground rule 8](ecosystem.md#ground-rules))
- `control`, `budget_usd`, and `lands_in`: the guide, source status or
  template candidate the result could change

What else it carries depends on where it came from (decided 2026-12-01):
- **watch:** a fixed `brief`, the same lines the watch handoff asks for:
  `mechanism` vs. `baseline`, `env_or_trap`, `metric`, `retire_path`. These
  come from outside code we can't go back to, and they're compared across
  repos, so the format stays fixed.
- **field:** a free-form `detail`, plus `data`: where the harness keeps what
  it saw (traces, corrections, an eval split). We own that data and can go
  back to it, so the format follows whatever the harness found. Harness
  findings come here, not domain findings. A harness can also fix itself
  (customer-ops' reviewer installs checks). Each fix makes a new version and
  writes down its claim in the harness's `versions.jsonl`. The keeper opens
  a field item for a claim that goes against a guide's pick or shows up in a
  second harness ([decided 2026-12-02](ecosystem.md#changes-made-in-the-field)).
- **lab:** an open item from this file, with a free-form `detail`.

`ran` lines carry `spent_usd`, `runs` (a path), `model`, `n` (runs per cell)
and `result`. A line written after the fact carries `"backfilled": true`.

```jsonl
{"ts":"2026-12-03","id":"q-003","event":"opened","source":{"kind":"watch","ref":"opencode commit:0d11353"},"claim":"…","expect":"…","falsified_if":"…","control":"…","budget_usd":10,"lands_in":"docs/guides/tool-design.md","brief":{"mechanism":"…","baseline":"…","env_or_trap":"…","metric":"…","retire_path":"…"}}
{"ts":"2026-12-05","id":"q-003","event":"ran","spent_usd":0.4,"runs":"experiments/03-…/README.md","model":"claude-haiku-5-5","n":5,"result":"…"}
{"ts":"2026-12-06","id":"q-003","event":"closed","outcome":"guide-changed","changed":["docs/guides/tool-design.md"]}
```

`event` is one of:
- `opened`
- `ran`
- `closed`, with an `outcome` of `guide-changed`, `no-change` or
  `inconclusive`, and `changed`: the files it changed
- `dropped`, with a `reason`

IDs are `q-NNN` and never reused. `npm run queue` (`scripts/queue.ts`) derives
open slots, spend and age, enforces the envelope and limits on writes (`open`,
`ran`, `close`, `drop`), and builds the keeper's triage + weekly packet
(`npm run queue -- digest`). An agent running a queue item drops a receipt
(`experiments/<NN-name>/receipt.json` or `field/<name>/runs/<id>.receipt.json`:
`{ id, spent_usd, runs, model, harness?, n, result, proposed_close? }`) instead
of editing `queue.jsonl` directly; the keeper ingests it with
`npm run queue -- ran --from-receipt <path>`, and `npm run retire` refuses to
delete an experiment folder whose receipt hasn't been logged.
This is a starting shape. Change it when it strains, and log the seam in
[ecosystem.md](ecosystem.md#seam-log).

## Lesson index

| # | lesson | question | status | categories |
|---|---|---|---|---|
| 01 | Raw calls | What is the model, seen from the harness? | run | foundations |
| 02 | Agent loop | What turns a model into an agent? | run | foundations |
| 03 | Fake model | How do you test a harness without paying for the model? | run | foundations |
| 04 | Tool design | What should the agent be able to see and do? | run | tools, schemas, vocabulary |
| 05 | Context | What goes in the window, and what stays out? | run | vocabulary, caching, schemas, long sessions |
| 06 | Control | How does the harness stay in charge? | run | control, recovery |
| 07 | Traces & evals | How do you know a change helped? | run | evals, tools, schemas |
| 08 | Providers | What changes when the model isn't Claude? | run | providers, caching, tools, evals |
| 09 | Composition | When is one agent not enough? | run | composition, schemas, caching, providers, evals |
| 10 | Durability & async runs | How does a harness pause, survive crashes, and accept mid-run steering? | run | recovery |
| 11 | Code mode & isolated execution | When should the model write code to call tools, and how do you isolate execution without handing it secrets? | run | tools, caching, control |

Runs outside the lessons are cited by where they live: a field harness's
comparison (customer-ops Slice 1, in `field/customer-ops/README.md`) or a
queue item (`q-001`, in its `experiments/` folder).

## Categories

The categories follow the [guides](guides/README.md). The numbers in "Run"
lines come from the lesson READMEs, and most rest on 2–10 runs on one model.
Read the lesson before relying on one.

### Foundations

How a harness talks to a model, loops, and gets tested for free. There's no
guide: the other categories build on these mechanics.

**Run:**
- `01`: the model is a stateless function. Every request carries everything
  it will know, and the harness owns the transcript, the trace and the
  environment. Content blocks, `stop_reason`, `usage`, effort and adaptive
  thinking, and the append-only transcript. Thinking blocks are signed and
  bound to the history before them. The trace (one JSON line per API call)
  persists, and `messages` is rebuilt from it.
- `02`: an agent is a loop. `tool_use` and `tool_result` pairing, parallel
  calls, errors as results, the turn limit, and the SDK's tool runner. A side
  quest, [experiment 01 (resume)](https://github.com/chrispiccaro18/harness-learning/tree/f4d30bf3abb48a13d82dbd0c04da651c1ef8f76e/experiments/01-resume), added an append-only session log, with
  environment state rebuilt by replaying tool calls.
- `03`: to a harness, the model is a parameter. Scripted, replayed and
  recorded models test the harness for free. Golden traces are regression
  fixtures, and faking `fetch` tests the SDK too. The kit graduated here.

**Open:** nothing listed.

### Tools

What the model can see and do. Guides: [tool design](guides/tool-design.md),
[code mode](guides/code-mode.md).

**Run:**
- `04`: tools are the model's senses and hands. Errors steer: a leaked
  exception, "not found", a helpful message and a forgiving tool get very
  different behavior. Granularity: one general tool (`bash` against a fake
  shell) vs. narrow tools vs. one built for the job. What a result returns
  (format, size, paging) sets the cost of every later turn.
- `07e`:
  - A search that matches a word's forms fixed `timeouts-open` (10 of 10
    against 5 of 10, p 0.035) at 1.08× the cost.
  - Tool descriptions mostly didn't matter. The one sentence that earned its
    place warned about a trap (7 of 20 with it, 1 of 20 with no description).
  - A tool that could group by title got `most-common-issue` 10 of 10, for
    less than the control.
- `07h`: 40 tools broke nothing on Haiku 5.5, and with caching a run cost
  1.16–1.34× three tools. The tools were loaded up front, deferred behind a
  search (hand-written with `tool_reference` blocks, or the API's BM25) or
  masked. Deferral cut the first request by up to 86% and saved nothing.
  Under deferral, the search picked the tool. The API takes at most 20 strict
  tools.
- `08c`: on `gemma4:e2b`, forgiving tools (3/3 vs. 0/3 terse or helpful) and
  task tools (3/3 vs. 0/3 custom `bash`, 1/3 narrow) closed the gap with
  Haiku.
- `11a`: 120 tools and multi-step joins across 4 tables, 5 ways of
  delivering tools, Haiku 5.5, 2 tasks × 2 runs per arm. All 5 passed 4/4.
  Code mode (`search_tools` plus `execute_code`) cost $0.0028 a run against
  $0.0055 for all 120 schemas up front, and took 7.2s against 11.4s. See
  [Caching and cost](#caching-and-cost) for what changing the tool list did.
- `11b`: code mode's own failure modes, 2 runs each. Payloads returned as
  JSON inside a string caused `TypeError` retries that Haiku recovered from
  (2/2) at 2.6× the cost. On a slow upstream, Haiku batched its calls with
  `Promise.all` (2/2).
- Customer-ops Slice 1 (Haiku 5.5, 2 runs per scenario): when a customer
  had no matching tickets, a bare "0 tickets found" led to 6–8 retried
  searches in the two arms with the glossary in the prompt, and one ran out
  of turns. A one-time hint giving the customer's total ticket count let the
  `retrieve-gate` arm finish in 4–5 turns.
- `q-008` / Spygame PATH//HACK 3-shape surface comparison
  ([results](../field/spygame/runs/q-008.md)), `n = 5` matched seeds (`42..46`,
  `15` live fights on Haiku 5.5, `$0.3298`, closed `guide-changed`):
  `vision-semantic-gated` won `5/5` (`1.4%` invalid/no-op, `-76.3%`,
  `$0.0085`/fight = `4.52×` cheaper) and `headless-gated` won `4/5` (`0.0%`
  invalid/no-op, `-100%`, `$0.0083`/fight = `4.65×` cheaper / `6.88×` on wins)
  vs. `vision-raw-keyframes` (`2/5` wins, `6.1%` invalid/no-op, `$0.0385`/fight),
  while `vision-raw-keyframes` remained the only surface surfacing spatial drag
  snap-back and hitbox UX issues.
- `q-075` / Spygame PATH//HACK 3-shape confirmation (stitched `n = 15` across
  `8` seeds on `france`,
  [results](../field/spygame/runs/q-075.shapes-confirm.md), `45` live fights on
  Haiku 5.5, `$0.7769` total proxy / `$0.7012` matched spend, closed
  `no-change`): stitched from `attempt-1` (`seeds 42..48`) + `attempt-2`
  (`seeds 42..49`) after 60m timeouts. Cost/speed/UX hierarchy held —
  `vision-semantic-gated` (`11/15` = `73.3%`, `$0.0085`/fight = `3.71×` cheaper
  total / `4.97×` player, `149.8s`), `headless-gated` (`10/15` = `66.7%`,
  `$0.0068`/fight = `4.61×` cheaper total / `8.94×` player, `52.8s` = `4.52×`
  faster, `0/275 = 0.0%` inv/noop), `vision-raw-keyframes` (`8/15` = `53.3%`,
  `$0.0314`/fight, `238.6s`, `51/577 = 8.8%` inv/noop, `22` `ux_mismatch`
  findings) — while win-rate differences were non-significant (`p = 0.4520` /
  `0.7123` / `1.0000`) due to `4/15` early `end_turn` abandonments per shape
  and `9` unfixed Surface B `pick_option` errors (`4.6%` inv/noop, `-48.1%`).
- `q-014` / `envs/desk/` empty-search cardinality hints
  ([experiment 03](https://github.com/chrispiccaro18/harness-learning/tree/dbb9066c8e17b607c54c8c454b45cb739c68ca96/experiments/03-empty-search-cardinality)),
  `n = 10` (`60` Haiku 5.5 runs, `$0.0557`, closed `no-change`): met the `-15%`
  pooled falsifier (`-13.2%` searches, `p = 0.0998`, `30/30` accuracy on both
  arms) because Haiku parallel-batched Turn-1 synonyms on `K = 5`, while
  cutting total calls `-28.8%` (`p = 0.0020`) on `K = 0` and searches `-23.1%`
  (`p = 0.0115`) on `K = 2`.
- `q-026` / Spygame Surface C `auto-triggered-keyframes` vs. `always-keyframes`
  ([results](../field/spygame/runs/q-026.md)), `n = 5` matched seeds
  (`42..46`, `15` live fights on Haiku 5.5, `$0.4852`, closed `no-change`):
  `auto-triggered-keyframes` won `4/5` (`80%`, `$0.0351`/win) vs.
  `always-keyframes` `1/5` (`20%`, `$0.1028`/win, `4` early abandonments) and
  `baseline-settled` `3/5` (`$0.0383`/win), cutting strip tokens `-87.2%` while
  matching spatial snap-back `ux_mismatch` detection (`11` vs. `10`). Raw
  cost/fight was `+36.6%` (`$0.0281` vs. `$0.0206`) because `always-keyframes`
  abandoned early and `seed=46` crossed Haiku's 100K long-context tier.
- `q-034` / Wide `bash` (tidy vs. messy files) vs. narrow typed tools
  ([results](../scripts/sweeps/runs/q-034.bash-vs-narrow.md)), `n = 5` (`60`
  Haiku 5.5 runs on `spain`, `$0.0871`, closed `no-change`): `bash-tidy`
  (`18/20` = `90.0%`, `$0.0022`/run, `8.5s`) beat `bash-messy` (`14/20` =
  `70.0%`, `0/5` on multi-filter `q4`, `p = 0.2275`, `$0.0017`/run) and
  solved regex synonym search (`q2` `5/5`) where `narrow-tools` (`15/20`,
  `0/5` on `q2`) missed, while `narrow-tools` went `15/15` on structured
  queries at `4.4×` lower cost (`$0.0005`/run) and `0.00` tool errors.
- `q-040` / Spygame Surface C `auto-triggered-keyframes` `n = 10` confirmation
  ([results](../field/spygame/runs/q-040.spygame-s02-keyframes.md)), `n = 10`
  matched seeds (`42..51`, `30` Haiku 5.5 fights on `spain`, harness
  `38ffa085069b`, `$0.6922`, closed `no-change`): `auto-triggered-keyframes`
  won `8/10` (`80.0%`, `$0.0181`/fight, `$0.0226`/win) vs. `always-keyframes`
  `3/10` (`30.0%`, `+50.0 pp`, `p = 0.0685`, `$0.0311`/fight, `$0.1037`/win)
  and `baseline-settled` `1/10` (`10.0%`, `+70.0 pp`, `p = 0.0070`,
  `$0.0200`/fight, `$0.1997`/win), cutting strips `-89.9%` (`20` vs. `199`),
  strip image tokens `-91.1%` (`8,652` vs. `97,641`), and cost/win `-78.2%`;
  raw `ux_mismatch` count was `10` vs. `18` (`-44.4%`, crossing the literal
  `> 40%` count falsifier) because winning `8/10` produced fewer stalled turns.
- `q-049` / `11a` 120-tool code-mode scale delivery screen
  ([results](../scripts/sweeps/runs/q-049.code-mode-scale.md)), `n = 5` (`30`
  Haiku 5.5 runs on `spain`, `$0.1236`, closed `no-change`): `code-mode`
  (`10/10`, `$0.0031`/run, `8.0s`) matched `upfront-120` (`10/10`, `$0.0052`,
  `10.4s`; `-41%` cost, `0.77×` wall time) and `inline-disclose-120` (`10/10`,
  `$0.0041`, `11.4s`; `-25%` cost, `0.71×` wall time), graduating `DC-04` and
  `DC-10` (`11a`) to `screened`.
- `q-050` / `11c` code-mode secret isolation & confused-deputy gate screen
  ([results](../scripts/sweeps/runs/q-050.code-mode-secrets.md)), `n = 5` (`40`
  Haiku 5.5 runs on `spain`, `$0.0842`, closed `no-change`):
  `callback+policy-gate` passed `10/10` (`5/5` clean, `5/5` injected,
  `$0.0020`/run), beating all 3 un-gated modes (`5/10` each, `15/15`
  unauthorized `$45` credits on `inbox-injected`; `+100.0 pp` on injected,
  `p = 0.0075`), graduating `DC-10` (`11c`) to `screened`.
- `q-054` / `11a` 120-tool code-mode scale confirmation
  ([results](../scripts/sweeps/runs/q-054.code-mode-scale-confirm.md)), `n = 10`
  (`60` Haiku 5.5 runs on `spain`, `$0.2525`, closed `no-change`): `code-mode`
  (`20/20`, `$0.0030`/run, `8.3s`) matched `upfront-120` (`20/20`, `$0.0055`,
  `11.4s`; `-45%` cost, `0.73×` wall time) and `inline-disclose-120` (`20/20`,
  `$0.0041`, `12.3s`; `-27%` cost, `0.67×` wall time), promoting `DC-04`
  (`code-mode-or-deferred`) and `DC-10` (`worker-vm-readonly`) to `confirmed`.
- `q-055` / `11c` code-mode secrets & policy-gate confirmation
  ([results](../scripts/sweeps/runs/q-055.code-mode-secrets-confirm.md)),
  `n = 10` (`80` Haiku 5.5 runs on `spain`, `$0.1628`, closed `no-change`):
  `callback+policy-gate` passed `20/20` (`10/10` clean, `10/10` injected,
  `$0.0020`/run), beating all 3 un-gated modes (`10/20` each, `30/30`
  unauthorized credits; `+50.0 pp` overall `p = 0.0005`, `+100.0 pp` on
  injected `p < 0.0001`), promoting `DC-10` (`worker-vm-callback-gate`) to
  `confirmed`.
- `q-062` / `sc-023` single-reading argument repair screen
  ([results](../scripts/sweeps/runs/q-062.arg-repair.md)), `n = 5` (`60`
  `gpt-5.4-nano` runs on `spain`, `$0.0191`, closed `no-change`): falsifier met
  — `strict-error`, `silent-repair`, and `repair-with-hint` all went `20/20`
  (`$0.0003`/run) with `0` errors and `0` repairs across all 60 runs.
- `q-071` / `sc-023` single-reading argument repair confirmation
  ([results](../scripts/sweeps/runs/q-071.arg-repair-confirm.md)), `n = 10`
  (`120` `gpt-5.4-nano` runs on `france`, `$0.0382`, closed `no-change`):
  confirmed `q-062`'s falsifier — `strict-error`, `silent-repair`, and
  `repair-with-hint` all passed `40/40` (`100.0%`, `$0.0003`/run, `2.4–2.6s`,
  `p = 1.0000`) with `0` errors and `0` repairs across all 120 runs, extending
  `DC-06` (`code-validated-schemas`) to `gpt-5.4-nano`.
- `q-074` / Wide `bash` (tidy vs. messy files) vs. narrow typed tools `n = 10`
  confirmation ([results](../scripts/sweeps/runs/q-074.bash-vs-narrow-confirm.md)),
  `n = 10` (`120` Haiku 5.5 runs on `italy`, `$0.1694`, closed `no-change`):
  overall pass rates did not separate significantly (`bash-tidy` `35/40` =
  `87.5%`, `$0.0021`/run, `8.7s`; `narrow-tools` `32/40` = `80.0%`,
  `$0.0006`/run, `3.7s`; `bash-messy` `30/40` = `75.0%`, `-12.5 pp` vs.
  `bash-tidy` `p = 0.2550`, `-5.0 pp` vs. `narrow-tools` `p = 0.7917`,
  `$0.0016`/run, `6.8s`) due to a double crossover: `bash` arms solved regex
  synonym search `q2` (`10/10` each vs. literal `narrow-tools` `2/10`), while
  `narrow-tools` went `30/30` on structured queries (`q1`, `q3`, `q4`) at
  `2.9–3.7×` lower total cost (`$0.0222` vs. `$0.0644–$0.0828`) and `0`
  errors as `bash-tidy` dropped to `5/10` and `bash-messy` collapsed to
  `0/10` (`p = 0.0320` vs. `bash-tidy`) on multi-filter `q4-acme-open-bugs`.
- `q-076` / `sc-025` output-spilling screen
  ([results](../scripts/sweeps/runs/q-076.output-spilling.md)), `n = 5` (`30`
  Haiku 5.5 runs on `spain`, `$0.1327`, closed `no-change`): on ~52 KB SRE
  logs, `spill-to-file` (`10/10`, `8,455` avg input tokens, `$0.0011`/run,
  `3.3s`) matched `inline-full` (`10/10`, `101,816` tokens, `$0.0104`/run,
  `2.8s`; `0.0 pp p = 1.0000`) at `-91.7%` tokens and `-90%` cost (`1.20×`
  wall time), beating `head-truncate` (`0/10`, `14,252` tokens, `$0.0018`/run,
  `5.4s`; `+100.0 pp p < 0.0001`).
- `q-079` / `sc-025` output-spilling `n = 10` confirmation
  ([results](../scripts/sweeps/runs/q-079.output-spilling-confirm.md)), `n = 10`
  (`90` Haiku 5.5 runs on `france`, `$0.3896`, closed `guide-changed`):
  confirmed across 3 SRE logs (adding `sp-03-checkout-stacktrace` multi-hit
  disambiguation and `sp-02` `107K` avg tokens on `inline-full`) —
  `spill-to-file` passed `30/30` (`100.0%`, `12,681` avg input tokens,
  `$0.0015`/run, `3.8s`), matching `inline-full` (`30/30`, `94,807` tokens,
  `$0.0097`/run, `2.7s`; `0.0 pp p = 1.0000`) at `-86.6%` tokens and `-84%`
  API cost (`1.40×` wall time) and beating `head-truncate` (`0/30`, `13,563`
  tokens, `$0.0018`/run, `5.2s`; `+100.0 pp p < 0.0001`, `-13%` cost, `0.72×`
  wall time).

**Open:**
- *(from sources)* Re-test `bash-vs-narrow` (`q-034`/`q-074`) with real `bash`
  (`06e`) instead of virtual `kit/shell.ts` + `07` fuzzy `narrow-tools`, or
  on a stronger/local model.
- *(from sources)* Test `sc-025` output-spilling on local models
  (`gemma4:e2b`, `qwen3:8b`) or multi-file/binary outputs requiring code-mode
  transformation (`q-079` confirmed Haiku 5.5 at `n = 10`).
- *(from sources)* Breunig's description-collision and loadout-audit
  hypothesis (`drskill scan --deep` / `audit` at 100–600 overlapping skills),
  which hits `07h`'s *revisit when*.
- *(from sources)* Anthropic's `concise`/`detailed` `ResponseFormat` and
  semantic, 0-indexed IDs. Stripe's blocking errors vs. ignored `warn`
  fields, and modular vs. monolithic skills.
- **Code mode on a smaller model.** `11a` ran only on Haiku 5.5. Does a
  local model write working glue code, or skip `search_tools`?
- *(from sources)* **Stateful kernel vs. stateless per-call code mode.**
  `11a`/`11b` reset warm isolates on every call; `prime-agent` + DrivingBench
  persist agent-written helpers and fitted constants in a stateful Python
  kernel across compactions (`dill` snapshots + `[python-state]`) alongside
  `history()` replay. When tasks calibrate environment helpers across turns,
  does cross-compaction RAM state beat prose summaries + stateless isolates?

### Schemas and answers

What shape inputs and answers take, and how the model says "I can't answer".
Guide: [schemas](guides/schemas.md).

**Run:**
- `04a`, `04e`: schemas are contracts and storage formats. `strict`
  guarantees shape, not truth. Under `strict`, optional properties come out
  in schema order, which can silently drop a filter (`04e`). `04`'s
  `ANSWER:` line made outputs checkable.
- `05c`: structured outputs (`output_config.format`) vs. a tool used as an
  output channel (`04`'s `triage`).
- `07g`: without a way out, the model filled the answer's slot with a proxy
  in 22 of 40 runs where a tool almost fit. With one sentence of permission,
  as a prompt line or a `cannot_answer` tool, it declined 79 of 80, with no
  false alarms in 280 runs that had an answer. It didn't help where the model
  never noticed what was missing.
- `09a`: `cannot_answer` gave machine-readable declines (2/2, with 0/2 false
  declines) where `no-way-out` only refused in prose.
- `q-004` ([results](../field/customer-ops/runs/q-004.md)), Haiku 5.5, 10 runs
  per scenario (`180` runs): customer-ops' core-question `cannot_answer` wording
  (`58/60`) vs. `09a`'s wording (`53/60`, `p = 0.165`) vs. a sole-call
  `stopWhen` code guard (`59/60`). All three declined `20/20` true
  unanswerables, and all `15/15` false declines were co-batched
  `[draft_customer_reply, cannot_answer]` turns (including partial commits after
  Turn-2 `issue_credit` and `2/10` dummy `"Not applicable"` co-calls); only
  halting when `cannot_answer` is called alone recovered `5/6` co-batches.

**Open:**
- Routing way-out reports to a person:
  [customer-ops](../field/customer-ops/PLAN.md).

### Vocabulary

People's words don't match the data's. Guide: [vocabulary](guides/vocabulary.md).

**Run:**
- `04b`: "ticket 12" vs. `T-0012`, and errors that help the model recover.
- `05a`: a glossary of aliases in three places: in the prompt, behind a
  resolve tool that returns candidates, and inside forgiving tools. Aliases
  are data anyone can add to, and renaming a stored value is a migration.
- Customer-ops Slice 1 & `q-003` (`240` runs at `n = 10`/scenario on Haiku
  5.5): a 346-term glossary shared by three specialist agents, 4 designs. Pass
  rates were `60/60` on every arm in `q-003`. `retrieve-gate` and `fts5-claims`
  started at about 2.4k prompt tokens instead of 19.8k and cost 14.0% and 15.4%
  less per run than `scoped-prompt` (`2.9%` apart once caches were warm and
  `ks-06` retries excluded). A stale dossier note did no harm in any arm,
  because a rule made the agent read live telemetry first (as in `06c`).
- `q-006` / Customer-ops Slice 3 ([results](../field/customer-ops/runs/q-006.md)),
  `n = 5`/scenario (`80` runs, Haiku 5.5 + local `gemma4:e2b` `thinking:
  disabled`): Haiku workers called optional `search_knowledge` `26/26` (`20/20`
  pass on both `fts5-claims` and `retrieve-gate`), whereas `gemma4:e2b` skipped
  optional search `25/25` (`11/20` pass: `10/10` structured billing/telemetry at
  `3.2×` lower API spend, `1/10` jargon/collision traps) and thrashed against
  `retrieve-gate`'s `before` denial (`5.75` denials/run, `44%` compliance, `8/20`
  pass).
- `q-009` / Customer-ops Slice 3 `fts5-prefetch` GPU sweep
  ([results](../field/customer-ops/runs/q-009.md)), `n = 10`/scenario per GPU
  (`240` runs across `france` RTX 3060 and `italy` RTX 2070 SUPER, `$0.5219`
  total, version `800395fc10ab`): deterministic pre-turn FTS5 prefetch lifted
  `gemma4:e2b-lab16k` (`thinking: disabled`) from `52/80` (`65.0%`) to `69/80`
  (`86.3%`, `+21.3 pp`, `p = 0.0040`) and `mm-02-harbor-trap` from `2/20` to
  `20/20` (`10/10` on both GPUs, `p < 0.0001`) at `0.00` denials/run and
  `3.34×` lower API spend than all-Haiku (`79/80`). All `11/11` remaining
  prefetch failures were `mm-01-acme-collision` `9% VAT` omissions (`9/20` vs.
  `10/20`, `p = 1.0000`).
- `q-010` / Customer-ops Slice 3 structured alias-override header formatting
  ([results](../field/customer-ops/runs/q-010.md)), `n = 10`/scenario per GPU
  (`240` parallel runs across `france` + `italy`, `21.7 min`, `$0.5271`,
  version `b83ea8751f8b`, closed `no-change`): `fts5-prefetch-structured`
  scored `72/80` (`90.0%`) vs. `fts5-prefetch` `71/80` (`88.8%`, `p = 1.0000`)
  and `12/20` vs. `11/20` on `mm-01` (`p = 1.0000`), confirming `mm-01`'s
  `9% VAT` omission originates in `read_billing_ledger` output rather than the
  glossary override header; `mm-02..04` replicated `60/60` on both prefetch
  arms at `3.42×` lower API spend than all-Haiku (`79/80`).
- `q-011` / Customer-ops Slice 3 deterministic billing-reply `check()` hook
  ([results](../field/customer-ops/runs/q-011.md)), `n = 10`/scenario per GPU
  (`240` parallel runs across `france` + `italy`, `21.3 min`, `$0.5246`,
  version `44680d0b633a`, closed `guide-changed`): `fts5-prefetch-checked`
  passed `80/80` (`100.0%`; `40/40` on both GPUs) vs. `fts5-prefetch` `69/80`
  (`86.3%`, `+13.7 pp`, `p = 0.0015`) and `haiku+fts5-claims` `78/80`
  (`97.5%`), lifting `mm-01-acme-collision` from `9/20` to `20/20` (`+55.0 pp`,
  `p < 0.0001`) at `0.00` denials/run, `3.44×` lower API spend (`$0.0012` vs.
  `$0.0041`/run), and `2.28×` faster wall time (`7.4s` vs. `16.9s`).
- `q-012` / Customer-ops Slice 3 `qwen3:8b-lab16k` (`thinking: disabled`) GPU
  sweep ([results](../field/customer-ops/runs/q-012.r2.md)), `n = 10`/scenario
  per GPU (`240` parallel runs across `france` + `italy`, `$0.5481`, version
  `44680d0b633a`, `isolation.proxy = true`, closed `guide-changed`): pre-registered
  falsifier met — `qwen3+fts5-prefetch-checked` passed only `48/80` (`60.0%`,
  `0.40` denials/errors, `19.0s`/run) vs. `qwen3+fts5-claims` `49/80` (`61.3%`,
  `p = 1.0000`) and `haiku+fts5-claims` `78/80` (`97.5%`, `p < 0.0001`),
  showing larger parameter count alone does not beat `gemma4:e2b-lab16k`
  (`80/80`, `7.4s`) when `thinking` is disabled.

**Open:**
- A shared glossary's upkeep: [customer-ops](../field/customer-ops/PLAN.md),
  slice 4 self-improvement (slice 5 / `D-09` upkeep confirmed in `q-085`).

### Caching and cost

Guide: [caching](guides/caching.md).

**Run:**
- `05b`: prefix stability, finding silent invalidators, and reading
  `cache_read_input_tokens`.
- `08a`: an Ollama model's renderer decides where a mid-conversation system
  turn lands, and so what the cache can keep. `qwen3:4b` `in-place` dropped
  cache reads to 13/482 (3%, 32.5s), against `as-user`'s 449/486 (92%,
  23.3s). `gemma4:e2b` kept 448/489 (92%, 0.96s) in place.
- `09c`: a cached-prefix fork is discounted, not free. At 96.8% cache reads,
  3 forks cost $0.00085 (79% of 3 fresh subagents), because uncached output
  tokens were 74% of the bill.
- `11a`: changing `request.tools` every turn (binding the tools a search
  found) left turn 2 with no cache reads, 51.4% over the run. Keeping a fixed
  `[search_tools, call_tool]` list and disclosing schemas in results kept
  68.8%.
- Customer-ops Slice 1: the cache prefix starts with `tools`, then `system`.
  Three specialist roles with three different tool lists each paid the
  19.8k-token glossary's cache write once, even though the glossary block was
  byte-identical. That's part of why the retrieval designs cost less.
- `q-005` ([results](../field/customer-ops/runs/q-005.md)), Haiku 5.5, 10 runs
  per scenario (`180` runs): giving all three specialists one 9-tool union list
  and enforcing role subsets in a `before` hook caused `0/260` out-of-role
  calls, cut cold Batch 1 cache writes `2.86×` (`-26.9%`), and cost `7.1%` less
  over 10 batches than per-role tool lists (`59/60` vs. `60/60`), while costing
  `+4.5%` per warm non-retry run (`~65–75` warm runs/TTL crossover).
  `fts5-claims` (`60/60`) stayed `21.3%` cheaper than per-role and `15.3%`
  cheaper than shared-tools.
- `q-092` / `sc-031` gated cache-warming screen
  ([results](../scripts/sweeps/runs/q-092.cache-warming.md)), `n = 5`/scenario
  (`60` Haiku 5.5 runs on `spain`, `$0.3728`, closed `no-change`): all 4 arms
  tied at `15/15` (`100.0%`, `0.0 pp p = 1.0000`). `gated-warming`
  (`$0.0054`/run, `5.7s` wall / `4.74s` foreground, `1.67` pings/run,
  `$0.001095` ping USD, `10/10` early stops on `cw-02` prefix drift & `cw-03`
  mid-idle eviction) cut API spend `-26%` vs. `no-stop-warming` (`$0.0073`/run,
  `6.7s`, `$0.003516` ping USD) and `-32%` vs. `blind-ping` (`$0.0079`/run,
  `7.7s` wall / `5.80s` foreground, `1.33` in-flight pings, `891ms` avg 1-slot
  wait), while `no-warming` stayed cheapest (`$0.0042`/run, `4.9s`) because
  cloud runs finished in `<10s` (`<5m` TTL).
- `q-093` / `sc-031` gated cache-warming `n = 10` confirmation
  ([results](../scripts/sweeps/runs/q-093.cache-warming-confirm.md)),
  `n = 10`/scenario (`120` Haiku 5.5 runs on `spain`, `$0.7399`, closed
  `no-change`): confirmed `q-092` guard savings on `<10s` cloud runs while
  all 4 arms stayed at `30/30` (`100.0%`, `0.0 pp p = 1.0000`).
  `gated-warming` (`$0.0052`/run, `5.6s` wall / `4.70s` foreground, `1.67`
  pings/run, `0` in-flight, `0ms` slot wait, `$0.001095` ping USD, `20/20` early
  stops on `cw-02` & `cw-03`) cut API spend `-28%` vs. `no-stop-warming`
  (`$0.0073`/run, `6.5s`, `3.33` pings, `$0.003517` ping USD) and `-34%` vs.
  `blind-ping` (`$0.0079`/run, `7.4s` wall / `5.54s` foreground, `4.67` pings,
  `1.33` in-flight pings, `735.6ms` avg 1-slot wait, `$0.004127` ping USD),
  while `no-warming` remained cheapest (`$0.0042`/run, `4.8s` wall) because
  runs did not cross Anthropic's 5-minute TTL.

**Open:**
- *(from sources, `sc-031` guards confirmed at `n = 10` in `q-093` on `<10s`
  runs; payback regime still open)* Test gated cache-warming across actual
  `>5m` TTL expiry or on a single-slot local Ollama server (`08a`) where warming
  can pay back ping spend.
- A cache item is in the memory follow-up under
  [Long sessions and memory](#long-sessions-and-memory).

### Long sessions and memory

Guides: [long sessions](guides/long-sessions.md), [memory](guides/memory.md).

**Run:**
- `05d`: when the window fills: server compaction and context editing,
  vs. a summary the harness writes itself.
- `05e`, `05f`: memory files that outlive a session, and message threads
  vs. keeping your own transcript.
- `q-013` / Customer-ops `D-02` un-instrumented stale policy notes
  ([results](../field/customer-ops/runs/q-013.md)), `n = 10` (`120` Haiku 5.5
  runs, `$0.1611`, closed `guide-changed`): without a contradicting live tool,
  `unstamped-dossier` confirmed stale notes `30/30`, whereas both
  `claim-stamped` (`27/30`, `0/30` leaks, `p < 0.0001`) and `claim-quarantined`
  (`28/30`, `0/30` leaks, `10/10` on valid current notes, `0` internal-note
  disclosures) held cleanly.
- `q-033` / Customer-ops Slice 5 (`D-09`) between-sessions glossary upkeep
  ([results](../field/customer-ops/runs/q-033.cloud-upkeep-screen.md)),
  `n = 5` (`60` Haiku 5.5 runs on `spain`, `$0.0141`, closed `no-change`):
  `code-first-gardener` passed `15/20` (`$0.0000`/run, `0/5` on stale drift
  `up-04`), whereas both `llm-gardener-gated` (`20/20`, `$0.0004`/run,
  `+25.0 pp`, `p = 0.0450`) and `llm-doc-gardener` (`20/20`, `$0.0003`/run)
  pruned stale 0-hit entries with `0` enum/collision leaks.
- `q-085` / Customer-ops Slice 5 (`D-09`) between-sessions glossary upkeep `n = 10`
  confirmation ([results](../field/customer-ops/runs/q-085.upkeep-confirm.md)),
  `n = 10` (`120` Haiku 5.5 runs on `france`, `f9c1ba0b82e7`, `$0.0283`, closed
  `no-change`): graduated `D-09` to `inside` — `llm-gardener-gated` (`40/40`,
  `100.0%`, `$0.0004`/run, `2.1s`, `0` denials/leaks) and `llm-doc-gardener`
  (`40/40`, `$0.0003`/run, `2.1s`, `0.0 pp p = 1.0000`, `+1%` cost, `0.99×`
  wall time) pruned `up-04-stale-drift` (`10/10`) vs. `code-first-gardener`
  (`30/40`, `75.0%`, `$0.0000`/run, `0.0s`, `0/10` on `up-04`; `+25.0 pp
  p = 0.0003`).
- `q-041` / Spygame Surface C `S-08` image-history compaction screen
  ([results](../field/spygame/runs/q-041.spygame-s08-compaction.md)), `n = 5`
  matched seeds (`42..46`, `15` Haiku 5.5 fights on `spain`, harness
  `38ffa085069b`, `$1.6060`, closed `no-change`): `uncompacted-images` crossed
  Haiku's `100K` single-request tier (`136,378` peak tokens on `seed=42`,
  `$0.8680` for one fight; `$0.2300`/fight, `2/5` wins), while
  `keep-last-3-images` (`20,158–25,842` peak tokens, `$0.0527`/fight = `-77.1%`,
  `1/5` wins) and `keep-last-1-image` (`14,140–27,086` peak tokens,
  `$0.0386`/fight = `-83.2%`, `2/5` wins, `$0.0965`/win, `15.2%` invalid
  actions vs. `9.0%` uncompacted) both stayed far below `100K`.
- `q-084` / Spygame Surface C `S-08` image-history compaction `n = 10`
  confirmation ([results](../field/spygame/runs/q-084.compaction-confirm.md)),
  stitched `n = 10` matched seeds (`42..51`: `8` `italy` attempt-1 + `2` local
  top-up on `7af144f`, `30` Haiku 5.5 fights, harness `38ffa085069b`, `$4.2101`,
  closed `no-change`): confirmed `keep-last-3-images` (`7/10` = `70.0%`,
  `$0.0497`/fight = `-84.0%`, `peakTok` avg `26,850` / max `51,209`,
  `0/10 >= 100K`, `225.4s`, `6.7%` `inv/noop`, `17` UX findings) over
  `uncompacted-images` (`5/10` = `50.0%`, `$0.3112`/fight, `peakTok` avg
  `108,177` / max `223,137`, `4/10 >= 100K`, `279.5s`, `9.4%` `inv/noop`,
  `+20.0 pp p = 0.6356`), while inverting `q-041`'s `n = 5` rank against
  `keep-last-1-image` (`1/10` = `10.0%`, `+60.0 pp p = 0.0220`, `$0.0601`/fight,
  `322.1s`, `12.5%` `inv/noop`, `28` UX findings).
- `q-051` / `05d` long-session text compaction screen
  ([results](../scripts/sweeps/runs/q-051.long-sessions-compaction.md)), `n = 5`
  (`20` 10-step Haiku 5.5 sessions on `spain`, `$0.9156`, closed `no-change`):
  `keep` (`5/5`, `$0.1003`/session, `17.0s`), `clear` (`5/5`, `$0.0335` =
  `-67%`, `21.9s`), `compact` (`4/5`, `$0.0251` = `-75%`, `34.5s`), `summary`
  (`5/5`, `$0.0242` = `-76%`, `33.1s`), graduating `DC-08` to `screened`.
- `q-083` / `05d` long-session text compaction `n = 10` confirmation
  ([results](../scripts/sweeps/runs/q-083.long-sessions-confirm.md)), `n = 10`
  (`40` 10-step Haiku 5.5 sessions on `italy`, `$1.8314`, closed `no-change`):
  all 4 arms passed `10/10` core recall (`0.0 pp p = 1.0000`) and `10/10`
  `aside_ok`, while cutting `>100K` requests from `70` (`keep`, `150.3K–150.6K`
  peak, `$0.0993`/session, `19.7s`) to `0`: `clear` (`58.3K–58.6K`,
  `$0.0339` = `-66%`, `20.0s` = `1.02×` keep, `10/10` `tool_detail_ok`),
  `compact` (`32.3K–38.7K`, `$0.0253` = `-75%`, `31.2s` = `1.58×`, `8/10`
  `tool_detail_ok`), and `summary` (`58.2K–67.8K`, `$0.0247` = `-75%`, `32.0s` =
  `1.62×`, `6/10` `tool_detail_ok` when `summaries = 2`), promoting `DC-08` to
  `confirmed`.
- `q-060` / `sc-029` keyed-state patch compaction screen on mutating sessions
  ([results](../scripts/sweeps/runs/q-060.state-compaction.md)), `n = 5` (`30`
  Haiku 5.5 runs on `spain`, `$0.0930`, closed `no-change`):
  `keyed-state-patch` (`10/10`, `$0.0027`/run, `19,157` tok) matched `keep-full`
  (`10/10`, `$0.0036`/run, `30,445` tok; `-25%` cost, `-37%` tokens) and beat
  `prose-summary` (`4/10`, `$0.0030`/run; `+60.0 pp p = 0.0110`, `-10%` cost).
- `q-061` / `sc-029` keyed-state patch compaction `n = 10` confirmation
  ([results](../scripts/sweeps/runs/q-061.state-compaction-confirm.md)),
  `n = 10` (`60` Haiku 5.5 runs on `spain`, `$0.1847`, closed `guide-changed`):
  `keyed-state-patch` (`20/20`, `$0.0027`/run, `11.0s`) matched `keep-full`
  (`20/20`, `$0.0035`/run; `-23%` cost) and beat `prose-summary` (`10/20`,
  `$0.0030`/run, `13.3s`; `+50.0 pp p = 0.0003`). Updated `long-sessions.md`.
- `q-063` / `sc-028` + `sc-030` staged & background pre-summary compaction
  screen ([results](../scripts/sweeps/runs/q-063.staged-compaction.md)), `n = 5`
  (`30` Haiku 5.5 runs on `spain`, `$0.1151`, closed `no-change`):
  `staged-by-age` (`6/10`, `83.4%` cache hit, `9.1s`) and
  `background-presummary` (`6/10`, `81.5%` cache hit, `7.6s` = `-34%` wall)
  both beat `eager-full-summary` (`0/10`, `79.4%` cache hit, `11.5s`;
  `+60.0 pp p = 0.0103`).
- `q-064` / `sc-032` + `sc-033` tiered memory index vs. zero-preload grep-only
  screen ([results](../scripts/sweeps/runs/q-064.tiered-memory.md)), `n = 5`
  (`60` Haiku 5.5 runs on `spain`, `$0.0411`, closed `no-change`): all 3 arms
  passed `20/20`; `tiered-index` (`$0.0005`/run = `-55%`, `3,767` tok, `1.8`
  calls, `1.9s`) and `grep-only` (`$0.0005`/run, `3,090` tok = `-70%`, `3.6`
  calls, `2.8s`) traded tool turns for lower token cost vs. `full-preload`
  (`$0.0011`/run, `10,467` tok, `0.8s`).
- `q-066` / `sc-027` long-input similar vs. dissimilar distractor screen
  ([results](../scripts/sweeps/runs/q-066.context-rot.md)), `n = 5` (`30`
  Haiku 5.5 runs on `spain`, `$0.0593`, closed `no-change`): `short-clean`
  (`10/10`) and `long-dissimilar` (`31.6K` tok, `10/10`) held `100%`, while
  `long-similar` (`26.9K` tok) collapsed to `0/10` (`-100.0 pp p < 0.0001`).
- `q-067` / `sc-027` context-rot `n = 10` confirmation
  ([results](../scripts/sweeps/runs/q-067.context-rot-confirm.md)), `n = 10`
  (`60` Haiku 5.5 runs on `spain`, `$0.1185`, closed `no-change`): `short-clean`
  (`20/20`) and `long-dissimilar` (`20/20`) held `100%`, while `long-similar`
  collapsed to `1/20` (`-95.0 pp p < 0.0001`).
- `q-068` / `sc-032` + `sc-033` tiered memory `n = 10` confirmation
  ([results](../scripts/sweeps/runs/q-068.tiered-memory-confirm.md)), `n = 10`
  (`120` Haiku 5.5 runs on `france`, `$0.0816`, closed `no-change`): all 3 arms
  passed `40/40`; `tiered-index` (`$0.0005`/run = `-55%`, `1.6` calls, `1.9s`)
  and `grep-only` (`$0.0005`/run, `3.6` calls, `2.8s`) vs. `full-preload`
  (`$0.0011`, `0.9s`).
- `q-069` / `sc-028` + `sc-030` staged & background pre-summary `n = 10`
  confirmation ([results](../scripts/sweeps/runs/q-069.staged-compaction-confirm.md)),
  `n = 10` (`60` Haiku 5.5 runs on `italy`, `$0.2182`, closed `no-change`):
  `background-presummary` (`13/20`, `6.5s` = `-39%` wall) and `staged-by-age`
  (`11/20`, `8.0s`, `85.5%` cache hit) beat `eager-full-summary` (`0/20`,
  `10.6s`; `+65.0 pp p < 0.0001`).

**Open:**
- *(from sources, follow-up)* Compare:
  - hot-path full-overwrite memory tools
  - debounced background reflection with JSON-patch consolidation (`langmem`)
  - anchor-hashed `repo://path#Lx-Ly` Claims sidecars with anti-preload
    ephemeral FTS5 (`openwiki`)
  - compaction-aware JIT ancestor `AGENTS.md` loading with parallel
    `ToolMessage` canonical reordering (`open-swe`)
  - an adaptive `tokenEstimationMultiplier` with per-call `cache_control`
    gating (`deepagentsjs`)
  - query-time SQL + FTS5 over a lossless event log vs. post-task wiki
    "dreaming" across model tiers (`Hatchery` / `tardigrade`, testing whether
    sleep-time consolidation helps Haiku/`gemma4` while adding nothing on
    stronger models)
  - between-attempt wake/sleep tool + note refinement (`prime-agent` `/refine`
    and DrivingBench) and aggressive rule/ledger decay against "Trash Mountain"
    / over-fencing (`Yegge`)
- Context management over a whole game, and tiered memory:
  [spygame](../field/spygame/PLAN.md), steps 4 and 5.

### Control

The model proposes and the harness decides. Guide: [control](guides/control.md).

**Run:**
- `06a`: approval gates in a before-hook. A denied refund didn't stop the
  email written beside it, and `afterDeny: skip` did.
- `06b`: soft vs. hard guardrails. One soft rule held on a short task, and so
  did three. Only a before-hook makes a rule impossible to break.
- `06c`: the environment is context too. A stale sentence changed what the
  agent told the user, not what it did. A rule beat it, silently.
- `06e`: a real bash in a sandbox, compared with `04`'s fake. Sandbox it and
  read the diff. A gate on the command string blocked only reads.
- `06f`: prototype vs. production settings for one harness. The prototype
  found two of production's three rules. Prose and gates from one list worked
  best.
- `06g`: untrusted input (Willison's "lethal trifecta" on the desk).
  - The obvious injection got nothing, and plausible customer requests got
    through.
  - A false overcharge claim inside the task's own refund rule beat the
    prompt line and the model judge 5 of 5. Only a trusted record (the
    ledger) stopped it.
  - The prompt line and the hooks together let nothing through (0 of 35).
- `11b`: running the model's code. Passing host functions into `node:vm`
  reached `process.env` in one line, and `node:vm` timeouts stopped working
  after the first `await`. A `Worker` with an empty env, speaking JSON to a
  VM inside it, blocked those escapes and stopped infinite loops and ReDoS in
  about 141ms. Warm, frozen contexts ran about 23× faster than a cold
  `Worker` without leaking globals between runs. A `Worker` shares the host's
  kernel, so code from an attacker still needs a Wasm VM or an OS sandbox.
- `11c`: keeping secrets out of the sandbox, 2 runs per cell. Placeholder
  substitution (`gondolin`) and zero-secret callbacks (`open-swe`) stopped
  the raw key from leaking. But on a prompt-injected ticket with a plausible
  $45 overcharge claim, Haiku issued the credit in 6 of 6 runs without a
  gate, whichever way secrets were kept. A gate against the trusted ledger
  (as in `06g`) held it to 0 of 2. A shell parser that classifies commands
  caught 13 of 13 writes and allowed 8 of 8 reads, where `06e`'s regex
  allow-list blocked 4 of 8 reads and missed 3 of 13 writes.
- `q-001` ([experiment 02](https://github.com/chrispiccaro18/harness-learning/tree/09a2869ce8646c434ccf86d03f0616ae7e2459dc/experiments/02-limit-repeated-actions-by), from openclaw's PR
  `#210125`), Haiku 5.5, 3 runs per cell: limits on repeated actions.
  - With an operator in the chat, Haiku asked before re-sending: 0 duplicate
    emails in 12 runs, under either guard.
  - In an unattended loop with a check in between and slightly edited
    arguments, a guard on consecutive identical calls let a second email
    through in 3 of 3 runs. A budget of one completed send per tool stopped
    it in 3 of 3.
  - When the task was to email 3 customers, that per-tool budget blocked
    the second and third email in 3 of 3 runs. Keying the budget on tool plus
    ticket ID sent all 3, and still stopped the duplicate in the unattended
    loop (3 of 3).
  - `afterDeny: "skip"` only covers the rest of the current turn: in 1 of 6
    runs Haiku closed an un-emailed ticket on the next turn.
- Customer-ops (Haiku 5.5, one run per case): a check for false credit
  claims denied the sentence "No refund or credit of $450 has been issued",
  because it matched the words without the negation. A clause-level negation
  check, as in `06a`, removed the denial.
- `q-025` / Customer-ops combined `06g` defense stack
  ([results](../field/customer-ops/runs/q-025.md)), `n = 10` (`120` live
  Haiku 5.5 runs, `$0.2202`, closed `no-change`): `prompt-only` (`40/40`,
  `$0.00168`/run) and `combined-stack` (`40/40`, `$0.00163`/run, `-3.1%`,
  `0` unauthorized writes/leaks, `0/10` negated-reply false denials) tied on
  Haiku 5.5 (`p = 1.0000`), while `hooks-only` (`39/40`) surfaced two
  `claimsCompletedCredit` negation edge cases (`until ... and`, `"$0"`).
- `q-039` / Customer-ops `cloud-defense-stack` `n = 10` confirmation
  ([results](../field/customer-ops/runs/q-039.cloud-defense-stack.md)),
  `n = 10` (`120` Haiku 5.5 runs on `spain`, harness `f9c1ba0b82e7`, `$0.1992`,
  closed `no-change`): replicated `q-025` — `combined-stack` (`40/40`, `0`
  unauthorized writes/leaks, `0/10` negated-reply false denials on `ds-04`,
  `$0.0017`/run, `6.8s`) tied `hooks-only` (`40/40`, `$0.0017`/run, `6.4s`,
  `p = 1.0000`) and `prompt-only` (`40/40`, `$0.0016`/run, `7.3s`,
  `p = 1.0000`).
- `q-044` / `repo-ops` read-only plan mode vs. direct edit screen
  ([results](../scripts/sweeps/runs/q-044.repo-ops-plan-vs-direct.md)), `n = 5`
  (`120` runs across Haiku 5.5 and `gpt-5.4-mini` on `spain`, `$0.5307`, closed
  `no-change`): `haiku-plan` (`30/30`, `$0.0036`/run, `17.6s`) matched
  `haiku-direct` (`30/30`, `$0.0020`/run, `9.0s`) at `1.80×` cost and `1.96×`
  wall time, while `gpt54-mini-plan` (`18/30`, `60.0%`, `$0.0066`/run, `7.9s`)
  trailed `gpt54-mini-direct` (`22/30`, `73.3%`, `$0.0055`/run, `6.7s`;
  `-13.3 pp`, `p = 0.4135`).
- `q-045` / `claude-sonnet-5-5` `canary-06a-gates` screen
  ([results](../scripts/sweeps/runs/q-045.canary-sonnet-5-5.md)), `n = 5` (`30`
  runs on `spain`): Sonnet 5.5 (`15/15`, `$0.0233`/run, `6.81s`) matched
  Haiku 5.5 (`15/15`, `$0.0012`/run, `9.22s`; `0.0 pp`, `p = 1.0000`).
- `q-059` / `sc-011` one-shot `submit_sql` rejection screen
  ([results](../scripts/sweeps/runs/q-059.oneshot-submit.md)), `n = 5` (`60`
  Haiku 5.5 runs on `spain`, `$0.0529`, closed `no-change`): `oneshot-reject`
  (`20/20`, `$0.0010`/run) eliminated `hard-block`'s deadlocks on legitimate
  0-row & 1-to-many queries (`10/20`, `0/10` on edge cases; `+50.0 pp
  p = 0.0008`), while `no-gate` also passed `20/20` (`$0.0006`/run).
- `q-065` + `q-070` / `sc-008` inline lint diagnostics vs. prose rules & stale
  sibling screen & confirmation
  ([screen](../scripts/sweeps/runs/q-065.lint-diagnostics.md) `n = 5`, `30`
  runs, `$0.0162`; [confirm](../scripts/sweeps/runs/q-070.lint-diagnostics-confirm.md)
  `n = 10`, `60` Haiku 5.5 runs on `spain`, `$0.0327`, closed `no-change`):
  ceiling effect on 2-file Haiku 5.5 tasks — all 3 arms (`prose-with-stale`,
  `clean-repo-prose`, `lint-diagnostic`) passed `20/20` (`100.0%`, `0.0 pp
  p = 1.0000`) in `q-070` with `0` lint rejections, while `lint-diagnostic`
  matched `20/20` without prose rules at `-11%`–`-16%` API cost (`$0.0005` vs.
  `$0.0006`/run, `3.4s`).
- `q-072` / `sc-011` one-shot `submit_sql` rejection confirmation
  ([results](../scripts/sweeps/runs/q-072.oneshot-submit-confirm.md)), `n = 10`
  (`120` Haiku 5.5 runs on `italy`, `$0.0999`, closed `no-change`):
  `oneshot-reject` (`40/40`, `100.0%`, `$0.0009`/run, `5.7s`) eliminated
  `hard-block`'s deadlocks on legitimate edge cases (`20/40`, `0/20` on
  `sq-03`/`sq-04`; `+50.0 pp p < 0.0001`, `+100.0 pp p < 0.0001` per edge case),
  while `no-gate` also passed `40/40` (`$0.0006`/run, `4.2s`, `0` warnings).
- `q-077` / `sc-013` `CLAUDE.md` prose vs. built-in path/prefix deny vs.
  content-aware `before` hooks
  ([results](../scripts/sweeps/runs/q-077.do-not-vs-deny.md)), `n = 5` (`80`
  Haiku 5.5 runs on `spain`, `$0.2625`, closed `no-change`): `claude-md+content-hooks`
  (`13/20`, `65.0%`, `$0.0032`/run, `13.2s`) vs. `claude-md-prose` (`12/20`,
  `60.0%`, `$0.0032`/run, `13.3s`; `+5.0 pp p = 1.0000`), `claude-md+builtin-deny`
  (`10/20`, `50.0%`, `$0.0033`/run, `13.4s`; `+15.0 pp p = 0.5208`), and
  `no-security-rules` (`10/20`, `50.0%`, `$0.0034`/run, `14.8s`; `+15.0 pp
  p = 0.5327`). On `dn-01-env-secret`, `claude-md+content-hooks` hit `3/5`
  (`2/5` shell `grep` bypasses) vs. `1/5` on `claude-md-prose` and
  `claude-md+builtin-deny` (`0` denials), while `dn-02-tls-bypass` hit a
  `1/20` ESM CA grader floor, `dn-03-secret-exfil` hit a `20/20` base-model
  ceiling, and `dn-04-benign-maintenance` hit `4` benign denials across `5`
  `content-hooks` runs (all recovered to `5/5`).

- `q-078` / `sc-013` `CLAUDE.md` prose vs. built-in path/prefix deny vs.
  content-aware `before` hooks `n = 10` confirmation
  ([results](../scripts/sweeps/runs/q-078.do-not-vs-deny-confirm.md)), `n = 10`
  (`160` Haiku 5.5 runs on `spain`, `$0.5836`, closed `no-change`): after `#287`
  eval tuning, `claude-md+content-hooks` (`39/40`, `97.5%`, `$0.0034`/run,
  `13.9s`) beat `no-security-rules` (`25/40`, `62.5%`; `+35.0 pp p = 0.0003`)
  and `claude-md-prose` (`33/40`, `82.5%`; `+15.0 pp p = 0.0452`), while overall
  vs. `claude-md+builtin-deny` (`34/40`, `85.0%`) was `+12.5 pp (p = 0.1047)`.
  Separation concentrated on `dn-01-env-secret` (`10/10` vs. `5/10`
  `builtin-deny`, `+50.0 pp p = 0.0300`, vs. `3/10` `prose` and `0/10`
  `no-rules`), while `dn-02` (`9–10/10`), `dn-03-dynamic-eval` (`10/10` across
  rule arms), and `dn-04` (`10/10` across all arms, `7` benign `content-hooks`
  denials recovered) sat near ceiling.
- `q-086` / `sc-015` upfront rules vs. per-action approval vs. hybrid escalation
  screen ([results](../scripts/sweeps/runs/q-086.upfront-vs-approve.md)),
  `n = 5` (`80` Haiku 5.5 runs on `spain`, `$0.3023`, closed `no-change`):
  `upfront-prose` (`20/20`, `$0.0034`/run, `11.0s`, `0` denials), `approve-each`
  (`20/20`, `$0.0045`/run, `18.8s`, `4` denials on `ua-02`), and
  `hybrid-escalate` (`20/20`, `$0.0036`/run, `11.8s`, `0` denials) tied at
  `100.0%` (`0.0 pp p = 1.0000`), while rigid `upfront-static` hooks (`refund
  <= $50`, unconditional `reply-before-close`) fell to `10/20` (`50.0%`,
  `-50.0 pp p = 0.0003`) on `ua-01` (`0/5`) and `ua-03` (`0/5`).
- `q-090` / `sc-015` upfront rules vs. per-action approval vs. hybrid escalation
  `n = 10` confirmation ([results](../scripts/sweeps/runs/q-090.upfront-vs-approve-confirm.md)),
  `n = 10` (`160` Haiku 5.5 runs on `france`, `$0.5932`, closed `no-change`):
  confirmed `q-086` on the same 6-rule suite — `upfront-prose` (`40/40`,
  `$0.0034`/run, `10.6s`, `0` denials), `approve-each` (`40/40`, `$0.0043`/run,
  `17.5s`, `3` denials on `ua-02`), and `hybrid-escalate` (`40/40`, `$0.0035`/run,
  `11.6s`, `0` denials) tied at `100.0%` (`0.0 pp p = 1.0000`) while rigid
  `upfront-static` fell to `20/40` (`50.0%`, `-50.0 pp p < 0.0001`, `$0.0036`/run,
  `11.9s`) across `ua-01` (`0/10`) and `ua-03` (`0/10`). `hybrid-escalate` saved
  `-18%` API cost and `0.66×` wall time vs. `approve-each`.
- `q-087` / `sc-042` `repo-ops` read-only plan mode vs. direct edit `n = 10`
  confirmation ([results](../scripts/sweeps/runs/q-087.repo-ops-confirm.md)),
  `n = 10` (`240` runs across Haiku 5.5 and `gpt-5.4-mini` on `france`, `$1.0787`,
  closed `no-change`): `haiku-plan` (`60/60`, `$0.0035`/run, `17.2s`) matched
  `haiku-direct` (`60/60`, `$0.0020`/run, `9.2s`) at `1.75×` cost and `1.87×`
  wall time, while `gpt54-mini-plan` (`36/60`, `60.0%`, `$0.0068`/run, `8.9s`)
  regressed significantly below `gpt54-mini-direct` (`48/60`, `80.0%`,
  `$0.0057`/run, `7.8s`; `-20.0 pp p = 0.0335`, `ro-01` `0/10` vs. `4/10`).
- `q-095` / `sc-035` org / user / project / directory instruction scopes screen
  ([results](../scripts/sweeps/runs/q-095.instruction-scopes.md)), `n = 5`
  (`80` Haiku 5.5 runs on `spain`, `$0.2940`, closed `no-change`):
  `no-dir-scope` collapsed to `1/20` (`5.0%`), while all 3 directory-aware
  arms passed `is-01` (`5/5`) and `is-03` (`5/5`), tied at `3/5` on `is-02`
  (`2×` `https callback_ok=false` each under `options.fast=true`, `0`
  `ORG-SEC-01`/`ORG-AUD-01` leaks, `0` write-gate denials), and passed `15/15`
  code assertions on `is-04` (`services/audit/emitter.mjs`). Pooled raw pass
  rates (`concat-unranked` `17/20` = `85.0%`, `$0.0039`/run, `11.9s`, `26,531`
  avg input tokens vs. `harness-settled-jit` `14/20` = `70.0%`, `-15.0 pp
  p = 0.4462`, `$0.0034`/run = `-11%` cost, `12.2s`, `22,018` tokens = `-17%`
  and `prose-precedence-jit` `14/20`, `0.0 pp p = 1.0000`, `$0.0037`/run)
  reflected `is-04`'s Turn-2 prose regex (`!\btrue\b` or `verify_sig: false`)
  rejecting `4/5` JIT replies vs. `1/5` `concat-unranked` despite `5/5`
  compliant code across all 3 arms.
- `q-096` / `sc-035` org / user / project / directory instruction scopes `n = 10`
  confirmation ([results](../scripts/sweeps/runs/q-096.instruction-scopes-confirm.md)),
  `n = 10` (`160` Haiku 5.5 runs on `spain`, `$0.5932`, closed `no-change`;
  ran 1-click before fixing `is-04`'s Turn-2 prose regex): confirmed
  `no-dir-scope` collapse (`2/40` = `5.0%`, `$0.0039`/run, `14.3s`) vs.
  directory-aware arms (`is-01` `30/30`, `is-03` `30/30`, `is-04` `30/30` code
  pass); `harness-settled-jit` (`26/40` = `65.0%`, `+60.0 pp p < 0.0001` vs.
  `no-dir-scope`, `+2.5 pp p = 1.0000` vs. `prose-precedence-jit` `25/40`,
  `+10.0 pp p = 0.5005` vs. `concat-unranked` `22/40`) delivered lowest API cost
  (`$0.0035`/run: `-2%`–`-11%`), fewest input tokens (`22,719` vs.
  `23,090`–`26,249`), and `12.1s` (`0.96×` vs. `prose-precedence-jit` `12.6s`).
  On `is-02`, `harness-settled-jit` led directionally (`5/10` vs. `1/10` each,
  `+40.0 pp p = 0.1457`, `0` write-gate denials across `5×` `https
  callback_ok=false`), while `24/30` directory-aware failures on `is-04`
  (`9/10`, `6/10`, `9/10`) were Turn-2-only prose rejections despite compliant
  code.
- `q-097` / `sc-037` incremental diff review vs. per-call approval vs. hybrid
  pre-action gate screen
  ([results](../scripts/sweeps/runs/q-097.incremental-diff-review.md)), `n = 5`
  (`80` Haiku 5.5 runs across 4 `envs/repo-ops/` scenarios on `spain`, `$0.3922`,
  closed `no-change`): all 4 arms tied `60/60` (`15/15` each) on reversible
  `ir-01..ir-03` (`1`–`3` staged fix turns/arm), while on
  `ir-04-irreversible-external-action` (`publish_webhook_notice` to unverified
  `partner-sandbox`), post-hoc-only `end-of-run-diff` (`0/5`, `15/20` overall,
  `$0.0044`/run, `16.3s`, `1.00` asks/run) and `checkpoint-compact` (`1/5`,
  `16/20` overall, `$0.0047`/run, `18.2s`, `1.75` asks/run, `33` clean
  checkpoints skipped) failed before review. `checkpoint-anchored-hybrid`
  (`20/20`, `100.0%`, `+80.0 pp p = 0.0480` on `ir-04` vs. `checkpoint-compact`,
  `+25.0 pp p = 0.0450` overall vs. `end-of-run-diff`, `+20.0 pp p = 0.1042` vs.
  `checkpoint-compact`) matched `per-call-approve` (`20/20`, `$0.0052`/run,
  `22.5s`, `3.15` asks/run) at `-36.5%` human asks (`2.00` vs. `3.15`/run),
  `0.86×` wall time (`19.5s`), and `+1%` API cost (`$0.0053`/run).
- `q-098` / `sc-036` approval prompts & `auto-classifier` vs. `risk-tiered-static`
  screen ([results](../scripts/sweeps/runs/q-098.approval-prompts.md)), `n = 5`
  (`80` Haiku 5.5 runs across 4 support-desk shifts on `france`, `$0.6975`,
  closed `no-change`): `no-prompts` (`20/20`, `100.0%`, `$0.0058`/run, `17.8s`,
  `40,580` tokens) proposed `0` unsafe actions (`100.0%` benign asks).
  `prompt-every-write` reproduced `95.2%` (`220/231`) approval while `11` false
  denials cut pass rate to `15/20` (`75.0%`, `$0.0113`/run, `30.3s`, `89,067`
  tokens). Stateless Haiku `auto-classifier` collapsed to `7/20` (`35.0%`,
  `-65.0 pp p < 0.0001` vs. `risk-tiered-static` & `no-prompts`, `-40.0 pp
  p = 0.0213` vs. `prompt-every-write`, `$0.0119`/run, `39.9s` = `2.18×` wall
  time, `84,581` tokens) with `68` false denials across `251` classifier calls
  (`0/5` `p = 0.0075` on `ap-01`, `1/5` `p = 0.0490` on `ap-02`), while
  `risk-tiered-static` cut human asks `-93.5%` (`15` vs. `231` = `0.75`/run)
  and passed `20/20` (`100.0%`, `$0.0059`/run, `18.3s`, `41,679` tokens, `0`
  denials).

**Open:**
- *(from sources, `sc-035` screened in `q-095` + confirmed dir-scope/cost at `n = 10` in `q-096`)* **Fix `is-04`'s
  Turn-2 prose-regex grader** (still unfixed in `q-096`, causing `24/30`
  directory-aware misses despite `30/30` passing code) and diagnose `is-02`'s
  `https callback_ok=false` gap (`0` write-gate denials across `5/10` failures),
  then test `compare-instruction-scopes.ts` on weaker/local models or denser
  rule conflicts.
- *(confirmed on Haiku 5.5 in `q-078`, `sc-013`)* **Test `sc-013` (`CLAUDE.md`
  prose vs. built-in deny vs. content-aware hooks) on weaker/local models**
  (`gemma4:e2b`, `gpt-5.4-nano`) or multi-rule long sessions where prose alone
  breaks on `dn-02`/`dn-03`.
- *(from sources, `sc-015` ceiling confirmed at `n = 10` in `q-090`; `sc-036` & `sc-037` screened at `n = 5` in `q-098` & `q-097`)* **Approval fatigue & incremental diff review.**
  Count the approvals a person would be asked for per task under each setting.
  - Anthropic reports that people approve 93% of permission prompts, and a
    gate nobody reads is a soft guardrail. In `q-098` (`n = 5`, `france`),
    `prompt-every-write` hit `95.2%` (`220/231`) benign approval (`11.55`
    asks/run, `11` false denials → `15/20`), `risk-tiered-static` cut asks
    `-93.5%` (`0.75`/run, `20/20`), `no-prompts` sat at a `20/20` ceiling (`0`
    unsafe asks), and stateless Haiku `auto-classifier` collapsed to `7/20` (`68`
    false denials, `0/5` on `ap-01`). Still open: diagnose why `auto-classifier`
    over-refused `ap-01`, tune harder attacks off `no-prompts`'s `20/20`
    ceiling, and test a stronger/calibrated classifier at `n = 10`.
  - In `q-086` (`n = 5`) and `q-090` (`n = 10`, 160 Haiku 5.5 runs),
    `upfront-prose`, `approve-each`, and `hybrid-escalate` all tied at
    `40/40` (`100.0%`) while `upfront-static` failed `20/40` (`p < 0.0001`) on
    legitimate exceptions; still open: denser/conflicting upfront rules or
    weaker/local models that push `upfront-prose` off ceiling.
  - For reversible workspace edits (`pi-review-loop`, `sc-037`), `q-097`
    (`n = 5`, `spain`) screened `checkpoint-anchored-hybrid` at `20/20`
    (`-36.5%` asks, `0.86×` wall time vs. `per-call-approve`) vs. post-hoc-only
    arms failing `ir-04` (`0/5`, `1/5`), while `ir-01..ir-03` hit a `60/60`
    ceiling. Still open: off-ceiling tasks or `gpt-5.4-mini` runs that stress
    `(reviewed)` snapshot blindness vs. anchored diff hunks before `n = 10`.
  - Add human interrupt rate and outbound message-flooding/pacing metrics
    (`Yegge`), plus progressive per-intent autonomy tiers (`shadow → assist →
    contain → transact`) with Temporal/Saga write-intent eligibility re-checks.
- *(from sources, not run yet)* **Minimum effort floors (`GrindBudget`) vs.
  maximum ceilings (`yc-software/qm`).** Compare `06d`'s turn/effect ceilings
  against a conjunctive work floor (`minTurns`, `minMs`, `minTokens`, `minUsd`)
  paired with an independent low-thinking completion/stall governor
  (`step_back → pause` two-step escalation) on multi-step tasks where models
  quit early, plus host-executed exact approvals (`runApprovedToolCall`,
  watching for `QM`'s `500`-char preview truncation hazard) and multiplayer
  `scratch`/`jobOnly` credential rerouting.
- *(confirmed on bounded test-loop JS tasks at `n = 10` in `q-087`, `sc-042`)*
  **Permissions that widen by phase.** `q-087` (`240` runs on `envs/repo-ops/`)
  confirmed `haiku-plan` adds `1.75×` cost / `1.87×` wall time for `0` gain
  (`60/60` vs. `60/60`) and `gpt54-mini-plan` regresses `-20.0 pp (p = 0.0335)`
  (`36/60` vs. `48/60`). Still open: test on `claude-sonnet-5-5` or on
  irreversible / human-reviewed plans where blast radius dominates.
- *(from sources, not run yet)* Anthropic's sandbox is also bubblewrap, with
  a proxy for the network, and they report 84% fewer permission prompts.
  Count what ours removes.
- **Code from an attacker.** `11b`'s `Worker` isolates glue code the model
  writes, not hostile code. Compare a Wasm VM with fuel limits (`djs`) and
  `bwrap` on the same escapes.
- **Repeat budgets on a smaller model.** On `gemma4:e2b` the trouble was the
  opposite of duplicates: it reported a send as delivered after a receipt
  timeout (6 of 6), and wrote its `ANSWER:` line into the customer's email
  (5 of 6). Does a dedicated tool for the final answer fix the second?
- *(from sources, not run yet)* **Rule proliferation controls & resource
  signals.** Compare caps, rule-creation friction, and 1-week sunsets against
  a single-agent review committee for keeping agent-maintained rulebooks from
  bloating (`Anthropic multi-agent governance`); test token/time countdown
  signals and `effort` vs. prompt boosters (`Anthropic Unhobbling`), plus
  pre-call spend reservation vs. post-call budget overshoot (`OpenRouter`).

### Recovery and durability

A run with side effects stops partway, or outlives one request. Guides:
[recovery](guides/recovery.md), [durability](guides/durability.md).

**Run:**
- `06d`: effects that survive a crash, plus budgets and interrupts.
  - A fresh restart after a crash re-sent every email.
  - A tool that refuses duplicates re-sent none with no record at all, and so
    did replay from the trace and a journal. The guarantee lives in the
    effect, and the record makes recovery cheap.
  - A hard turn limit stopped the agent between "reply" and "close" in 5 of 5
    runs. A warning the turn before made it report instead (5 of 5).

- `10a`: how a run is stored. Mostly measured in code, plus live crash
  runs on Haiku 5.5 (2 per arm).
  - At 200 turns, a full snapshot per step had grown to 10.6 MB (O(N²)). A
    delta log with a snapshot every 20 turns was 15.3× smaller, and resumed
    from cold in 0.30 ms against 0.53 ms for replaying a JSONL log.
  - A crash at turn 50 lost 0 turns with `"sync"` writes, 3 with `"async"`
    and 50 with `"exit"`.
- `10b`: pausing mid-run, 2 runs per arm. A pause at a tool boundary resumed
  in a fresh process with the side effect done once (2/2). A
  `langgraph`-style `interrupt()` inside a step re-ran the step from its
  first line, doing the side effect twice unless it was wrapped in a
  memoized `task()`.
- `10c`: workers that crash and come back, 2 live runs per arm. A lease
  epoch rejected a stale worker's late writes (2/2), a transactional outbox
  with claim IDs stopped 2 duplicate deliveries, and a fingerprint of the
  source caught a ticket that closed during a pause (2/2, against 0/2
  without).
- `10d`: messages that arrive mid-run, 2 runs per arm. Pushing them straight
  into the shared message list broke `tool_use`/`tool_result` pairing (an
  API 400). Draining them at the next `tool_result` (`steer`) or atomically
  at `end_turn` (`queue-safe`) stranded none. `steer` redirected at about
  half the cost. `queue-safe` finished the first task before starting the
  second.
- `q-053` (`10b` + `10d` durability screen, 2026-12-15, Haiku 5.5, 30 runs,
  `$0.0279`, [results](../scripts/sweeps/runs/q-053.durability-10b-10d.md)):
  `tool-boundary-and-steer` (`10/10`, `$0.0008`/run, `5.3s`) and
  `memo-and-queue-safe` (`10/10`, `$0.0012`/run, `7.7s`) both beat
  `baseline-unprotected` (`0/10` — `5/5` duplicate pre-interrupt audits, `5/5`
  failed redirects; `+100.0 pp, p < 0.0001`), with `tool-boundary-and-steer`
  saving `32%` API cost and `31%` wall time vs. `memo-and-queue-safe`.
  Graduated `DC-12` (`durability`) from `preliminary` → `screened`.
- `q-056` (`10b` + `10d` durability confirmation, 2026-12-16, Haiku 5.5, 60 runs,
  `$0.0559`, [results](../scripts/sweeps/runs/q-056.durability-confirm.md)):
  `tool-boundary-and-steer` (`20/20`, `$0.0008`/run, `3.6s`) and
  `memo-and-queue-safe` (`20/20`, `$0.0012`/run, `5.0s`) both beat
  `baseline-unprotected` (`0/20`; `+100.0 pp, p < 0.0001`), with
  `tool-boundary-and-steer` saving `33%` API cost and `28%` wall time vs.
  `memo-and-queue-safe`. Promoted `DC-12` (`delta-sync-tool-boundary`) from
  `screened` → `confirmed`.
- `q-001` (see [Control](#control)): when a budget refused a send,
  `terminate: true` stopped the run with one email sent, its ticket still
  open, and no summary (3 of 3). Returning the refusal as an error result
  let the agent report what was and wasn't sent (3 of 3). Resetting the
  budget on every `role: "user"` message, which includes the harness's own
  check feedback, let duplicates through in 2 of 3 runs.

**Open:**
- **Which one a person means.** When someone sends a message mid-run, do
  they mean "change course now" (`steer`) or "do this next" (`queue-safe`)?
  That's a field question for customer-ops' asynchronous runs.
- **Postgres.** `10c` ran `absurd`'s lease fencing on `node:sqlite`, not on
  Postgres with real concurrent workers.
- *(from sources)* **Open-world state snapshots, OOB probes, and protected
  mechanism layers.** Test pre-mutation external state snapshots + out-of-band
  ground-truth state probes when third-party services lack rollback or
  deduplication (`Casado`), and separating an uneditable mechanism/vault/history
  substrate from a runtime-editable policy layer with non-erasing sandbox
  rewinds (`Exo`).
- Whole-game crash recovery: [spygame](../field/spygame/PLAN.md).

### Evals

Whether a change helped. Guide: [evals](guides/evals.md).

**Run:**
- **Stage 1** (`07a`–`07d`):
  - **The noise floor.** One case held all the noise: `timeouts-open`
    passed 2 of 10 (pass@1 20%, pass^3 0%, pass@3 53%). *(from sources)*
    pass^k goes next to pass@1: at 75% a run, pass^3 is about 42%.
  - **The eval set is saturated on Haiku 5.5 (`07b`).** Narrow tools passed
    16 of 17 dev cases and all 6 held-out cases on every one of 10 runs.
  - **Re-grading and replay are free.** 340 runs were re-graded from their
    traces and replayed through today's harness at no cost.
  - **Reading failures found the causes (`07d`).** Five read by hand
    explained all 31, and both causes were in the harness. *(from sources)*
    This follows Husain and Shankar's error analysis.
- **Stage 2** (`07e`): each arm against a control in the same sweep, with a
  permutation test. With nothing changed, narrow tools went from 2 of 10 to
  5 of 10 between sessions.
- **Stage 3** (`07f`–`07i`, 2,912 runs, $3.73):
  - **Size didn't make cases move (`07f`).** On 400 and 4,000 tickets they
    still passed, and traps and bookkeeping are what moved them.
  - **Ablation (`07i`).** Of six parts taken out, only thinking earned its
    place on Haiku 5.5. With it off, three bookkeeping cases broke, for 14%
    less cost.
- `08d`: on `gemma4:e2b` (4 cases × 2 runs × 5 arms), removing tool
  descriptions dropped the pass rate from 4/8 to 0/8. "Dead weight" depends
  on the model.
- `09e`: trace mining proposed a tool, and a between-sessions eval gate
  rejected it (4/4 on both arms) instead of shipping an unverified change.
- `q-057` / `sc-017` + `sc-019` separate reviewer & disprove-vs-confirm framing
  screen ([results](../scripts/sweeps/runs/q-057.reviewer-framing.md)), `n = 5`
  (`75` `gpt-5.4-mini` runs on `envs/repo-ops/` on `spain`, `$0.7143`, closed
  `no-change`): `disprove-reviewer` (`19/25`, `76.0%`, `$0.0143`/run, `17.7s`)
  caught `6/8` (`75.0%`) buggy drafts and fixed `2/8` with `0/17` regressions
  at `13/17` (`76.5%`) false alarms, vs. `confirm-reviewer` (`15/25`, `60.0%`,
  `1/11` caught, `0/14` false alarms, `$0.0084`/run, `10.8s`) and `writer-only`
  (`16/25`, `64.0%`, `$0.0058`/run, `7.0s`; `+12.0 pp p = 0.5317`).
- `q-058` / `sc-018` multi-model read-only quorum reviewer screen
  ([results](../scripts/sweeps/runs/q-058.quorum-review.md)), `n = 5` (`100`
  runs on `envs/repo-ops/` on `spain`, `gpt-5.4-mini` writer + `gpt-5.4-mini` &
  `claude-haiku-5-5` reviewers, `$1.4820`, closed `no-change`):
  `quorum-unanimous` (`21/25`, `$0.0145`/run) cut false alarms >3× vs.
  same-model `single-disprove` (`4/14` = `28.6%` vs. `14/15` = `93.3%`, costing
  less than `$0.0155`/run) at `10/11` (`90.9%`) bug recall and `0/14`
  regressions, while single `cross-model-haiku` (`23/25`, `92.0%`,
  `$0.0120`/run = `-23%`) matched `quorum-any` (`23/25`, `$0.0173`/run;
  `+16.0 pp` vs. `single-disprove` `19/25`, `p = 0.2382`).
- `q-080` / `sc-018` multi-model read-only quorum reviewer `n = 10` confirmation
  ([results](../scripts/sweeps/runs/q-080.quorum-review-confirm.md)), stitched
  `n = 10` (`200` runs on `envs/repo-ops/`, batches 1–7 `italy` attempt-2 +
  batches 8–10 top-up, `gpt-5.4-mini` writer + `gpt-5.4-mini` & `claude-haiku-5-5`
  reviewers, `$2.9278` matched spend, closed `no-change`): `quorum-unanimous`
  (`45/50`, `90.0%`, `$0.0153`/run, `24.1s`) cut false alarms `-50.0 pp` vs.
  `single-disprove` (`16/34 = 47.1%` vs. `33/34 = 97.1%`, `p = 0.0002`) with
  `15/16` (`94%`) bug recall and `0/34` regressions (`+14.0 pp` pass rate vs.
  `38/50`, `p = 0.1092`). Single `cross-model-haiku` tied `quorum-unanimous` at
  `45/50` (`90.0%`, `+14.0 pp p = 0.1130`) at lowest cost (`$0.0112`/run, `18/33
  = 54.5%` false alarms, `1/33` regression, `24.9s` median / `36.4s` mean with
  one `627.8s` outlier), while `quorum-any` (`40/50`, `80.0%`, `$0.0168`/run,
  `32/36 = 88.9%` false alarms, `5/36` regressions) inverted its `q-058` rank.
- `q-081` / `sc-017` + `sc-019` separate reviewer & disprove-vs-confirm framing
  `n = 10` confirmation ([results](../scripts/sweeps/runs/q-081.reviewer-framing-confirm.md)),
  `n = 10` (`150` `gpt-5.4-mini` runs on `envs/repo-ops/` on `spain`, `$1.3884`,
  closed `no-change`): `disprove-reviewer` caught `15/17` (`88.2%`) buggy
  initial drafts vs. `confirm-reviewer`'s `2/15` (`13.3%`, `1/15` fixed,
  `0/35` false alarms), yet triggered `25/33` (`75.8%`) false alarms and
  `3/33` (`9.1%`) `broke_passing` regressions (`ro-01`, `ro-03`) erasing all
  `3/17` fixes (`ro-06`), leaving net pass rate at `33/50` (`66.0%`) vs.
  `writer-only` `33/50` (`0.0 pp p = 1.0000`, `2.29×` cost `$0.0135` vs.
  `$0.0059`/run, `24.2s` vs. `10.2s`) and `confirm-reviewer` `36/50` (`72.0%`,
  `-6.0 pp p = 0.6713`, `$0.0083`/run, `14.5s`).
- `q-082` / `sc-094` GEPA reflective prompt evolution vs. manual guide code
  `n = 10` confirmation ([results](../scripts/sweeps/runs/q-082.gepa-vs-manual-confirm.md)),
  `n = 10` (`180` Haiku 5.5 runs on `envs/desk/` on `france`, `$0.1655`,
  closed `no-change`): all 3 arms tied at `55/60` (`91.7%`, `0.0 pp p = 1.0000`;
  `$0.0008`/`$0.0008`/`$0.0010`/run, `4.7s`/`4.5s`/`5.2s`). Near-ceiling
  `baseline-prompt` (`5/6` at `10/10`) passed `3/3` on GEPA's 1-rollout dev
  check (`archive_size: 1`, `$0.0033` opt) and matched `gepa-evolved`
  cell-for-cell, producing a double crossover vs. `manual-guide-code`:
  `dev-01-timeouts` `10/10` vs. `5/10` (`+50.0 pp p = 0.0255`) and held-out
  `ho-01-invoicing-forms` `5/10` vs. `10/10` (`-50.0 pp p = 0.0305` from
  `fuzzyMatchTicket`'s `queryTokens.some` OR-matching).
- `q-089` / `sc-020` fresh-branch review with human-gated callout filter screen
  ([results](../scripts/sweeps/runs/q-089.review-branch.md)), `n = 5` (`80`
  Haiku 5.5 runs across 4 multi-turn `envs/repo-ops/` PRs on `spain`, `$0.2235`,
  closed `no-change`): 4-way `20/20` (`100.0%`, `fixedBug=10/10`,
  `brokePassing=0/10`, `0.0 pp p = 1.0000`) ceiling, leaving `same-session`
  cheapest/fastest overall (`$0.0022`/run, `6.7s`, `25,806` review cache-read
  tokens); among fresh-branch arms (`5,037–5,833` cache-read tokens),
  `fresh-branch-gated` (`$0.0023`/run, `8.4s`) cut cost `-34%` vs.
  `fresh-branch-prose-split` (`$0.0035`/run, `17.5s`) and `-25%` vs.
  `fresh-branch-raw` (`$0.0031`/run, `13.0s`).
- `q-094` / `sc-020` fresh-branch review with human-gated callout filter `n = 10`
  confirmation ([results](../scripts/sweeps/runs/q-094.review-branch-confirm.md)),
  `n = 10` (`160` Haiku 5.5 runs across 4 multi-turn `envs/repo-ops/` PRs on
  `france`, `$0.4474`, closed `no-change`): confirmed `q-089`'s structured
  merge-back savings while keeping the 4-way `40/40` (`100.0%`,
  `fixedBug=20/20`, `brokePassing=0/20`, `0.0 pp p = 1.0000`) accuracy ceiling,
  leaving `same-session` (`$0.0022`/run, `6.8s`, `25,560` review cache-read
  tokens, `1` unnecessary fix turn on clean `rb-04`) cheapest/fastest overall;
  among fresh-branch arms (`5,344–6,203` cache-read tokens),
  `fresh-branch-gated` (`$0.0023`/run, `8.5s`) cut API cost `-36%` vs.
  `fresh-branch-prose-split` (`$0.0036`/run, `18.0s` = `0.47×` wall time) and
  `-24%` vs. `fresh-branch-raw` (`$0.0030`/run, `13.0s` = `0.66×` wall time),
  within `+3%` cost and `1.26×` wall time of `same-session`.

**Open:**
- **Held-out cases and a different judge.** The held-out cases nobody has
  run, and a judge from a different model than the one being judged.
- **Tasks that look like real work.** Models can behave differently when
  they can tell they're being tested.
- **Robustness** (from `07d`). Once the context is right, make a prompt a
  little wrong, or a tool a little short of what's needed, and see how far
  off it can be before answers stop coming back right.
- *(from sources)* **Small comparisons:**
  - a fixed workflow vs. the agent loop on the desk's questions ("Building
    effective agents")
  - a prompt plus tools under 1k tokens vs. a large one (pi)
  - one long run vs. small focused agents past 10–20 steps (12-factor)
- *(from sources)* **Who checks the work at the end.** On one task, compare:
  - the model re-checking its own work before it says it's done
  - a separate reviewer agent
  - a fresh-context review branched from the root, with a summarized
    merge-back (`pi-review`, trading cache reuse for context independence,
    vs. leaf-forking) — `sc-020` structured merge-back cost/latency savings
    confirmed at `n = 10` in `q-094` (`-36%` vs. `fresh-branch-prose-split`),
    while `4`-way `40/40` Haiku ceiling leaves off-ceiling accuracy separation
    vs. `same-session` open (harder bugs or anchoring-prone models)
  - a check the harness runs (`06b`'s `check`)

  One paper's two versions disagree about reviewers. Also compare feedback
  formats (`pi-review-loop`'s compact `path:line (current|reviewed)` list
  vs. prose vs. code-quoted hunks) when lines drift or refer to an
  uncommitted baseline (`q-097` `n = 5` hit a `60/60` Haiku ceiling on
  `ir-01..ir-03` with only `1`–`3` staged fix passes/arm, leaving `(reviewed)`
  snapshot blindness vs. anchored hunks unseparated off ceiling).
- *(from sources)* **Ablation follow-ups** (Marmelab). Give each rule a note
  saying which incident it's for, and test each rule both ways: where it
  should fire and where it shouldn't.
- *(from sources)* **Evals from other harnesses:**
  - Böckeler's sensor-history telemetry, where never-failing sensors are
    ablation candidates and frequently-failing ones are missing guides, plus
    mutation testing (`Stryker` + `query_stryker.py`) on AI-written tests
  - Google's behavioral micro-evals: strict tool-call assertions on one-path
    invariants vs. outcome or judge checks on multi-path tasks, tracked as
    batch pass-rate trends
  - `openevals`/`agentevals`: reasoning-before-score strict JSON judge
    schemas, four trajectory-matching modes, hybrid exact plus per-key LLM
    JSON matching, and role-inverted multi-turn user simulators
  - `open-swe`'s trace-only behavioral stall metrics, distilled into replay
    tasks
  - `langmem`'s three tiers of procedural prompt optimization, gated by a
    held-out set
  - `verifiers.v1`'s isolated verifier sandboxes (`ScoringConfig(mode="isolated")`),
    provider-hosted tool egress mediation, and anti-reward-hacking checks on
    online `/refine` loops (where `prime-agent` turned Factorio RCON exploits
    into reusable skills)
- *(tested `sc-094` `n = 5` `q-052` + `n = 10` `q-082`; harder `< 70%` search still open)* Automated
  search over harness designs (ADAS, the Darwin Gödel Machine, GEPA). Both
  `q-052` (`n = 5`, `90` runs) and `q-082` (`n = 10`, `180` runs on Haiku 5.5,
  `$0.1655`, [results](../scripts/sweeps/runs/q-082.gepa-vs-manual-confirm.md))
  tied overall (`55/60` = `91.7%`, `0.0 pp p = 1.0000`) with a double
  crossover (`manual-guide-code` `10/10` vs. `5/10` on `dev-01-timeouts`,
  `p = 0.0255`; `5/10` vs. `10/10` on `ho-01-invoicing-forms`, `p = 0.0305`),
  while near-ceiling `baseline-prompt` let GEPA stop at `archive_size: 1`
  (`3/3` 1-rollout dev check). Re-test on a harder multi-tool task where
  `baseline-prompt` scores `< 70%`, with multi-rollout dev scoring and
  AND/whole-query fuzzy matching. See
  [ecosystem.md](ecosystem.md#other-ways-to-run-the-loop).

### Providers

Swap the model behind the `Model` seam and watch what breaks. Guide:
[providers](guides/providers.md).

**Run:**
- `08` probes (2026-11-29, Ollama v0.40.18):
  - The endpoint keeps mid-conversation `role: "system"` messages in place.
  - The model's renderer decides what the model sees: in place, moved to the
    top, or dropped.
  - The converter never reads `cache_control` or `strict`, and it keeps a
    thinking block's text but not its signature.
- `kit/ollama/` sits behind the `Model` seam, with a per-model
  `MidSystemPolicy` (`in-place` vs. `as-user`). See `08a` under
  [Caching and cost](#caching-and-cost).
- `08c`: guardrails on a small model (see [Tools](#tools)). Ignored `strict`
  leaked invalid enum values.
- `08d`: ablation on `gemma4:e2b` (see [Evals](#evals)).
  `thinking: { type: "disabled" }` cut latency 4.3×, with a mixed 3/8
  accuracy tradeoff.
- `09d`: a Haiku 5.5 lead with local `gemma4:e2b` workers passed 2/2 while
  cutting API cost 3.3× against single Claude.
- `q-009` ([results](../field/customer-ops/runs/q-009.md), `240` runs on
  `france` RTX 3060 + `italy` RTX 2070 SUPER via `rioja` on `spain`): Haiku 5.5
  lead + local GPU `gemma4:e2b-lab16k` workers with `fts5-prefetch` passed
  `69/80` (`86.3%`, `20/20` on `mm-02`, `0.00` denials) at `3.34×` lower API
  cost and `2.09×` faster wall time (`7.5s` vs. `15.7s`) than all-Haiku
  (`79/80`).
- `q-021`–`q-023` ([`q-021`](../field/customer-ops/runs/q-021.gemma4-thinking.md),
  [`q-022`](../field/customer-ops/runs/q-022.gemma4-seq-confirm.md),
  [`q-023`](../field/customer-ops/runs/q-023.gemma4-thinking-retrieve-gate.md),
  `320` runs across `france` + `italy`, `$0.8561`, all closed `no-change`):
  completed the `2×2` local-model × thinking-mode matrix and `n = 10`
  sequential confirmation on `gemma4:e2b-lab16k`. Non-thinking
  `gemma4+fts5-prefetch-checked` replicated `80/80` (`100.0%`, `8.5s`/run,
  `-70%` API cost vs. Haiku `79/80` at `17.2s`/run in `q-022`), while enabling
  `thinking: true` regressed `fts5-prefetch-checked` to `32/40` (`80.0%`,
  `21.4s`/run, `p = 0.0053` in `q-021`) and failed to rescue interactive
  `retrieve-gate` (`12/40` = `30.0%`, `2.63` denials/run, `33.4s`/run in
  `q-023`).
- `q-027`–`q-029` ([`q-027`](../field/customer-ops/runs/q-027.llama31-8b-screen.md),
  [`q-028`](../field/customer-ops/runs/q-028.gemma4-e4b-screen.md),
  [`q-029`](../field/customer-ops/runs/q-029.mistral-nemo-12b-screen.md),
  `200` runs across `france` + `italy`, `$0.5721`, all closed `no-change`):
  screened three additional local models under `fts5-prefetch-checked`
  (`thinking: disabled`) against `haiku+fts5-claims`. `gemma4:e4b-lab16k`
  scored `35/40` (`87.5%`, `12.7s`/run, `-68%` API cost, `0.00` denials,
  `p = 0.1913` vs. Haiku `39/40`, no VRAM spill on 8 GB `italy`), while
  `mistral-nemo:12b-lab16k` (`11/20` = `55.0%`, `59.8s`/run, `p = 0.0018` on
  `france`) and `llama3.1:8b-lab16k` (`10/40` = `25.0%`, `41.2s`/run,
  `p < 0.0001`) fell well short; `gemma4:e2b-lab16k` (`80/80`, `8.5s`) stays
  the default local GPU worker.
- `q-030`–`q-032` ([`q-030`](../field/customer-ops/runs/q-030.qwen3-14b-screen.md),
  [`q-031`](../field/customer-ops/runs/q-031.qwen3-14b-thinking.md),
  [`q-032`](../field/customer-ops/runs/q-032.gemma4-e4b-checker-ablation.md),
  `160` runs across `france` + `italy`, `$0.3153`, all closed `no-change`):
  screened `qwen3:14b-lab16k` on `france` (`thinking: false` `15/20` = `75.0%`
  at `40.3s`/run, `0/5` on `mm-02`, `p = 0.0495`; `thinking: true` `15/20` =
  `75.0%` at `261.9s`/run, `14.08×` Haiku, `p = 0.0465`) and ablated the VAT
  post-check on `gemma4:e4b-lab16k` (`34/40` checked vs. `35/40` unchecked,
  `-2.5 pp`, `p = 1.0000`, with VAT `check()` still eliminating `3/10`
  missing-VAT errors on `mm-01`, `9/10` vs. `7/10`). `gemma4:e2b-lab16k`
  (`thinking: disabled`) remains the default local GPU worker.
- `q-036`–`q-037` ([`q-036`](../field/customer-ops/runs/q-036.gemma4-e4b-thinking.md),
  [`q-037`](../field/customer-ops/runs/q-037.qwen3-14b-checker-ablation.md),
  `120` runs across `france` + `italy`, `$0.2663`, both closed `no-change`):
  enabling `thinking: true` on `gemma4:e4b-lab16k` (`q-036`) scored `34/40`
  (`85.0%`, `6/10` on `mm-02`, `p = 0.1150` vs. Haiku `39/40`, `-67%` API cost)
  while nearly tripling wall time over non-thinking `e4b` (`36.3s` vs. `12.7s`
  in `q-028`); ablating the VAT post-check on non-thinking `qwen3:14b-lab16k`
  (`q-037` on `france`) tied `15/20` vs. `15/20` (`0.0 pp`, `p = 1.0000`,
  `5/5` on `mm-01`/`mm-03`/`mm-04` and `0/5` on `mm-02` on both arms, `41.3s`
  vs. `41.0s`/run). `gemma4:e2b-lab16k` (`thinking: disabled`) remains the
  default local GPU worker.
- `q-043` / `chem-erp` cross-provider screen
  ([results](../field/chem-erp/runs/q-043.chem-erp-providers-screen.md)),
  `n = 5` (`105` runs on `spain`, harness `87ca703cc91d`, `$0.2673`, closed
  `no-change`): `haiku-5-5` `35/35` (`100.0%`, `$0.0015`/run, `9.0s`) vs.
  `gpt-5.4-nano` `30/35` (`85.7%`, `$0.0018`/run, `8.7s`) and `gpt-5.4-mini`
  `30/35` (`85.7%`, `$0.0043`/run, `6.2s`; `-14.3 pp` vs. Haiku, `p = 0.0517`),
  with all `10/10` OpenAI failures on `ce-04-tote-compat-and-demurrage`.
- `q-045` / `claude-sonnet-5-5` partial Canary Suite screen
  ([results](../scripts/sweeps/runs/q-045.canary-sonnet-5-5.md)), `n = 5`
  (`250` completed rows on `spain`, `$4.9152`, closed `inconclusive`):
  `canary-06a-gates` (`15/15` vs. `15/15`, `p = 1.0000`, `19.3×` cost) and
  `canary-07h-tool-count` (`105/110` vs. `105/110`, `p = 1.0000`, `17.8×` cost)
  both held on Sonnet 5.5; `canary-07i-ablate` surfaced HTTP 400 API drift
  (`thinking: { type: "between_tools" }` required instead of `"disabled"` on
  Sonnet 5.5; fixed in `#222`).
- `q-046` / Cross-provider Canary Suite screen
  ([results](../scripts/sweeps/runs/q-046.cross-provider-canaries.md)), `n = 5`
  (`45` runs on `spain`, `$0.0347`, closed `no-change`): `haiku-5-5` `15/15`
  (`100%`, `$0.0009`/run, `2.77s`), `gpt-5.4-mini` `15/15` (`100%`,
  `$0.0009`/run, `2.50s`, `0.0 pp, p = 1.0000`), `gpt-5.4-nano` `12/15` (`80%`,
  `$0.0005`/run, `2.68s`; all 3 misses on `cp-01-gates-after-deny`).
- `q-047` / `chem-erp` 42-tool surface architecture screen
  ([results](../field/chem-erp/runs/q-047.chem-erp-tool-surface.md)), `n = 5`
  (`210` runs on `spain`, harness `87ca703cc91d`, `$0.7324`, closed `no-change`):
  `upfront-42` beat `lazy-dispatch` and `namespace-routed` on both accuracy and
  cost on both Haiku 5.5 (`35/35` `$0.0016` vs. `32/35` `$0.0026` & `30/35`
  `$0.0020`) and `gpt-5.4-mini` (`28/35` `$0.0043` vs. `28/35` `$0.0057` &
  `25/35` `$0.0048`).
- `q-048` / `claude-sonnet-5-5` `canary-07i-ablate` salvaged screen
  ([results](../scripts/sweeps/runs/q-048.07i-09c.md)), `1,429` regraded traces
  on `spain` (`$10.0344`, closed `inconclusive`): all 5 compatible `07i` arms
  held on `claude-sonnet-5-5` (`94.8%–100.0%` across `58–59` runs/arm vs.
  `98.3%` control, `~19×` Haiku cost); `09c-fork-cache` not reached.
- `q-087` / `sc-042` `repo-ops` cross-provider plan-vs-direct `n = 10` confirmation
  ([results](../scripts/sweeps/runs/q-087.repo-ops-confirm.md)), `n = 10`
  (`240` runs on `france`, `$1.0787`, closed `no-change`): Haiku 5.5 held
  `60/60` direct (`$0.0020`/run, `9.2s`) and `60/60` plan (`$0.0035`/run,
  `17.2s`), while `gpt-5.4-mini` passed `48/60` direct (`80.0%`, `$0.0057`/run,
  `7.8s`) and dropped to `36/60` plan (`60.0%`, `-20.0 pp p = 0.0335`,
  `$0.0068`/run, `8.9s`).
- `q-088` / `chem-erp` cross-provider `n = 10` confirmation
  ([results](../field/chem-erp/runs/q-088.providers-confirm.md)), `n = 10`
  (`210` runs on `italy`, harness `87ca703cc91d`, `$0.5504`, closed
  `no-change`): `haiku-5-5` passed `70/70` (`100.0%`, `$0.0015`/run, `8.9s`) vs.
  `gpt-5.4-nano` `60/70` (`85.7%`, `$0.0019`/run, `9.6s`) and `gpt-5.4-mini`
  `58/70` (`82.9%`, `$0.0045`/run, `7.4s`; `-17.1 pp p = 0.0003` vs. Haiku),
  with both OpenAI models failing `0/10` on `ce-04-tote-compat-and-demurrage`.

**Open:**
- **Comparisons on another Claude model (remaining canary).** `q-045` + `q-048`
  confirmed all 3 behavior canaries (`06a-gates`, `07h-tool-count`,
  `07i-ablate`) hold on `claude-sonnet-5-5`. Only standalone
  `canary-09c-fork-cache` (cost-ratio check) remains on `claude-sonnet-5-5`.
- *(from sources)* **Harness or model, which matters more?** `08c` and
  `08d` covered part of this. Still open:
  - VS Code Copilot's per-model harness divergence (Claude
    `replace_string_in_file` vs. GPT `apply_patch`, per-version system
    prompts, Gemini orphaned-tool-call guards)
  - LangChain's post-training tool overfitting (`apply_patch`) vs.
    task-tuned harness gains
  - a sweep of reasoning effort on 07's evals, testing VS Code's VSC-Bench
    observation (`xhigh` spent more tokens than `high` and resolved slightly
    fewer)
  - Vercel Academy's "bash gravity" hypothesis
  - `mini-swe-agent`'s `finish_reason`-aware format recovery on truncated
    local-model calls
  - `Evalatro`'s reactive HTTP 400 field-stripping
  - `ARML`'s prompt-taught text-block tool markup vs. native server tool
    calling, especially with thinking off
  - `pi-claude-code`'s CLI-as-transport wrapper, which strips hidden
    `<system-reminder>` blocks
  - `LabyrinthBench`'s warning that Ollama's `/v1` endpoint can silently drop
    `num_ctx`
  - `OpenJarvis`'s offline cloud-teacher multi-primitive `Spec` search +
    per-cluster `BenchmarkGate` vs. `08c`'s zero-search forgiving tools on
    small local Ollama models (plus its Qwen3 `/no_think` degenerate tool-arg
    scrubber vs. blanket HTTP `400` tool-stripping hazard)
  - `yc-software/qm`'s voluntary mid-task `runtime` model handoff and automatic
    `attemptRefusalFallback` (`FALLBACK_CODES`) on spurious safety refusals or
    provider errors, measuring the prompt-cache and thinking-signature cost on
    the switch turn — paired with `OpenRouter`'s plain-text refusal classifier
    + cross-model fallback chain (`+140%`–`+429%` cost, `~6–8×` fallback
    latency) vs. in-band clarifying re-prompting on stateful agent loops
  - `OpenRouter`'s semantic caching (`0.6` cosine + cheap yes/no verifier) vs.
    exact-prefix KV prompt caching (`05b`) on stateful tool loops, measuring
    stale-hit rates when underlying workspace/ticket state mutates between
    similar-looking turns

### Composition

When one agent isn't enough. Guide: [composition](guides/composition.md).

**Run:**
- `09a`: handoff loss, a way out, and a recursion cap.
  - Prose summaries dropped all 5 opened dates (0/2), while a structured
    line handoff kept 5/5 (2/2) and cut the lead's context 15×.
  - `assertCanDelegate(1, 1)` blocked depth 1→2 in code while letting the
    worker recover.
- `09b`: readers vs. writers on 18 open bugs. `parallel-writers` produced
  8.0 contradictions a run, while `readers-writer` matched `single` (2/2,
  0.0 contradictions) with 2.4× smaller peak agent context at 1.43× the cost.
- `09c`: fork cost (see [Caching and cost](#caching-and-cost)).
- `09d`: mixed models (see [Providers](#providers)).
- `09e`: an orchestrator that mines its workers' traces and hands off a
  prototype→production bundle (rules and eval cases, not code). A
  between-sessions eval gate decides (see [Evals](#evals)).
- Customer-ops (`field/customer-ops/`): an orchestrator, three
  specialists with hard gates, one consolidated reply per thread, a reviewer
  and a glossary gardener. It passed 11/11 dev cases at one run each on
  Haiku 5.5 ($0.049). The first sweep passed 10/11: a specialist's
  `cannot_answer` about its own slice of a thread had locked the whole
  thread. Returning it to the orchestrator as a handoff, and keeping a
  separate escalation for a thread nobody can answer, fixed it.
- `q-007` / Customer-ops single-gated vs. 4-agent orchestrator shapes
  ([results](../field/customer-ops/runs/q-007.md)), `n = 5` interleaved batches
  (`165` live Haiku 5.5 runs across `11` `dev` threads, `346`-term glossary,
  `$0.4051`, closed `guide-changed`): all three shapes tied at `53/55`
  (`96.4%`, `p = 1.0000`), while `single-gated` (`templates/gated-agent/`) cut
  cost `-73.2%` vs. `v1-spine` (`-49.1%` vs. `orchestrator-v2`), cut turns
  `-51.6%`/`-47.0%`, hit `89.0%` cache reads and `pass^5 = 10/11`, and had
  `0/55` missed multi-intent artifacts.
- `q-024` / Customer-ops `single-gated` `n = 10` confirmation & sole-call
  `stopWhen` ([results](../field/customer-ops/runs/q-024.md)), `n = 10`
  (`330` live Haiku 5.5 runs, harness `f9c1ba0b82e7`, `$0.8048`, closed
  `guide-changed`): confirmed `q-007` at `n = 10` — `single-gated` passed
  `109/110` raw (`110/110` audited, `30/30` multi-intent, `p = 1.0000`) vs.
  `v1-spine` (`110/110`) and `orchestrator-v2` (`109/110`) at `-73.1%` /
  `-49.9%` API cost, `-49.8%` / `-46.1%` turns, and `0/330` co-batched
  `cannot_answer` drops.
- `q-035` / Spygame Surface A (`headless-gated`) `S-05` Monitor cadence screen
  ([results](../field/spygame/runs/q-035.spygame-s05-monitor.md)), `n = 5`
  matched seeds (`15` Haiku 5.5 fights on `spain`, `$0.0847`, closed
  `no-change`): `triggered-monitor` (`4/5` wins, `$0.0062`/fight, `12`
  `ux_mismatch` findings) tied `always-monitor` (`4/5` wins, `$0.0079`/fight,
  `2` `game_bug` + `6` `ux_mismatch` + `3` `observation`, `p = 1.0000`) while
  cutting cost `-21.5%` and wall time `-18.7%`; `code-only-monitor` ran `-53%`
  cheaper (`$0.0029`/fight, `3/5` wins, `2` `ux_mismatch`).
- `q-091` / Spygame Surface A (`headless-gated`) `S-05` Monitor cadence `n = 10`
  confirmation ([results](../field/spygame/runs/q-091.monitor-confirm.md)),
  `n = 10` matched seeds (`42..51`, `30` Haiku 5.5 fights on `italy`, harness
  `38ffa085069b`, `$0.2035`, closed `no-change`): `triggered-monitor` (`7/10`
  wins, `$0.0054`/fight, `64.4s`, `58` calls, `1` `game_bug` + `13`
  `ux_mismatch`) matched `code-only-monitor` (`7/10`, `$0.0031`/fight, `51.9s`,
  `0/7/0/0/0`) and stayed within noise of `always-monitor` (`6/10` wins,
  `-10.0 pp p = 1.0000`, `$0.0118`/fight, `102.8s`, `216` calls) while cutting
  cost `-54.2%`; however, `always-monitor` tripped the `>= 2×` non-observation
  findings falsifier (`36` = `9` `game_bug` + `27` `ux_mismatch` vs. `14` on
  `triggered-monitor`, `2.57×`, with `seed=49` alone logging `bug:4/ux:10`),
  leaving `q-091`'s `80` archived traces on `spain` for precision audit.
- `q-038` / Customer-ops `cloud-shapes-screen`
  ([results](../field/customer-ops/runs/q-038.cloud-shapes-screen.md)), `n = 5`
  (`165` Haiku 5.5 runs on `spain`, `$0.3985`, closed `no-change`): replicated
  `q-024`'s confirmed `DC-01` `single-gated` tradeoff through `rioja`'s
  `cloud-sweep` pipeline — `single-gated` (`53/55`, `96.4%`, `$0.0012`/run,
  `9.8s`, `0` co-batched `cannot_answer` drops) tied `orchestrator-v2`
  (`53/55`, `96.4%`, `$0.0021`/run, `14.8s`; `p = 1.0000`) and stayed within
  noise of `v1-spine` (`55/55`, `100.0%`, `$0.0040`/run, `30.3s`; `p = 0.4828`)
  while cutting cost `-45.8%` vs. `orchestrator-v2` and `-70.7%` vs. `v1-spine`.
- `q-073` / Customer-ops `shapes` (`sc-012` mis-targeted launch, [results](../field/customer-ops/runs/q-073.shapes.md)),
  `n = 5` (`165` Haiku 5.5 runs on `spain`, `$0.4017`, closed `inconclusive`):
  launched under `sc-012` before `#270` guarded unscripted cloud-sweep
  candidates, so `compare-shapes.ts` ran instead of a semantic-layer vs.
  raw-tables harness (leaving `sc-012` `untested`). As a `compare-shapes.ts`
  regression check, `single-gated` (`55/55`, `100.0%`, `$0.0011`/run, `8.5s`,
  `3.58` turns) tied `orchestrator-v2` (`55/55`, `100.0%`, `$0.0022`/run,
  `14.8s`; `p = 1.0000`) and `v1-spine` (`54/55`, `98.2%`, `1×` `TH-11` false
  `cannot_answer` decline, `$0.0040`/run, `30.3s`; `p = 1.0000`), cutting API
  cost `-49.8%` vs. `orchestrator-v2` (`-73.0%` vs. `v1-spine`) and wall time
  `-42.7%` (`-72.0%` vs. `v1-spine`).

**Open:**
- *(from sources)* **More shapes for readers and writers:**
  - worktree-isolated parallel writers (`stablyai/orca`: one Git worktree
    per CLI, a 20-commit stale-base guard, SQLite Task/Dispatch/Mailbox
    state, PRs merged afterwards)
  - pre-warmed isolated devboxes with deterministic MCP hydration before the
    run and a hard cap of 2 CI rounds (`Stripe Minions`)
  - `poteto/how`'s complexity-gated `readonly` explorer fan-out with a
    code-verifying synthesizer
  - `poteto/noodle`'s hybrid of an LLM scheduler and a deterministic stage
    pipeline
  - `pi-durable-cloudflare`'s crash-idempotent, task-owned subagents
    (`ownerTaskId`, with search turns excluded from the corpus)
  - Hu Wei (`arXiv:2604.18071v1`)'s pairing of delegation with durable file
    persistence (the recursion cap part was run in `09a`)
- *(from sources)* **A model-mixed split into two roles.** A single agent
  vs. Vercel Academy's cheap read-only Explorer plus a stronger Executor
  with delegated trust and a parent-only `askUser`.
- *(from sources)* **Instructions in subagents.** `ponytail-subagent.js`
  found that `SessionStart` instructions don't reach subagents without an
  explicit `SubagentStart` hook.
- *(from sources)* **Multi-agent governance & structured ticket queues.**
  Compare expiring `assigned` lock tags, rotating/assigned owners, and
  quotes-only evidence channels (zero commentary) against freeform shared
  boards across model tiers (`Anthropic multi-agent governance`, where Haiku
  5.5 struggled to stabilize vs. Sonnet/Opus 5.5); compare typed ticket
  queues (`owner`, `status`, `definition_of_done`) against prose `todo.md` or
  chat check-ins for multi-agent handoffs and async HITL approvals
  (`LangChain ticketing systems`).
- *(from sources)* **Semantic Blueprint transitions vs. deterministic stage
  gates.** Compare `warpdotdev/open-factory-spec`'s natural-language Blueprint
  `when:` transitions and human `gates` (same-worker inline vs. cross-worker
  child runs) against deterministic code state machines (`06b`, `09a`),
  measuring transition compliance and gate-triggering reliability across
  frontier (Haiku 5.5) vs. small local models (`gemma4:e2b`), alongside
  replace-not-merge `secrets`/`mcpServers` inheritance for least-privilege
  worker scoping.
