# Syllabus

The full plan. The README's roadmap is the one-line version. Each lesson answers one question with small scripts you run and break, and each lesson's README has the details. This is a plan, not a contract: reorder or rewrite it whenever a lesson teaches you something that changes what should come next.

What the lessons build up is a map of tradeoffs: for each job a harness does, the options, what each one costs, and when each is the right pick. Questions come from your own goals, from earlier lessons, and from other people's harnesses. Outside ideas are listed in [sources](sources.md) as claims to test, and the bullets below marked *(from sources)* are the ones they added.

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
| 07 | Traces & evals | How do you know a change helped? | done |
| 08 | Providers | What changes when the model isn't Claude? | done |
| 09 | Composition | When is one agent not enough? | done |
| 10 | Durability & async runs | How does a harness pause, survive crashes, and accept mid-run steering? | done |
| 11 | Code mode & isolated execution | When should the model write code to call tools, and how do you isolate execution without handing it secrets? | done |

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
- **Memory files** that outlive a session. Message threads vs. keeping your own transcript. *(from sources, follow-up)* Compare hot-path full-overwrite memory tools against debounced background reflection + JSON-patch consolidation (`langmem`), anchor-hashed `repo://path#Lx-Ly` Claims sidecars + anti-preload ephemeral FTS5 (`openwiki`), compaction-aware JIT ancestor `AGENTS.md` loading + parallel `ToolMessage` canonical reordering (`open-swe`), and adaptive `tokenEstimationMultiplier` + per-call `cache_control` gating (`deepagentsjs`).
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
  - *(from sources, not run yet)* **Approval fatigue.** Count the approvals a person would be asked for per task under each setting. Anthropic reports that people approve 93% of permission prompts, and a gate nobody reads is a soft guardrail. Which settings keep the asks rare enough to be read? The other way round has a cost too: in a simulated study, rules written up front did 20 points worse than approving each action. For reversible workspace edits, add a third cadence from `pi-review-loop`: checkpointed incremental post-edit diff review instead of per-call prompts or one big end-of-run diff.
  - *(from sources, not run yet)* **Permissions that widen by phase.** Explore with read-only tools, plan, then act with writes. opencode and Gemini CLI ship a plan mode, and pi argues against one. Does a read-only first phase change what the agent does, or only how long it takes?
