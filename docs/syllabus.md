# Syllabus

The full plan. The README's roadmap is the one-line version. Each lesson answers one question with small scripts you run and break, and each lesson's README has the details. This is a plan, not a contract: reorder or rewrite it whenever a lesson teaches you something that changes what should come next.

Every lesson keeps asking the question this repo cares about: **what has to persist, and what can be rebuilt or thrown away?**

## Phase 1: fundamentals

| # | lesson | question | status |
|---|---|---|---|
| 01 | Raw calls | What is the model, seen from the harness? | done |
| 02 | Agent loop | What turns a model into an agent? | done |
| 03 | Fake model | How do you test a harness without paying for the model? | done |
| 04 | Tool design | What should the agent be able to see and do? | **next** |
| 05 | Context | What goes in the window, and what stays out? | |
| 06 | Control | How does the harness stay in charge? | |
| 07 | Traces & evals | How do you know a change helped? | |
| 08 | Providers | What changes when the model isn't Claude? | |
| 09 | Composition | When is one agent not enough? | |

### 01 · Raw calls (done)

The model is a stateless function. Every request carries everything it will know, and the harness owns the transcript, the trace and the environment.

- Covered: content blocks, `stop_reason`, `usage`, effort and adaptive thinking, and the append-only transcript. Thinking blocks are signed and bound to the history before them.
- Persists: the trace (one JSON line per API call). The `messages` array is rebuilt from it.

### 02 · Agent loop (done)

An agent is a loop: call the model, run the tools it asks for, append the results, repeat.

- Covered: `tool_use` and `tool_result` pairing, parallel calls, errors as results, the turn limit, and the SDK's tool runner.
- Side quest: `experiments/01-resume`, an append-only session log, plus environment state rebuilt by replaying tool calls.

### 03 · Fake model (done)

To a harness, the model is a parameter. Scripted, replayed and recorded models test the harness for free.

- Golden traces are regression fixtures, and faking `fetch` tests the SDK too.
- The kit graduated here: a provider-neutral top level plus `kit/anthropic/`.

### 04 · Tool design (next)

The model perceives the world only through tool results and acts on it only through tool calls. Tools are its senses and hands.

- **Schemas** are contracts and storage formats. `strict` guarantees shape, not truth. And under `strict`, optional properties come out in schema order, which can silently drop a filter (`e`).
- **Errors** steer: a leaked exception, "not found", a helpful message and a forgiving tool get very different behavior.
- **Granularity**: one general tool (Anthropic's `bash`, run against a fake shell) vs. narrow tools vs. one built for the job.
- **Results**: what you return (format, size, paging) sets the cost of every later turn.
- Environment: a small support desk (a rehearsal for Phase 3). The triage schema is a rehearsal for spygame's findings.
- The loop graduates into `kit/anthropic/loop.ts`.

### 05 · Context

Every turn re-sends everything, so what you put in the window is the biggest lever on cost, speed and quality.

- **Prompt caching**: prefix stability, finding silent invalidators, and reading `cache_read_input_tokens`.
- **Structured outputs** (`output_config.format`) vs. a tool used as an output channel (04's `triage`).
- **When the window fills**: server compaction and context editing, vs. a summary the harness writes itself.
- **Memory files** that outlive a session. Message threads vs. keeping your own transcript.
- Templates start here: the tool loop is promoted, and "context-managed agent" becomes a candidate.
- Feeds: a spygame session longer than one window, and Phase 3's per-customer knowledge.

### 06 · Control

The model proposes and the harness decides.

- Approval gates, which a dedicated tool makes easy and a `bash` string makes hard (04).
- Hooks before and after tool calls.
- Budgets in turns, tokens and dollars (`task_budget`), plus interrupts and cancellation.
- A real bash tool in a real sandbox, to compare with 04's fake.
- Template candidate: the gated agent.

### 07 · Traces & evals

One run proves nothing (02's 62-vs-63 split, and 04's one bad run in four). Evals turn "it seemed better" into a number.

- Eval sets, graders (code before model), distributions over many runs, and regressions caught from traces.
- Making outputs checkable: 04's `ANSWER:` line.
- The trace ID fields we deferred (`trace_id`, `seq`, `request_id`) land here.
- Feeds: Phase 3's monitor, which has to know whether its agents are getting better.

### 08 · Providers

Swap the model behind the `Model` seam and watch what breaks.

- **Local models through Ollama.** It's installed here: version 0.40.18, already answering Anthropic-style requests at `localhost:11434/v1/messages`. The only model pulled is a small dictation-cleanup model, so this lesson starts by pulling one that can use tools. The machine runs on CPU (Intel integrated graphics, 31GB RAM), so expect small models and slow runs.
- **What a compatibility layer drops**: thinking signatures, `strict`, threads, usage fields. Fake-`fetch` traces (03d) show the differences byte for byte.
- `kit/ollama/` appears next to `kit/anthropic/`, and only then do we see what (if anything) should become neutral.
- Comparing models is 07's evals, run once per model.
- Why it comes after 07: without evals, "the local model is worse" is a feeling.

### 09 · Composition

Subagents with their own context, an orchestrator and its workers, and handing findings between agents.

- Mixing models, such as a Claude orchestrator with a local worker (08).
- When a split helps: it keeps reading-heavy work out of the main context. When it hurts: every handoff loses detail.
- Template candidate: the orchestrator.

## Templates

Whole harness shapes to fork, each with its tradeoffs written down (`templates/CANDIDATES.md`). A shape is promoted once it has been built twice and has fake-model tests.

| candidate | status |
|---|---|
| Tool loop | meets the bar (02b, 02d, 03, now in `kit/`). Promote during 05. |
| Resumable environment agent | built once (01-resume). Its second build is the spygame player. |
| Context-managed agent | 05 |
| Gated agent | 06 |
| Orchestrator | 09 |

## Phase 2: spygame player

A harness that plays PATH//HACK (`~/projects/love/spygame`) like a person and reports design, balance and bug findings that future agents building the game can use. The game already has a headless step harness, a seeded RNG, a debug script language and the Auto Hacker bot (`game/tests/bot_run.lua`).

1. **Bridge.** Drive the LÖVE game from Node: a process that speaks JSON lines over stdin/stdout, built on the step harness. Decide what the protocol owns.
2. **Senses and hands.** Design what the player sees and does (04). What a person sees on screen, not the internal state. Narrow actions, or the debug script language as one general tool?
3. **A whole game.** Resume across crashes and context limits (01-resume's session log graduates into `kit/`). Context management (05).
4. **Findings.** A schema for findings, deduplication across runs, and a store that future agents read (04's triage, scaled up). What persists: findings and the traces that support them. What doesn't: the player's chatter.
5. **Is it a good player?** Compare it with the Auto Hacker policies over many seeds (07). Several personas (cautious, greedy, new player) via composition (09).

## Phase 3: customer-ops orchestrator

A toy version of the multi-layer harness from the interview sketch.

1. **Knowledge layer.** Per-customer files, plus a shared glossary that customers, agents and staff all use.
2. **Task agents.** Sales handoff, bug and friction reports, workflow suggestions from usage. Each one is a small 04-style tool surface onto the knowledge layer.
3. **Orchestrator.** Assigns work, monitors results, and records what worked (09).
4. **Self-improvement.** A reviewer scores agent output with 07's evals and proposes prompt and tool changes. A human approves them (06).
5. **Glossary upkeep.** New terms proposed from conversations, and conflicts flagged instead of overwritten.
