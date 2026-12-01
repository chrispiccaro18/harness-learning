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
| [field/](field/) | plans for the harnesses that do real work: [spygame](field/spygame.md), [customer-ops](field/customer-ops.md) |
| [templates/CANDIDATES.md](../templates/CANDIDATES.md) | harness shapes, and how close each is to becoming a template |

## How to use it

- **Lesson IDs are run IDs.** `07i` is lesson 07, script `i`. Everything
  cites them, so they stay as they are. A queue item's runs go in the lesson
  they extend, as its next script letter, or in a new lesson when none fits.
- **Each category lists what's been run and what's open.** A "Run" line
  points at the lesson that holds the details. The category's guide holds the
  decision. An "Open" item hasn't been run.
- **Any agent can add an open item.** Mark it *(from sources)* when an
  outside source suggested it, and give the source an entry in
  [sources](sources.md). An item tied to one field harness goes in that
  harness's plan in `field/` instead.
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

This is a starting shape. Change it when it strains, and log the seam in
[ecosystem.md](ecosystem.md#seam-log).

```jsonl
{"ts":"2026-12-03","id":"q-001","event":"opened","category":"tools","claim":"…","source":"watch: opencode commit:0d11353","expect":"…","falsified_if":"…","arms":["…"],"control":"…","budget_usd":10,"guide":"docs/guides/tool-design.md"}
{"ts":"2026-12-05","id":"q-001","event":"ran","spent_usd":2.4,"runs":"lessons/07-evals/README.md#…","result":"…"}
{"ts":"2026-12-06","id":"q-001","event":"closed","outcome":"guide-changed","note":"…"}
```

`event` is one of:
- `opened`
- `ran`
- `closed`, with an `outcome` of `guide-changed`, `no-change` or `inconclusive`
- `dropped`, with a `reason`

IDs are `q-NNN` and never reused.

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
| 10 | Durability & async runs | How does a harness pause, survive crashes, and accept mid-run steering? | planned | recovery |
| 11 | Code mode & isolated execution | When should the model write code to call tools, and how do you isolate execution without handing it secrets? | planned | tools, control |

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
  quest, `experiments/01-resume`, added an append-only session log, with
  environment state rebuilt by replaying tool calls.
- `03`: to a harness, the model is a parameter. Scripted, replayed and
  recorded models test the harness for free. Golden traces are regression
  fixtures, and faking `fetch` tests the SDK too. The kit graduated here.

**Open:** nothing listed.

### Tools

What the model can see and do. Guide: [tool design](guides/tool-design.md).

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

**Open:**
- *(from sources)* Replace the narrow tools with one wide one (`bash` over
  the desk's files), once with tidy files and once with messy ones. Vercel
  says the wide tool only worked because their files were good documentation.
- *(from sources)* Breunig's description-collision and loadout-audit
  hypothesis (`drskill scan --deep` / `audit` at 100–600 overlapping skills),
  which hits `07h`'s *revisit when*.
- *(from sources)* Anthropic's `concise`/`detailed` `ResponseFormat` and
  semantic, 0-indexed IDs. Stripe's blocking errors vs. ignored `warn`
  fields, and modular vs. monolithic skills.
- *(from sources)* **Tool delivery at scale (>100 tools and multi-step
  chaining, lesson 11):**
  - Revisit `07h` past 40 tools and on multi-step filtering and aggregation
    tasks, comparing four shapes:
    - upfront schemas
    - cache-preserving deferred or inline tool disclosure (`deepagents`
      `_tool_disclosure.py` vs. `langgraph-bigtool`'s cache-busting dynamic
      `bind_tools`)
    - `bash` over files (`04c`)
    - **code mode** (`opencode` `execute` + a 2k catalog, `open-swe` /
      `deepagentsjs` QuickJS `eval` + `search_tools`, `djs`'s 419 KB Wasm JS
      VM with fuel and idle heap snapshots)
  - Track turns, tokens, cache reads, and code mode's stall modes
    (`slow_eval_seconds`).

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

**Open:**
- Routing way-out reports to a person:
  [customer-ops](field/customer-ops.md).

### Vocabulary

People's words don't match the data's. Guide: [vocabulary](guides/vocabulary.md).

**Run:**
- `04b`: "ticket 12" vs. `T-0012`, and errors that help the model recover.
- `05a`: a glossary of aliases in three places: in the prompt, behind a
  resolve tool that returns candidates, and inside forgiving tools. Aliases
  are data anyone can add to, and renaming a stored value is a migration.

**Open:**
- A shared glossary and its upkeep: [customer-ops](field/customer-ops.md),
  steps 1 and 5.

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

**Open:** nothing listed here. A cache item is in the memory follow-up under
[Long sessions and memory](#long-sessions-and-memory).

### Long sessions and memory

Guides: [long sessions](guides/long-sessions.md), [memory](guides/memory.md).

**Run:**
- `05d`: when the window fills: server compaction and context editing,
  vs. a summary the harness writes itself.
- `05e`, `05f`: memory files that outlive a session, and message threads
  vs. keeping your own transcript.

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
- Context management over a whole game, and tiered memory:
  [spygame](field/spygame.md), steps 4 and 5.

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

**Open:**
- *(from sources, not run yet)* **Approval fatigue.** Count the approvals a
  person would be asked for per task under each setting.
  - Anthropic reports that people approve 93% of permission prompts, and a
    gate nobody reads is a soft guardrail. Which settings keep the asks rare
    enough to be read?
  - The other way round has a cost too: in a simulated study, rules written
    up front did 20 points worse than approving each action.
  - For reversible workspace edits, add a third cadence from
    `pi-review-loop`: checkpointed, incremental review of each edit's diff,
    instead of per-call prompts or one big diff at the end.
- *(from sources, not run yet)* **Permissions that widen by phase.** Explore
  with read-only tools, plan, then act with writes. opencode and Gemini CLI
  ship a plan mode, and pi argues against one. Does a read-only first phase
  change what the agent does, or only how long it takes?
- *(from sources, not run yet)* Anthropic's sandbox is also bubblewrap, with
  a proxy for the network, and they report 84% fewer permission prompts.
  Count what ours removes.
- *(from sources)* **Credential-free sandboxes and secret isolation (lesson
  11):** extend `06e` and `06g` by keeping secrets out of the sandbox
  entirely. Compare:
  - host-side secret placeholder substitution in a micro-VM proxy
    (`gondolin`)
  - zero-secret proxy callbacks with short-lived per-host headers
    (`open-swe` `proxy_callback.py`)
  - clean-room AST command classification (`psh`), alongside `bwrap` (`06e`)

  Test whether prompt injection inside the sandbox can exfiltrate or pivot
  credentials.

### Recovery and durability

A run with side effects stops partway. Guide: [recovery](guides/recovery.md).

**Run:**
- `06d`: effects that survive a crash, plus budgets and interrupts.
  - A fresh restart after a crash re-sent every email.
  - A tool that refuses duplicates re-sent none with no record at all, and so
    did replay from the trace and a journal. The guarantee lives in the
    effect, and the record makes recovery cheap.
  - A hard turn limit stopped the agent between "reply" and "close" in 5 of 5
    runs. A warning the turn before made it report instead (5 of 5).

**Open:** lesson 10. Lessons `01`–`09` assume a synchronous loop that runs
while a caller waits, and `06d` only tested idempotent effects within a
single turn. Real long-running harnesses pause for hours, survive process
restarts, and accept steering mid-flight.
- *(from sources)* **Persistence and replay shapes.** Compare:
  - append-only JSONL replay (`01-resume`)
  - full per-step snapshots vs. a delta log with periodic snapshots
    (`langgraph` `DeltaChannel`, against O(N²) message bloat)
  - tunable `durability` (`"sync"` / `"async"` / `"exit"`)

  Measure storage growth, crash windows, and resume latency on a 50–200 turn
  run.
- *(from sources)* **Pausing and resuming mid-run.** Compare explicit
  tool-boundary pause hooks against exception-driven mid-node `interrupt()`.
  `langgraph`'s version re-executes the node from line 1, which requires
  isolating side effects in memoized `@task`s and keeping call order
  deterministic. Test what breaks when a side effect or branch sits before
  the pause.
- *(from sources)* **Leases, outboxes and inverted control.** Compare:
  - single-writer SQLite transactional intents with arm-before-admit alarms
    (`pi-durable-cloudflare`)
  - Postgres-only SQL queues with lease fencing (`absurd`)
  - a checkpointed transactional `outbox` with exactly-once webhook claims
    (`open-swe`)
  - code-owned durable state machines with source-fingerprint drift
    invalidation (`openwiki` `.run.json` plus an inverted-control lifecycle
    MCP)
- *(from sources)* **Mid-run steering and race conditions.** Handle user
  follow-ups that arrive while a turn or tool call is in flight:
  - `open-swe`'s `SteerRace.tla` steer and queue semantics
  - `poteto/noodle`'s `control.ndjson` with `flock` and PID adoption
  - `stablyai/orca`'s SQLite Dispatch/Mailbox

  Test rapid back-to-back messages against a scripted fake model with
  controlled delays.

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
    vs. leaf-forking)
  - a check the harness runs (`06b`'s `check`)

  One paper's two versions disagree about reviewers. Also compare feedback
  formats (`pi-review-loop`'s compact `path:line (current|reviewed)` list
  vs. prose vs. code-quoted hunks) when lines drift or refer to an
  uncommitted baseline.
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
- *(to add to sources)* Automated search over harness designs (ADAS, the
  Darwin Gödel Machine, GEPA). Run an optimizer against a guide's pick on
  one decision. See [ecosystem.md](ecosystem.md#other-ways-to-run-the-loop).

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

**Open:**
- **Comparisons on another Claude model.** Every comparison so far ran on
  Haiku 5.5, the local models aside. The tool-count claim (`07h`) waits on
  it.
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