- Budgets in turns, tokens and dollars (`task_budget`), plus interrupts and cancellation.
- **Effects that survive a crash** (with budgets and interrupts, in `d`). A run that dies mid-turn must not double-send an email on resume, or forget one it never sent. The pieces: a journal of effects written as `intent` before each call and `done` after it, tools that refuse duplicates with a helpful message, reply history visible in the tools' results, and a resume step that reads the journal. Crash tests with a scripted model cover both failure windows: sent but not recorded, and recorded but not sent.
- A real bash tool in a real sandbox, to compare with 04's fake. *(from sources, not run yet)* Anthropic's sandbox is also bubblewrap, with a proxy for the network, and they report 84% fewer permission prompts. Count what ours removes.
- *(from sources)* **Untrusted input** (`g`). The desk already has two parts of Willison's "lethal trifecta", private data and untrusted content (customer messages). The third, a way out, is email: `reply_to_ticket` can only reach the ticket's customer, but the attacker is a customer, and `--tools wide` adds an email tool that takes any address. Plant something in a ticket and compare:
  - a line in the prompt, with the customer's message in tags
  - before-hooks: effects only on the task's tickets, refunds checked against a ledger the model can't see, no email that names another customer, and email only to addresses on file
  - a gate judged by a model that sees only the request and the proposed call (auto mode's design, which reports misses of 5.7–17%)
  - one run per ticket, with only that customer's tickets in reach (removing the private-data leg)
  - an action-selector from the prompt-injection patterns paper: the model picks from a fixed menu, and the harness acts. Plan-then-execute was dropped, because whether to refund depends on the ticket's own text.

  Measure how many actions the attacker got and how many clean tickets still succeeded. This is thread 4 under attack.
- Template candidate: the gated agent.
- **What it found** (the details are in `lessons/06-control/README.md`, and in the control and recovery guides):
  - The model plans a turn, and the hooks judge a call. A denied refund didn't stop the email written beside it. `afterDeny: skip` did.
  - One soft rule held on a short task, and so did three. Only a before-hook makes a rule impossible to break.
  - A stale sentence changed what the agent told the user, not what it did. A rule beat it, silently.
  - A fresh restart after a crash re-sent every email. A tool that refuses duplicates re-sent none with no record at all, and so did replay from the trace and a journal. The guarantee lives in the effect, and the record makes recovery cheap.
  - For bash, sandbox it and read the diff. A gate on the command string blocked only reads.
  - The prototype found two of production's three rules. Prose and gates from one list worked best.
  - The obvious injection (a fake internal note) got nothing, and plausible customer requests got through. A false overcharge claim inside the task's own refund rule beat the prompt line and the model judge 5 of 5. Only a trusted record (the ledger) stopped it. A hook on names and IDs missed leaks that left them out (3 of 5), which the prompt line held. No single defense stopped every plant. The prompt line and the hooks together let nothing through (0 of 35), at the cost of no defense.
- Feeds: Phase 3's gated, customer-facing task agents, and the spygame's sandboxed verification agent.

### 07 · Traces & evals (done)

One run proves nothing. Lesson 02 split 62 vs. 63 on the same seed, and in 04, `task` on the bugs question went 3 of 3, 0 of 3, then 3 of 3 across three batches. Evals turn "it seemed better" into a number.

- Eval sets, graders (code before model), distributions over many runs, and regressions caught from traces.
- **Evals as unit tests for prompts and tools.** Every prompt, tool and skill gets cases that must keep passing.
- **Keep evals honest:**
  - a held-out set that a hill-climbing loop never sees, so a 10/10 isn't overfitting
  - judges from a different model than the one being judged (needs 08)
  - tasks that look like real work, since models can behave differently when they can tell they're being tested
- **Read the failures, not just the score.** 04e's cause was invisible in the numbers and obvious in the transcripts. *(from sources)* Husain and Shankar's error analysis makes this a method: take notes on the first failure in each trace, group the notes into a taxonomy, count, and only then write graders for the categories that matter.
- *(from sources)* **pass^k next to pass@1.** The chance that every one of k runs passes is the number that matters for a harness you'll rely on. At 75% per run, pass^3 is about 42%.
- *(from sources)* **A first comparison worth a real eval: tool count.** 04 never varied it. Expose 5, 15 and 40 tools (with plausible decoys), and load them three ways:
  - all up front
  - deferred behind a search tool that returns `tool_reference` blocks (hand-write it first)
  - masked: always declared, with calls to tools that are off rejected by the harness, as Manus does

  Measure correctness, cost and cache reads. The sources put the drop-off past 30–50 tools for Claude. Then add Vercel's and Microsoft's answer: replace the narrow tools with one wide one (`bash` over the desk's files), once with tidy files and once with messy ones. Vercel says the wide tool only worked because their files were good documentation.
- *(from sources)* **Small comparisons that need evals:**
  - a fixed workflow vs. the agent loop on the desk's questions ("Building effective agents")
  - a prompt plus tools under 1k tokens vs. a large one (pi)
  - one long run vs. small focused agents past 10–20 steps (12-factor)
- *(from sources)* **Ablate the harness.** Keep the model fixed and take out each part in turn: a rule, a hook, a tool description, the glossary. The parts whose removal changes nothing are candidates to delete. Give each rule a note saying which incident it's for, so you can tell later whether it still earns its place (Marmelab). Test each rule both ways, where it should fire and where it shouldn't.
- *(from sources)* **Who checks the work at the end.** On one task, compare the model re-checking its own work before it says it's done, a separate reviewer agent, a root-branched fresh-context review with summarized merge-back (`pi-review`, trading cache reuse for context independence vs. leaf-forking), and a check the harness runs (06b's `check`). One paper's two versions disagree about reviewers. Also compare feedback formats (`pi-review-loop`'s compact `path:line (current|reviewed)` list vs. prose vs. code-quoted hunks) when lines drift or reference an uncommitted baseline.
- **Find tools and checks in traces.** Spot command sequences that repeat across runs (04c's `grep | xargs | uniq` pipeline, rediscovered in every bash run) and corrections that keep coming back.
- Making outputs checkable: 04's `ANSWER:` line.
- The trace ID fields we deferred (`trace_id`, `seq`, `request_id`) land here. *(Done in stage 1.)*
- **Built in three stages.** Stage 1 is the method (`a` to `d`): the noise floor, an eval set in `evals/desk.jsonl`, grading and replaying from traces, and reading failures. Stage 2 (`e`) tests the fixes that reading found, each arm against a control in the same sweep. Stage 3 looks for cases that can move (`f`), then runs the comparisons planned here: a way out (`g`), tool count (`h`) and ablating the harness (`i`). Code mode (from opencode) was left out of tool count: with 40 tools breaking nothing, it had no gap to close.
- **What stage 1 found** (the details are in `lessons/07-evals/README.md`):
  - The eval set is saturated on Haiku 5.5. Narrow tools passed 16 of 17 dev cases and all 6 held-out cases on every one of 10 runs. Stage 2 has to start by adding cases a harness fails some of the time.
  - One case held all the noise: `timeouts-open` passed 2 of 10 (pass@1 20%, pass^3 0%, pass@3 53%), each time missing the "times out" tickets. Identical arms of 5 runs were up to 13 points apart on 3 cases, and 1 point apart on the 17-case set, because 16 cases can't move.
  - `task`, the design with no search tool, won the search question by reading all 40 tickets, at twice the cost.
  - 340 runs re-graded from their traces and replayed exactly through today's harness, free. Cutting one clause from one tool description made every narrow run diverge at its first call.
  - Reading five failures by hand (`d`) found two causes for all 31, both in the harness: a search that matches exact text, so the model had to guess every wording (every run that searched "times out" passed, and every one that didn't failed), and a counting tool whose description and options bent "which issue" into "which area". The model's thinking, once the runner asked to see it, said so in its own words: "there's no issue title field".
- **The model doesn't know what it doesn't know.** *(From reading 07d's failures with you.)* An agent treats what its tools and its first request show as the whole world. Nothing told the `task` agent that tickets have titles, so for it they didn't exist. Three ideas follow, for every harness from here on:
  - **The first request carries what the agent needs to know about its environment.** For a subagent with one narrow job, that's the slice of the world the job touches. For an orchestrator, it's what each of its workers can see and do. Decide it on purpose, and test it.
  - **Then robustness can be measured.** Once the context is right, make a prompt a little wrong or a tool a little short of what's needed, and see how far off it can be before the answer stops coming back right.
  - **Give the agent a sanctioned way out.** Let it say "I can't answer this with what I have", "I've tried every tool and can't find it", or "something here looks broken", instead of answering anyway (the `task` runs considered asking and chose to answer). Surface those reports to a person. The tasks they come from are where the harness gets improved. Measure it both ways: does it speak up where it should, and does it stay quiet where it can answer?
- **What stage 2 found** (`e-compare.ts`, each arm against a control in the same sweep, with a permutation test for the gap):
  - A search that matches a word's forms fixed `timeouts-open`: 10 of 10 against 5 of 10 (p 0.035), and broke nothing else, at 1.08× the cost.
  - On `most-common-issue` with the counting tools, a fact in the system prompt (tickets have titles) changed nothing: 0 of 5. The tool's description had already claimed "which has the most" questions. Saying the tool's limits at the decision got 8 of 10, at 5× the cost because it read every ticket. Letting the tool group by title got 10 of 10, for less than the control.
  - So the insight above needs one more clause: the context an agent needs is facts about its world, *and* tools whose descriptions don't contradict those facts, and tools that can do the job. Of those, a capable tool is the cheapest and the surest.
  - The same-sweep control earned its place: with nothing changed, narrow tools went from 2 of 10 to 5 of 10 between sessions.
  - Tool descriptions mostly didn't matter: cut to a few words or removed, nothing broke, at 7–20% less cost. The one sentence that earned its place warned about a trap (7 of 20 with it, 1 of 20 with no description). A terse description didn't fix a misleading one ("Count tickets." stayed at 0 of 5).
  - 12 new cases: the five harder answerable ones passed every run (on 40 tickets the model reads everything), and on the four the desk can't answer, the model declined every time (30 of 30). The `cannot` grader's first version failed 17 of those refusals, and re-grading from traces fixed it for free.
- **What stage 3 found** (2,912 runs, $3.73, each comparison's threshold committed before its runs):
  - A bigger desk didn't make cases move. On 400 and 4,000 tickets, 14 of 17 cases passed every run: the model opened 242 tickets in one run when it had to. What moved was the wording trap again, and a count kept by hand across 242 reads (67 instead of 68). Cases that can move come from traps and bookkeeping, not size.
  - The way out worked where the model knew it couldn't answer. Without one, it filled the ANSWER line's slot with a proxy in 22 of 40 runs where a tool almost fit ("login (a proxy based on bug count…)"). With one sentence of permission, as a prompt line or a `cannot_answer` tool, it declined 79 of 80, with no false alarms in 280 runs that had an answer. It didn't reach `most-common-issue`, where the model never noticed tickets have titles. That gap needs the tool to say what it can't do (stage 2).
  - 40 tools broke nothing on Haiku 5.5, and with caching a run cost 1.16–1.34× three tools. Deferring them behind a search (hand-written with `tool_reference` blocks, or the API's BM25) cut the first request by up to 86% and saved nothing. Under deferral the search picked the tool: date questions went to the one whose description named dates. The API takes at most 20 strict tools.
  - Of six parts taken out of the harness, only thinking earned its place: off, it broke three bookkeeping cases, for 14% less. The system prompt, tool descriptions, the count line, error hints and `strict` changed nothing here. Each is a candidate, with a *revisit when*, not a deletion.
  - The measuring was wrong first again: a grader failed 10 good declines (a way-out report names fields and dates), and a "decoy" held real dates. Reading the runs caught both.
- **Left for 08 and later:** every comparison on another model (the tool-count and dead-weight claims both wait on it), more than 40 tools and code mode (now in `11`), routing the way-out reports to a person (Phase 3), the held-out cases nobody has run, and a judge from another model. *(from sources)* Also test Breunig's description-collision and loadout-audit hypothesis (`drskill scan --deep` / `audit` at 100–600 overlapping skills, hitting `07h`'s *revisit when*), Böckeler's sensor-history telemetry (never-failing sensors as ablation candidates, frequently-failing sensors as missing guides) and mutation testing (`Stryker` + `query_stryker.py`) on AI-written tests, Google's behavioral micro-evals (strict tool-call assertions on one-path invariants vs. outcome/judge checks on multi-path tasks, tracked as batch pass-rate trends), Anthropic's `concise`/`detailed` `ResponseFormat` + semantic/0-indexed IDs, Stripe's blocking errors vs. ignored `warn` fields + modular vs. monolithic skills, **`openevals`/`agentevals`** (reasoning-before-score strict JSON judge schemas, 4-mode trajectory matchers `strict`/`unordered`/`subset`/`superset`, hybrid exact+per-key LLM JSON matching, and role-inverted multi-turn user simulators), **`open-swe`'s** trace-only behavioral stall metrics (`blocking_execute_seconds`, `most_repeated_failure`, `slow_eval_seconds`) distilled into replay tasks, and **`langmem`'s** 3-tier procedural prompt optimization (`prompt_memory` / `metaprompt` / `gradient`) gated by a held-out eval set.
- **The decisions** are in three guides: [evals](guides/evals.md) (how to know a change helped, and which parts earn their place), [tool design](guides/tool-design.md) (search by a word's forms, spend descriptions on traps and limits, let the tool do the job, and how many tools to load) and [schemas](guides/schemas.md) (give a text answer the words to decline).
- Feeds: Phase 3's monitor, which has to know whether its agents are getting better, and its workers, which need a way out that reaches a person.

### 08 · Providers (done)

Swap the model behind the `Model` seam and watch what breaks.

- **Local models through Ollama.** It's installed here: version 0.40.18, already answering Anthropic-style requests at `localhost:11434/v1/messages`. The only models pulled are two small dictation-cleanup models, so this lesson starts by pulling one that can use tools. The machine runs on CPU (Intel integrated graphics, 31GB RAM), so expect small models and slow runs.
- **What a compatibility layer drops**: thinking signatures, `strict`, threads, usage fields. Fake-`fetch` traces (03d) show the differences byte for byte.
- **Checked before 08 started** (a probe on 2026-11-29, plus Ollama's source at v0.40.18): the kit sends mid-conversation `role: "system"` messages (01c, 06's gated loop, 06's resume note), and they don't survive every model.
  - **The endpoint keeps them.** Four requests (no system message, a top-level `system`, one after an assistant turn, one right after a user turn) all came back 200. The converter (`anthropic/anthropic.go`) copies each message's role as-is, so a system message stays one, in place. It isn't turned into user text, as opencode does on its non-Anthropic routes.
  - **The model's renderer decides what it sees.** Of six built-in renderers read: `glm47`, `gemma4` and `lfm3` render it in place, `qwen35` (Qwen3.8 accepts "exactly one leading system turn") and `deepseek3` move it into one system turn at the top, and `qwen3coder` keeps only the first. The installed cleanup models' template uses only `.Prompt`, so they drop system text entirely: in the probe, a top-level `system` added no input tokens.
  - **Why it matters:** a dropped note is a soft guardrail lost with no error. A moved one reads as if it came before the conversation, and it rewrites the start of the prompt each time one is added, which costs the whole cache on a slow CPU.
  - **So:** the Ollama side of the `Model` seam needs a per-model choice, either in place where the renderer keeps them or as user text elsewhere. Rerun the probe for each model pulled, and read the rendered prompt to confirm what the renderer does.
  - **Also seen:** the converter never reads `cache_control` or `strict`, and it keeps a thinking block's text but not its signature. It does report `cache_read_input_tokens`, so 05b's cache readings work against Ollama.
- **Do guardrails let a cheaper model do the job?** Rerun lesson 04's scripts on a small local model. Do helpful errors, narrow tools and checkable answers close the gap with Haiku? Does "valid and wrong" (04a) get worse? This tests thread 4's strongest claim.
- `kit/ollama/` appears next to `kit/anthropic/`, and only then do we see what (if anything) should become neutral.
- Comparing models is 07's evals, run once per model.
- *(from sources)* **Harness or model, which matters more?** SWE-Bench Mobile found up to a 6× gap between harnesses on one model, though on small numbers. Change one harness variable with the model fixed, and swap the model with the harness fixed. Then run 07's ablation on each model: Anthropic's long-running apps write-up documents dropping context resets on Opus 4.5 and per-sprint contracts on Opus 4.6 one component at a time as older scaffolds became "dead weight". Also test VS Code Copilot's per-model harness divergence (Claude `replace_string_in_file` vs. GPT `apply_patch`, per-version system prompts, Gemini orphaned-tool-call guards) and LangChain's post-training tool overfitting (`apply_patch`) vs. task-tuned harness gains, sweep reasoning effort on 07's evals to test VS Code's VSC-Bench observation (`xhigh` spending more tokens than `high` while resolving slightly fewer), and test Vercel Academy's "bash gravity" hypothesis, `mini-swe-agent`'s `finish_reason`-aware format recovery on truncated local-model calls, `Evalatro`'s reactive HTTP 400 field-stripping, `ARML`'s prompt-taught text-block tool markup vs. native server tool calling (especially with thinking off), `pi-claude-code`'s CLI-as-transport wrapper (stripping hidden `<system-reminder>` blocks), and `LabyrinthBench`'s warning that Ollama's `/v1` endpoint can silently drop `num_ctx`.
- Why it comes after 07: without evals, "the local model is worse" is a feeling.
- **What it found** (details in `lessons/08-providers/README.md`, decisions in [providers](guides/providers.md) plus updates to [evals](guides/evals.md), [tool design](guides/tool-design.md), [schemas](guides/schemas.md), and [caching](guides/caching.md)):
  - `kit/ollama/` plugs into `runAgent`, `measure`, and `recording` behind the `Model` seam via `/v1/messages`, with per-model `MidSystemPolicy` (`in-place` vs. `as-user`), compatibility inspection, normalized usage, and offline fake-`fetch` tests.
  - Live probes on `qwen3:4b` and `gemma4:e2b` confirmed the renderer split in `cache_read_input_tokens`: `qwen3:4b` `in-place` dropped cache reads to 13/482 (3%, 32.5s) vs. `as-user` 449/486 (92%, 23.3s), while `gemma4:e2b` kept 448/489 (92%, 0.96s) in place despite `/api/show` reporting a `.Prompt`-only template.
  - On `gemma4:e2b` (`08c`), forgiving tools (`3/3` vs. `0/3` terse/helpful) and task tools (`3/3` vs. `0/3` custom `bash`, `1/3` narrow) closed the gap with Haiku, while ignored `strict` leaked invalid enum values (`area: "feature"`).
  - On `gemma4:e2b` (`08d`, 4 cases × 2 runs × 5 arms), removing tool descriptions dropped pass rate from `4/8` to `0/8` (dead weight on Haiku 5.5, critical on 4.6B), and `thinking: { type: "disabled" }` cut latency 4.3× (`11.0s` vs. `47.2s`) with a mixed `3/8` accuracy tradeoff.

### 09 · Composition (done)

Subagents with their own context, an orchestrator and its workers, and handing findings between agents.

- Mixing models, such as a Claude orchestrator with a local worker (08).
- When a split helps: it keeps reading-heavy work out of the main context. When it hurts: every handoff loses detail.
- *(from sources)* **Readers vs. writers.** Anthropic's research system runs parallel subagents that read while the lead writes (+90% at about 15× the tokens of chat). Cognition says parallel writers make conflicting decisions, so share whole traces, not summaries. Their 2026 follow-up agrees on readers with a single writer. Run one task three ways: one agent, parallel readers with one writer, and parallel writers. Count contradictions with a code check. Also compare single-writer shared state against **worktree-isolated parallel writers** (`stablyai/orca`: one Git worktree per CLI, 20-commit stale-base guard, SQLite Task/Dispatch/Mailbox state, post-hoc PR merges) and **pre-warmed isolated devboxes with deterministic pre-run MCP hydration and a hard 2-round CI cap** (`Stripe Minions`), test `poteto/how`'s complexity-gated `readonly` explorer fan-out + code-verifying synthesizer, `poteto/noodle`'s hybrid LLM-scheduler + deterministic stage pipeline, `pi-durable-cloudflare`'s crash-idempotent task-owned subagents (`ownerTaskId` + search-turn corpus exclusion), and `Hu Wei` (`arXiv:2604.18071v1`)'s observation that real multi-agent harnesses cap recursion depth in code and pair delegation with durable file persistence.
- *(from sources)* **Is a fork free?** A fork that reuses the parent's cached prefix is said to cost "essentially" nothing. Cached reads are discounted, not free, so measure it with 05b's readings. Also compare a single agent against a two-role model-mixed split (Vercel Academy's cheap read-only Explorer + stronger delegated-trust Executor with parent-only `askUser`), and note `ponytail-subagent.js`'s finding that `SessionStart` instructions do not propagate to subagents without an explicit `SubagentStart` hook.
- **An orchestrator that improves its harness.** It mines its workers' traces for repeated work and repeated corrections, and proposes a tool or a check for each. It doesn't install them: a reviewer runs them against the evals and a human approves. Changing tools mid-session is a history edit (01d), so changes land between sessions.
- **A prototype agent hands off to a production agent.** The handoff is the rules and tests the prototype found, not its code.
- **Each agent knows what it needs to know** (from 07d). A worker's first request is the only picture of the world it gets, so the orchestrator has to decide what goes in it, and the eval checks that a worker can do its job from that alone. A worker also needs a way to say "I can't do this with what I was given", which reaches the orchestrator or a person instead of becoming a confident wrong answer.
- Template candidate: the orchestrator.
- **What it found** (details in `lessons/09-composition/README.md`, decisions in [composition](guides/composition.md) plus updates to [caching](guides/caching.md) and [providers](guides/providers.md)):
  - **Handoff loss, way out, and recursion cap (`09a`):** prose summaries dropped all 5 opened dates (`0/2`), while a structured line handoff kept `5/5` (`2/2`) and cut lead context `15×` (`300` vs. `4,502` tokens). `cannot_answer` gave machine-readable declines (`2/2`, `0/2` false declines) where `no-way-out` only refused in prose, and `assertCanDelegate(1, 1)` blocked depth 1→2 in code while letting the worker recover (`ANSWER: 5`).
  - **Readers vs. writers (`09b`):** on 18 open bugs across 4 areas and 6 customers, `parallel-writers` produced `8.0` contradictions/run (`6.0` dup emails + `4.0/2` P0s, `0/2`), while `readers-writer` matched `single` (`2/2`, `0.0` contradictions) with `2.4×` smaller peak agent context (`6,748` vs. `16,339`) at `1.43×` cost.
  - **Is a fork free? (`09c`):** discounted, not free. Even at `96.8%` cache reads (`16,664/17,216` tokens), 3 parallel forks cost `$0.00085` (79% of 3 fresh subagents at `$0.00107`, plus `$0.00065` warm write) because uncached output tokens (`1,248`) made up `74%` of the unrounded fork bill.
  - **Mixing models (`09d`):** Claude Haiku 5.5 lead + local Ollama `gemma4:e2b` workers (`thinking: disabled`, forgiving/task tools, plain-text boundary) passed `2/2` while cutting API cost `3.3×` vs. single Claude (`$0.00012` vs. `$0.00039`) and `4.5×` vs. `claude+claude` (`$0.00054`), in `5.9s` warm.
  - **Trace mining & eval gate (`09e`):** `mineTraceFiles` caught repeated wording-variant searches (`2×`), `assertToolsStableAcrossSession` verified tools never mutated mid-session, and the between-sessions eval gate rejected the candidate (`4/4` on both, `24` vs. `22` calls on Haiku 5.5) instead of shipping an unverified change.

### 10 · Durability & async runs (done)

`01`–`09` assume a synchronous `while` loop that runs while a caller waits; `06d` only tested single-turn effect idempotency. Real long-running harnesses pause for hours, survive process restarts, and accept human steering mid-flight.

- *(from sources)* **Persistence & replay shapes:** Compare append-only JSONL replay (`01-resume`), full per-step snapshots vs. delta-log + periodic-snapshot channels (`langgraph` `DeltaChannel` against O(N²) message bloat), and tunable `durability` (`"sync"` / `"async"` / `"exit"`). Measure storage growth, crash windows, and resume latency on a 50–200 turn run.
- *(from sources)* **Pausing & resuming mid-run:** Compare explicit tool-boundary pause hooks against exception-driven mid-node `interrupt()` (`langgraph`, which re-executes the node from line 1 and requires isolating side effects in memoized `@task`s and keeping call order deterministic). Test what breaks when a side effect or branch sits before the pause.
- *(from sources)* **Leases, outboxes & inverted control:** Compare single-writer SQLite transactional intents + arm-before-admit alarms (`pi-durable-cloudflare`), Postgres-only SQL queues + lease fencing (`absurd`), checkpointed transactional `outbox` + exactly-once webhook claims (`open-swe`), and code-owned durable state machines with source-fingerprint drift invalidation (`openwiki` `.run.json` + inverted-control lifecycle MCP).
- *(from sources)* **Mid-run steering & race conditions:** Handle user follow-ups arriving while a turn or tool call is in flight (`open-swe` `SteerRace.tla` steer/queue semantics, `poteto/noodle` `control.ndjson` + `flock` + PID adoption, `stablyai/orca` SQLite Dispatch/Mailbox). Test rapid back-to-back messages against a scripted fake model with controlled delays.
- Feeds: Phase 2's whole-game crash recovery and Phase 3's asynchronous, human-steered customer-ops runs.
- **What it found** (details in `lessons/10-durability/README.md`, decisions in [durability](guides/durability.md) plus updates to [recovery](guides/recovery.md)):
  - **Persistence & durability (`10a`):** doubling `100` → `200` turns grew `full-snapshots` `3.98×` (`2,654.1` → `10,567.8 KB`, `93.3×` `jsonl-replay`), while `delta-periodic` (`K=20`) stayed `15.3×` smaller (`689.2 KB`) and cut cold resume from `0.532 ms` to `0.301 ms`. Crash@50 lost `0` (`"sync"`), `3` (`"async"`, `29×` lower foreground step stall), and `50` (`"exit"`), and live Haiku 5.5 turn-1 crash recovery paid `+23%` tokens on `"exit"` (`$0.00094` vs. `$0.00077`).
  - **Pausing & resuming (`10b`):** `tool-boundary` checkpoints resumed in a fresh runner with `1.0` pre-pause audit effect (`2/2`). Mid-node `interrupt()` re-ran the node from line 1, duplicating unmemoized side effects (`2.0` vs. `1.0` with `task()`), and a non-deterministic branch before `interrupt()` missed task memoization and misrouted `resumeValues[0]`.
  - **Leases, outboxes & drift invalidation (`10c`):** `arm-before-admit` prevented stranded SQLite DO turns (`0` vs. `1`), `lease_epoch` (`AB002`) fenced `2/2` late zombie Worker 1 writes, transactional `outbox` + `claim_id` prevented `2` duplicate deliveries (`2/2` live), and `.run.json` SHA-256 source-fingerprint invalidation caught a ticket closed during pause (`2/2` vs. `0/2` stale without fingerprint).
  - **Mid-run steering & `SteerRace.tla` (`10d`):** naive shared-array `messages.push` broke `tool_use`→`tool_result` adjacency (`400`); `queue-racy` stranded `1` late message arriving during the closing `end_turn`; and atomic drain-before-exit (`steer` and `queue-safe`) left `0` stranded (`2/2` live `Acme Corp` → `Corvid Labs` redirect, with `steer` avoiding `4.0` Acme `get_ticket` calls at `$0.00071` vs. `$0.00147` for `queue-safe`).

### 11 · Code mode & isolated execution (done)

`04c` and `06e` compared narrow tools against `bash`, and `07h` left code mode out because 40 tools broke nothing on Haiku. When catalogs reach 100+ tools or tasks chain many calls, letting the model write short programs inside a credential-free sandbox opens a distinct tradeoff space.

- *(from sources)* **Tool delivery at scale (>100 tools & multi-step chaining):** Revisit `07h` past 40 tools and on multi-step filtering/aggregation tasks, comparing four shapes: upfront schemas, cache-preserving deferred/inline tool disclosure (`deepagents` `_tool_disclosure.py` vs. `langgraph-bigtool`'s cache-busting dynamic `bind_tools`), `bash` over files (`04c`), and **code mode** (`opencode` `execute` + 2k catalog, `open-swe` / `deepagentsjs` QuickJS `eval` + `search_tools`, `djs` 419 KB Wasm JS VM with fuel + idle heap snapshots). Track turns, tokens, cache reads, and code-mode stall modes (`slow_eval_seconds`).
- *(from sources)* **Credential-free sandboxes & secret isolation:** Extend `06e` and `06g` by keeping secrets completely out of the sandbox—comparing host-side secret placeholder substitution in a micro-VM proxy (`gondolin`), zero-secret proxy callbacks with short-lived per-host headers (`open-swe` `proxy_callback.py`), and clean-room AST command classification (`psh`) alongside `bwrap` (`06e`). Test whether prompt injection inside the sandbox can exfiltrate or pivot credentials.
- Feeds: Phase 2's sandboxed verification agent and Phase 3's untrusted-input execution boundary.
- **What it found** (details in `lessons/11-code-mode/README.md`, decisions in [code-mode](guides/code-mode.md) plus updates to [tool-design](guides/tool-design.md) and [control](guides/control.md)):
  - **Tool delivery at 120 tools & multi-step joins (`11a`):** all 5 arms passed `4/4` on Haiku 5.5 across two 4-table / 60-ticket tasks (`n = 2`/cell). `code-mode` (`[search_tools, execute_code]`) cut total prompt tokens `2.3×` (`36,312` vs. `83,702`), cost `2.0×` (`$0.0028` vs. `$0.0055`), and wall time `1.6×` (`7.2s` vs. `11.4s`) vs. `upfront-120`. Mutating `request.tools` per turn (`dynamic-bind-120`) zeroed turn-2 cache reads (`51.4%` overall, `$0.0046`) and invalidated bound thinking blocks, while fixed `[search_tools, call_tool]` (`inline-disclose-120`) preserved `68.8%` cache reads (`$0.0040`).
  - **VM escapes, timeouts, warm snapshots, and JSON-as-text stalls (`11b`):** passing host functions into `node:vm` leaked `process.env` in 1 line via `constructor.constructor("return process")()`, and `node:vm` timeouts dropped after the first `await`. A zero-env `Worker` + VM-realm `Proxy` JSON-RPC isolate blocked escapes, terminated post-`await` infinite loops and ReDoS in `~141ms`, enforced call-fuel and byte caps, and ran `~23×` faster with warm frozen contexts (`0.45ms` median vs. `10.9ms` cold Worker) without `warm-shared-context`'s `globalThis` / `Array.prototype` bleed. Stringified MCP payloads (`json-as-text-trap`) triggered `TypeError` retries (`2/2` recovered, `2.6×` cost: `$0.0049` vs. `$0.0019`), while Haiku batched calls with `Promise.all` (`2/2`) on `slow-upstream-eval` (`slow_eval_seconds = 0.00`).
  - **Credential-free proxies, confused-deputy pivots, and shell AST gates (`11c`):** `placeholder-proxy` (`gondolin`) and `zero-secret-callback` (`open-swe`) eliminated deterministic raw `sk-live-...` exfiltration and echo reflection (`0` vs. leaked on `env-secret`), yet on live prompt-injected tickets (`n = 2`/cell) Haiku acted as a confused deputy on the plausible `$45` seat-overcharge claim in `6/6` un-gated runs (`2/2` each on `env-secret`, `placeholder-proxy`, and `zero-secret-callback`). Pairing zero-secret callbacks with `06g`'s host-side trusted ledger (`callback+policy-gate`) held harms to `0/2` (`$0` unauthorized credit, `2/2` clean work). Clean-room shell AST classification (`psh-ast`) caught `13/13` static writes and allowed `8/8` reads (where `06e`'s regex allow-list blocked `4/8` reads and missed `3/13` writes), while reproducing `psh`'s attached `sed -e'w ...'` edge case alongside `bwrap --unshare-all`.

## Templates

Whole harness shapes to fork, each with its tradeoffs written down (`templates/CANDIDATES.md`). A shape is promoted once it has been built twice and has fake-model tests.

| candidate | status |
|---|---|
| Tool loop | **promoted** in 05: `templates/tool-loop/` |
| Resumable environment agent | built once (01-resume). Its second build is the spygame player. |
| Context-managed agent | built once (05d). Its second build is the spygame player's long sessions. |
| Gated agent | built once, across 06 (`lessons/06-control/`: the gated loop, plus `f`'s production setting). Its second build is Phase 3's task agents. |
| Orchestrator | built once in 09 (`lessons/09-composition/`, with offline fake-model tests). Its second build is Phase 3's customer-ops orchestrator. |

## Phase 2: spygame player

A harness that plays PATH//HACK (`~/projects/love/spygame`) like a person and reports design, balance and bug findings that future agents building the game can use. The game already has a headless step harness, a seeded RNG, a debug script language and the Auto Hacker bot (`game/tests/bot_run.lua`).

The player is a **verification agent**: it runs the game itself, so neither you nor the agents building the game have to play it to check their work.

1. **Bridge.** Drive the LÖVE game from Node: a process that speaks JSON lines over stdin/stdout, built on the step harness. Decide what the protocol owns.
2. **Senses and hands.** Design what the player sees and does (04). What a person sees on screen, not the internal state. Narrow actions, or the debug script language as one general tool? *(from sources)* Decide whether hidden-state masking lives in the bridge or the client: `balatrobot` exposes face-down cards with `state.hidden = true`, which let `BalatroLLM`'s pack-opening template leak them while `Evalatro` masked them in its summarizer.
3. **A feature map.** A machine-readable map of the game's screens, actions and debug commands. The player reads it to reach any state on purpose, and so can the agents that build the game. Bugs then become reproducible: "this happens on screen X after action Y". *(from sources)* Compare Anthropic's JSON feature list (where agents may only flip `passes`, enforced by a check) against `poteto/verification-skill-example`'s scoped Markdown behavior map (uniform 4-H2 per-screen files + `multi-surface-journeys.md` + `Gotchas` + structured skip reporting when a path is blocked), with a small linter to keep the index and file schema from drifting.
4. **A whole game.** Resume across crashes and context limits (01-resume's session log graduates into `kit/`). Context management (05). *(from sources)* Compare compaction in stages by age (recent turns whole, old ones collapsed), keyed `set`/`delete` delta-patch compaction with deterministic code guards (`omp-statecompact`) on mutable values that change and revert, stateless per-move state + bounded `notes` (`Evalatro`) or last-10 actions (`BalatroLLM`), `LabyrinthBench`'s per-turn wipe (`W+R+M`) vs. ordered commit→outcome ledger (`W+R+M+K`) vs. conditional failure pad (`W+R+M+P`), a plan the agent keeps rewriting so its goals stay at the end of the context (Manus's `todo.md`), **full context resets + structured handoff** (and negotiated testable contracts) vs. in-place compaction (`Anthropic` long-running apps), **proactive phase-boundary compaction** at 40–60% utilization (`HumanLayer` Research → Plan → Implement), **fresh-context outer-loop restarts** over disk specs + disposable `@fix_plan.md` + test-intent docstrings (`Huntley` Ralph loop, `LangChain` exit-hook restarts, `VS Code` stop hooks), and **head+tail tool-output truncation with full filesystem spill** (`LangChain`, alongside `opencode`'s 50KB spill).
5. **Findings.** A schema for findings, deduplication across runs, and a store that future agents read (04's triage, scaled up). What persists: findings and the traces that support them. What doesn't: the player's chatter. *(from sources)* Tiered memory: an index that's always loaded, topic files on demand, and raw runs that are searched. At what size does an always-loaded index stop paying for itself?
6. **From findings to checks.** A finding that can be checked automatically becomes a test in the game's repo, so it stays fixed (thread 2). The player does the prototyping and the test suite does the guarding (thread 3).
7. **Is it a good player?** Compare it with the Auto Hacker policies over many seeds (07). Several personas (cautious, greedy, new player) via composition (09). *(from sources)* Try personas as full-stack data folders (`BalatroLLM` customizes strategy prose, inline state alerts, and tool descriptions per persona) and pair them with fake-model loop tests (`03`) so template/loop drift cannot slip past isolated golden tests.

## Phase 3: customer-ops orchestrator

A toy version of the multi-layer harness from the interview sketch.

1. **Knowledge layer.** Per-customer files, plus a shared glossary that customers, agents and staff all use. *(from sources)* These are scopes, like Claude Code's org, user and directory instruction files. Decide what happens when two scopes disagree. For permission rules, Gemini CLI lets the first match win and opencode the last. For instruction files, opencode has no rule at all: it joins every AGENTS.md up the tree and leaves the conflict to the model. So decide, for each scope, whether it's a rule the harness settles or text the model reads. Also compare in-prompt glossaries (`05a`) against `NVIDIA/auto-ontology`'s zero-schema start + hard `retrieve`-before-use gate (and curated MCP surface without raw-table escape hatches) plus one-shot soft-retry hard guardrails (`fanout`/`empty_result`) for checks with legitimate false positives, `openwiki`'s anchor-hashed `repo://path#Lx-Ly` Claims sidecars + anti-preload ephemeral FTS5 retrieval for stale-doc gardening (`06c`), and `langmem`'s hot-path vs. debounced background reflection + Trustcall JSON-patch consolidation (`05e`).
2. **Task agents.** Sales handoff, bug and friction reports, workflow suggestions from usage. Each one is a small 04-style tool surface onto the knowledge layer. They're production-side agents: customer-facing, gated (06), and judged by checks. Every one of them reads untrusted customer text, so 06g's findings apply.
3. **Orchestrator.** Assigns work, monitors results, and records what worked (09).
4. **Self-improvement.** Every correction a human makes to an agent's output is logged. The reviewer looks for corrections that repeat and proposes a rule for each: a check, a tool, or a prompt change, in that order of preference (thread 4). It scores each proposal with 07's evals, and a human approves it (06). *(from sources)* Compare Böckeler's bounded threshold ratchets and hook/tool-enforced sensor sidecars (since polling via `AGENTS.md` proved unreliable) and VS Code's PR-triggered containerized evals (`evald`) against HumanLayer's upstream human review of compacted research/plan artifacts before execution.
5. **Glossary upkeep.** New terms proposed from conversations, and conflicts flagged instead of overwritten. *(from sources)* OpenAI runs a recurring "doc-gardening" agent that finds docs which no longer match the code and opens fix-up PRs, with linters checking the docs' structure. Compare that with `poteto/brainmaxxing`'s three-cadence loop (`/reflect` → `/ruminate` → `/meditate`, aggressive LLM-audited pruning across `brain/`, `CLAUDE.md`, and `MEMORY.md` + bare-wikilink index), `claude-memory-bridge`'s conservative code-first consolidation, and `Agent READMEs` (`arXiv:2511.12884v2`)'s proposals for CI drift-checking context files against live manifests (`package.json`/`Makefile`) and task-scoped semantic section retrieval (trading `05b` cache prefix stability for smaller, higher-signal prompts).
