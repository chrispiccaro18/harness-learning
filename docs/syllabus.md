# Syllabus

The full plan. The README's roadmap is the one-line version. Each lesson answers one question with small scripts you run and break, and each lesson's README has the details. This is a plan, not a contract: reorder or rewrite it whenever a lesson teaches you something that changes what should come next.

## Threads through every lesson

Four ideas run through the whole course. Each lesson below notes where it picks one up.

1. **Persist vs. iterate.** What has to persist, and what can be rebuilt or thrown away? Traces, schemas of stored records, evals and rules persist. Prompts, harness code and agent runs are for iterating on.
2. **Deterministic work becomes code.** If a step has one right answer that code can compute, code should do it. There are three places it can go:
   - a **tool**, when the model decides whether, when or with what
   - a **harness step**, when it should happen every time (a tool the model has to remember to call will sometimes be forgotten)
   - a **check** (lint, CI, an eval), which judges the work whoever did it

   Tools and checks get *found* in traces, as the same thing done or corrected again and again. An orchestrator can propose them. They're installed between sessions, reviewed, and shown to help on evals. The kit rule ("written once, needed again") is the same idea, applied to your own code.
3. **Prototype → production.** A prototyping agent is loose: broad tools, few gates, disposable state. Its job is to find out what the rules should be. A production agent works from those rules inside hard guardrails. The handoff is mostly the rules themselves (tests, checks, evals, tool contracts), not a prose spec, because prose loses detail at every handoff. This repo is already split this way: `experiments/` vs. `lessons/`, `kit/` and `templates/`.
4. **Hard guardrails over soft ones.** A prompt or a style guide is a soft constraint: the agent forgets it. A check the harness runs is a hard one. Two refinements:
   - **Make the right path the shortest path.** Agents take shortcuts and copy whatever's nearby, so design the environment so that the shortcut is correct.
   - **A visible constraint beats an invisible one.** A check that rejects with an explanation teaches the agent. A constraint it can't see (04e's strict decoding) just fails, and the agent can't argue its way out.

   Human effort moves up a level: from correcting outputs to writing the rule that would have caught them. When you correct something by hand, ask how it could become a check.

Thread 4 comes partly from a talk by an engineer at Cursor about running coding agents inside lint and CI guardrails strict enough to merge their PRs unattended.

## Phase 1: fundamentals

| # | lesson | question | status |
|---|---|---|---|
| 01 | Raw calls | What is the model, seen from the harness? | done |
| 02 | Agent loop | What turns a model into an agent? | done |
| 03 | Fake model | How do you test a harness without paying for the model? | done |
| 04 | Tool design | What should the agent be able to see and do? | done |
| 05 | Context | What goes in the window, and what stays out? | done |
| 06 | Control | How does the harness stay in charge? | done |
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

### 04 · Tool design (done)

The model perceives the world only through tool results and acts on it only through tool calls. Tools are its senses and hands.

- **Schemas** are contracts and storage formats. `strict` guarantees shape, not truth. And under `strict`, optional properties come out in schema order, which can silently drop a filter (`e`).
- **Errors** steer: a leaked exception, "not found", a helpful message and a forgiving tool get very different behavior.
- **Granularity**: one general tool (Anthropic's `bash`, run against a fake shell) vs. narrow tools vs. one built for the job.
- **Results**: what you return (format, size, paging) sets the cost of every later turn.
- Threads: deterministic work as tools (`count_tickets` vs. counting in context), the shortest path as the right path (the `forgiving` tool, required-but-nullable filters), and a visible constraint vs. an invisible one (`b`'s errors vs. `e`).
- Environment: a small support desk (a rehearsal for Phase 3). The triage schema is a rehearsal for spygame's findings.
- The loop graduated into `kit/anthropic/loop.ts`.

### 05 · Context

Every turn re-sends everything, so what you put in the window is the biggest lever on cost, speed and quality.

- **Opening experiment: a glossary.** People's words rarely match the data's: 04b's "ticket 12" vs. `T-0012`, 04c's "timing out" vs. "timed out", "timeout" and "times out". Give the desk a `glossary.json` of aliases, send messages full of human phrasing, and compare three places for the translation: the glossary in the prompt, behind a resolve tool that returns candidates, and inside forgiving tools. Record the glossary's version in `env`. Aliases are data anyone can add to; renaming a stored value is a migration. This is a small rehearsal for Phase 3's shared glossary.
- **Prompt caching**: prefix stability, finding silent invalidators, and reading `cache_read_input_tokens`.
- **Structured outputs** (`output_config.format`) vs. a tool used as an output channel (04's `triage`).
- **When the window fills**: server compaction and context editing, vs. a summary the harness writes itself.
- **Memory files** that outlive a session. Message threads vs. keeping your own transcript.
- **The environment is context too.** Everything an agent reads is a prompt: code comments, file layout, the error messages your checks print. A stale comment is a bad prompt that never goes away, and keeping a feature in one place narrows what the agent has to read. *(Moved to 06: there it pairs with the checks whose error messages the agent reads. 05a's glossary and 05e's memory files touch it already.)*
- Templates start here: the tool loop is promoted (`templates/tool-loop/`), and "context-managed agent" becomes a candidate.
- Feeds: a spygame session longer than one window, and Phase 3's per-customer knowledge.

### 06 · Control (done)

The model proposes and the harness decides.

- Approval gates, which a dedicated tool makes easy and a `bash` string makes hard (04).
- **The environment is context too** (from 05). Everything an agent reads is a prompt: code comments, file layout, glossary entries, memory files, and the error messages your checks print. A stale one is a bad prompt that never goes away. Test it: plant a stale comment or a stale memory entry and measure what the agent does with it.
- Hooks before and after tool calls.
- **Soft vs. hard guardrails.** The same rule as a system prompt line, as a hook that rejects the call, and as a check that runs after it. Measure how often each one holds. Write check failures the way 04b wrote helpful errors.
- **Prototype vs. production settings for one harness.** Broad tools and few gates, vs. narrow tools, required checks and approvals. The same agent on the same task under both.
- Budgets in turns, tokens and dollars (`task_budget`), plus interrupts and cancellation.
- **Effects that survive a crash** (with budgets and interrupts, in `d`). A run that dies mid-turn must not double-send an email on resume, or forget one it never sent. The pieces: a journal of effects written as `intent` before each call and `done` after it, tools that refuse duplicates with a helpful message, reply history visible in the tools' results, and a resume step that reads the journal. Crash tests with a scripted model cover both failure windows: sent but not recorded, and recorded but not sent.
- A real bash tool in a real sandbox, to compare with 04's fake.
- Template candidate: the gated agent.
- **What it found** (the details are in `lessons/06-control/README.md`, and in the control and recovery guides):
  - The model plans a turn, and the hooks judge a call. A denied refund didn't stop the email written beside it. `afterDeny: skip` did.
  - One soft rule held on a short task, and so did three. Only a before-hook makes a rule impossible to break.
  - A stale sentence changed what the agent told the user, not what it did. A rule beat it, silently.
  - A fresh restart after a crash re-sent every email. A tool that refuses duplicates re-sent none with no record at all, and so did replay from the trace and a journal. The guarantee lives in the effect, and the record makes recovery cheap.
  - For bash, sandbox it and read the diff. A gate on the command string blocked only reads.
  - The prototype found two of production's three rules. Prose and gates from one list worked best.
- Feeds: Phase 3's gated, customer-facing task agents, and the spygame's sandboxed verification agent.

### 07 · Traces & evals

One run proves nothing. Lesson 02 split 62 vs. 63 on the same seed, and in 04, `task` on the bugs question went 3 of 3, 0 of 3, then 3 of 3 across three batches. Evals turn "it seemed better" into a number.

- Eval sets, graders (code before model), distributions over many runs, and regressions caught from traces.
- **Evals as unit tests for prompts and tools.** Every prompt, tool and skill gets cases that must keep passing.
- **Keep evals honest:**
  - a held-out set that a hill-climbing loop never sees, so a 10/10 isn't overfitting
  - judges from a different model than the one being judged (needs 08)
  - tasks that look like real work, since models can behave differently when they can tell they're being tested
- **Read the failures, not just the score.** 04e's cause was invisible in the numbers and obvious in the transcripts.
- **Find tools and checks in traces.** Spot command sequences that repeat across runs (04c's `grep | xargs | uniq` pipeline, rediscovered in every bash run) and corrections that keep coming back.
- Making outputs checkable: 04's `ANSWER:` line.
- The trace ID fields we deferred (`trace_id`, `seq`, `request_id`) land here.
- Feeds: Phase 3's monitor, which has to know whether its agents are getting better.

### 08 · Providers

Swap the model behind the `Model` seam and watch what breaks.

- **Local models through Ollama.** It's installed here: version 0.40.18, already answering Anthropic-style requests at `localhost:11434/v1/messages`. The only model pulled is a small dictation-cleanup model, so this lesson starts by pulling one that can use tools. The machine runs on CPU (Intel integrated graphics, 31GB RAM), so expect small models and slow runs.
- **What a compatibility layer drops**: thinking signatures, `strict`, threads, usage fields. Fake-`fetch` traces (03d) show the differences byte for byte.
- **Do guardrails let a cheaper model do the job?** Rerun lesson 04's scripts on a small local model. Do helpful errors, narrow tools and checkable answers close the gap with Haiku? Does "valid and wrong" (04a) get worse? This tests thread 4's strongest claim.
- `kit/ollama/` appears next to `kit/anthropic/`, and only then do we see what (if anything) should become neutral.
- Comparing models is 07's evals, run once per model.
- Why it comes after 07: without evals, "the local model is worse" is a feeling.

### 09 · Composition

Subagents with their own context, an orchestrator and its workers, and handing findings between agents.

- Mixing models, such as a Claude orchestrator with a local worker (08).
- When a split helps: it keeps reading-heavy work out of the main context. When it hurts: every handoff loses detail.
- **An orchestrator that improves its harness.** It mines its workers' traces for repeated work and repeated corrections, and proposes a tool or a check for each. It doesn't install them: a reviewer runs them against the evals and a human approves. Changing tools mid-session is a history edit (01d), so changes land between sessions.
- **A prototype agent hands off to a production agent.** The handoff is the rules and tests the prototype found, not its code.
- Template candidate: the orchestrator.

## Templates

Whole harness shapes to fork, each with its tradeoffs written down (`templates/CANDIDATES.md`). A shape is promoted once it has been built twice and has fake-model tests.

| candidate | status |
|---|---|
| Tool loop | **promoted** in 05: `templates/tool-loop/` |
| Resumable environment agent | built once (01-resume). Its second build is the spygame player. |
| Context-managed agent | built once (05d). Its second build is the spygame player's long sessions. |
| Gated agent | built once, across 06 (`lessons/06-control/`: the gated loop, plus `f`'s production setting). Its second build is Phase 3's task agents. |
| Orchestrator | 09 |

## Phase 2: spygame player

A harness that plays PATH//HACK (`~/projects/love/spygame`) like a person and reports design, balance and bug findings that future agents building the game can use. The game already has a headless step harness, a seeded RNG, a debug script language and the Auto Hacker bot (`game/tests/bot_run.lua`).

The player is a **verification agent**: it runs the game itself, so neither you nor the agents building the game have to play it to check their work.

1. **Bridge.** Drive the LÖVE game from Node: a process that speaks JSON lines over stdin/stdout, built on the step harness. Decide what the protocol owns.
2. **Senses and hands.** Design what the player sees and does (04). What a person sees on screen, not the internal state. Narrow actions, or the debug script language as one general tool?
3. **A feature map.** A machine-readable map of the game's screens, actions and debug commands. The player reads it to reach any state on purpose, and so can the agents that build the game. Bugs then become reproducible: "this happens on screen X after action Y".
4. **A whole game.** Resume across crashes and context limits (01-resume's session log graduates into `kit/`). Context management (05).
5. **Findings.** A schema for findings, deduplication across runs, and a store that future agents read (04's triage, scaled up). What persists: findings and the traces that support them. What doesn't: the player's chatter.
6. **From findings to checks.** A finding that can be checked automatically becomes a test in the game's repo, so it stays fixed (thread 2). The player does the prototyping and the test suite does the guarding (thread 3).
7. **Is it a good player?** Compare it with the Auto Hacker policies over many seeds (07). Several personas (cautious, greedy, new player) via composition (09).

## Phase 3: customer-ops orchestrator

A toy version of the multi-layer harness from the interview sketch.

1. **Knowledge layer.** Per-customer files, plus a shared glossary that customers, agents and staff all use.
2. **Task agents.** Sales handoff, bug and friction reports, workflow suggestions from usage. Each one is a small 04-style tool surface onto the knowledge layer. They're production-side agents: customer-facing, gated (06), and judged by checks.
3. **Orchestrator.** Assigns work, monitors results, and records what worked (09).
4. **Self-improvement.** Every correction a human makes to an agent's output is logged. The reviewer looks for corrections that repeat and proposes a rule for each: a check, a tool, or a prompt change, in that order of preference (thread 4). It scores each proposal with 07's evals, and a human approves it (06).
5. **Glossary upkeep.** New terms proposed from conversations, and conflicts flagged instead of overwritten.
