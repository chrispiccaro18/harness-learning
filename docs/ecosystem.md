# Ecosystem loop: draft spec and roadmap

**Status: draft.** This isn't final until the to-dos in
[Before this spec is final](#before-this-spec-is-final) are worked through.
It started on 2026-12-01 as a brainstorm drafted with Gemini, then reviewed
against the repo. Nothing here is built unless it links to code that exists.
Decisions made so far are recorded in that section, with their dates.

Numbers quoted below come from the guides and lesson READMEs, which give the
setup. Most of them are 2–10 runs on one model.

## Why

This repo started as a course, and it has become a lab that agents run.
Agents write the lessons, run the sweeps and draft the guides. Your job is to
catch up in human time: build a decent baseline of where harness engineering
is, keep it current while models and APIs move, and use it to build harnesses
for real work.

The loop has four parts:

```
  outside world: repos, papers,
  posts, models, APIs, prices
         │
         ▼
  ┌─────────────┐              ┌─────────────┐              ┌─────────────┐
  │ Observatory │ ───────────▶ │     Lab     │ ───────────▶ │   Builder   │
  │ watch/      │  hypotheses  │ lessons/    │  decisions,  │ by hand,    │
  │ sources.md  │              │ evals/      │  evidence    │ for now     │
  └─────────────┘              │ guides/     │              └──────┬──────┘
         ▲                     └─────────────┘                     │ fork +
         │                                                         │ decision log
         │                                                         ▼
         │                                                  ┌─────────────┐
         └─── harness findings, counters ───────────────────│ Field       │
                                                            │ harnesses   │
                                                            │ spygame,    │
                                                            │ customer-ops│
                                                            └─────────────┘
```

- **Observatory:** watches outside harnesses and sources, and the harnesses
  this repo built, and turns what it sees into hypotheses.
- **Lab:** tests hypotheses by running options side by side, and writes the
  tradeoffs into guides.
- **Builder:** takes a situation, picks options whose tradeoffs fit it, and
  builds a harness with monitoring in it.
- **Field harnesses:** do real work, and report back what went wrong with the
  harness, separately from what they found in their domain.

You sit at the arrows: what enters the lab's queue, what a guide recommends,
and what changes in a harness people use all pass through you
([Where you sit](#where-you-sit)).

Customer-ops' step 4 ([field/customer-ops.md](field/customer-ops.md)) is
this same loop inside one harness:
human corrections become proposed rules, evals score them, and a person
approves them. This spec is that loop across harnesses. Whatever Phase 3 builds
for its reviewer is a candidate mechanism here, and the other way round.

## What already exists

Most of the loop exists in some form. What's missing is mostly the
connections between the parts.

| part | in the repo today | missing |
|---|---|---|
| Observatory | `watch/`: watchlist, per-repo memory, `patterns.md`, the `decisions.jsonl` ledger, handoff packets, and `npm run watch:meta`'s cross-repo picks. `docs/sources.md`: outside claims with their kind of evidence and a *revisit when* | findings from the field harnesses as an input; drift checks for new models, APIs and prices; one queue |
| Lab | lessons 01–09, `evals/`, `envs/desk/`, 11 guides in `docs/guides/`, and [lab.md](lab.md): what's been run and what's open, by category | a strength convention a reader (or later the Builder) can check; a way to re-run a guide's evidence on a new model |
| Builder | `templates/tool-loop/`, 4 candidates in `templates/CANDIDATES.md`, `npm run new -- x --from <template>` writing the template and commit into the fork's README | everything that chooses. Today you and an agent read the guides and choose |
| Field | `envs/spygame/`: bridge, Player, and an LLM Monitor that tags findings `game_bug`, `ux_mismatch`, `perception_error`, `harness_error` or `observation`. Customer-ops isn't started | a record of which decisions a harness used; a path from its harness findings back to the lab |

## Threads

Four ideas run through the lab and everything built from it. They moved here
from the syllabus on 2026-12-01 and keep their numbers, since lessons, notes
and guides cite them as "thread N".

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

## Ground rules

These apply the threads to the loop itself.

1. **One repo until seams show.** Schemas, boundaries and any repo split come
   from where the monorepo strains, not from a design up front.
   See [Seams](#seams).
2. **Build by hand twice, then extract.** This is the kit and template rule,
   applied to the Builder. The spygame player is the first harness built from
   the lab's guides, and customer-ops is the second. The Builder is extracted
   from what those two builds did.
3. **Claims carry their evidence.** Agents run this lab, and agents
   overclaim. The first draft of this spec listed an untested source figure
   among its facts. Every number in a guide links a run and says the model,
   the date and how many runs. Words like "done", "settled", "proved" and
   "refuted" stay out. A status and a *revisit when* go in. A source's claim
   stays a claim until a run here backs it.
4. **People gate what persists.** Agents can open and run hypotheses within
   the queue's limits. A person accepts what becomes durable: a guide's
   recommendation, an upgrade to a harness in use, a sunset.
5. **No harness changes itself mid-session.** Changes land between sessions,
   after fake-model tests and an eval gate (`09e`).
6. **Prefer code to prose.** Fix a problem with a tool, a harness step or a
   check before reaching for a prompt line (threads 2 and 4).
7. **Take away as well as add.** When the model changes, or a rule hasn't
   fired in a long time, run an ablation (`07i`) before adding anything. On
   Haiku 5.5 the system prompt, descriptions and error hints changed nothing
   on 36 cases (`07i`). On `gemma4:e2b`, removing tool descriptions dropped it
   from 4/8 to 0/8 (`08d`, 4 cases × 2 runs). Whether a part is dead weight
   depends on the model.
8. **A proposal states what it expects before it runs, and a win runs again
   before it's kept.** Borrowed from
   [OpenRSI](sources.md#alexwortega-openrsi), whose loop mostly confirmed its
   starting scaffold. It's untested here.

## Where you sit

The lab's throughput is set by your reading time and the API bill, not by
how many hypotheses the Observatory can produce.

| step | who does it now | could be automated when |
|---|---|---|
| Watch repos and sources, write handoffs | agents (`npm run watch`, `watch:meta`) | already is. You read the meta digest |
| Accept a hypothesis into the lab's queue | agents, within the queue's limits. You review the weekly log | already is. The limits are the control: tighten them if the log shows waste |
| Design and run a sweep | agents, for hypotheses in the queue | canary sweeps could start on a new model by themselves |
| Change a guide's recommendation | an agent drafts, you review the diff | a check can catch missing evidence links. The judgment stays with you |
| Pick options for a new harness | you and an agent, reading the guides | Builder v0 prints picks and gaps. You still choose |
| Upgrade a harness in use | a PR you approve | stays a PR |
| Sunset an option | you | stays with you |

To catch up, you read one page a week: [`docs/changes.md`](changes.md).
Agents log there what the queue opened, ran and dropped, what each
hypothesis spent, and every guide or source status that moved, each with its
run and diff. Guide changes still come to you as diffs to review.

## What flows between the parts

Each flow below lists what exists today, the next step, and the signal that
would turn it into a schema. Until that signal shows, the format stays
whatever the two sides already use.

### Lab → Builder: decisions and their evidence

- **Today:** prose guides, each with quick answers and links to runs.
- **Next:**
  - Each field harness keeps a **decision log**: one entry per choice, naming
    the guide and run it came from, and whether the harness's situation is
    inside what that run tested.
  - The guides gain a **strength convention**: how many runs, sessions and
    models stand behind each recommendation.
- **Becomes a schema when** two harnesses have decision logs and a tool
  (Builder v0) needs to read them. The fields both logs used become the
  decision card. Not before.
- **Options for the card, for later:**

  | option | wins when | costs |
  |---|---|---|
  | JSON card next to each prose guide | picks must be the same every time, and checkable | must be kept in step with the prose (a test can check links, not meaning) |
  | prose guides read by an agent | the situation is fuzzy and nothing must be checked | nothing to maintain, and a different answer on each run |
  | code filters on the cards, an agent fills the domain gaps | structure must be fixed (gates, `cannot_answer`, idempotency keys) and domain wiring is tedious | two steps to maintain |

- **The gap list is the most valuable output.** It says where a harness's
  situation goes beyond what the lab tested: more tools than `07h`'s 40,
  longer sessions than `05d`, a model the guides never ran. Each gap is a
  hypothesis.

### Builder → Field: what a harness was built from

- **Today:** `npm run new -- x --from <template>` writes the template's name
  and commit into the fork's README.
- **Next:** add the decision log, and hashes of the kit files the fork
  depends on, so a later fix to the kit or template can be compared against
  the fork (`templates/CANDIDATES.md`, rule 5).
- **Copy or import the kit?** Importing means a fix reaches every harness,
  and so does a break. Copying means the harness owns its code and upgrades
  by diff. Inside one repo, importing costs nothing. The choice matters once a
  harness leaves the repo.

### Field → Observatory: three kinds of signal

1. **Domain findings**, which are the harness's product: a game bug, a UX
   problem, a customer issue. They go to the domain's own store (Phase 2 step
   5), not to the lab.
2. **Harness findings**, which feed the lab: the harness went wrong or
   surprised you, not the domain. The spygame Monitor tags these
   `perception_error` and `harness_error`. For example, Haiku 5.5 and Opus 5.5
   each called the optional `what_happened` tool 0 times (seed 42, one run
   each, `envs/spygame/README.md`). That's a lab question about optional
   inspection tools, found in the field.
3. **Counters:** turns, tokens, cache reads, cost, stop reasons, tool errors,
   gate denials, human corrections.

Counters can be emitted or derived:

| option | wins when | costs |
|---|---|---|
| derive them from traces with code | traces are kept | needs the raw traces, which hold customer text. In return, a counter added later can be computed over old runs, and there's one source of truth |
| emit a summary at the end of each run | raw traces can't be kept or moved | a counter added later starts from that day, and the summary and the trace can disagree |

Start by deriving. A trace holds every request and response, so usage, stop
reasons and tool results are in it. Some counters probably aren't, such as
human corrections. For customer data, derive locally and export only the
summary. The summary is the privacy boundary. Customer-ops will use toy data
shaped like real data (decided 2026-12-01), with this boundary built as if
the data were real.

### Observatory → Lab: hypotheses

- **Today:** watch handoff packets and `watch:meta`'s top picks, the open
  *revisit when* lines in `docs/sources.md`, and `watch/decisions.jsonl` for
  what happened to each finding.
- **Next:** harness findings from the field join the same stream, in one
  queue that agents fill and run within these limits (decided 2026-12-01):
  - at most 3 hypotheses open at once
  - up to $10 of API spend each, with a control in the same sweep as every
    arm
  - dropped after 14 days untouched, or when testing what would falsify it
    would cost more than its budget
- **Each hypothesis carries:** where it came from, the claim, the expected
  effect and what would falsify it, the arms and the control, a cost
  estimate, and the guide it could change.
- **Becomes a schema when** the queue holds items from at least two kinds of
  source (watch and field) and their formats clash.

## What shifts underneath

A guide's recommendation holds for a model, an API, a price list and a
domain at one point in time. These are the things that move.

| what shifts | seen here | how to notice | what it reopens |
|---|---|---|---|
| models: capability and post-training habits | `07i` and `08d` above: the same harness parts were dead weight on one model and load-bearing on another | a new model ID; canary re-runs | ablations, prompt and description guidance, tool design |
| server-side features and limits | the API takes at most 20 strict tools (`07h`); server compaction and tool search moved jobs below the API | API changelog, SDK version, beta headers | `dependency-layers.md`, long sessions, tool count |
| drift between sessions with nothing changed | narrow tools went from 2/10 to 5/10 between sessions (`07e`) | a control in the same sweep, never an old baseline | any guide built on comparisons across sessions |
| prices and their ratios | Haiku's 100K long-prompt tier; output tokens were 74% of a cached-prefix fork's bill at 96.8% cache reads (`09c`, 3 runs) | the pricing page; cost in canary runs | caching, composition, mixed models |
| local runtimes | an Ollama renderer keeps a mid-conversation system turn in place (`gemma4:e2b`) or hoists it (`qwen3:4b`), which decides cache hits (`08a`) | Ollama version, model template changes | providers |
| tool ecosystems | 40 tools broke nothing on Haiku 5.5 (`07h`); MCP catalogs and code mode go past that (lesson 11, not run) | tool count in a harness's decision log | tool design, lesson 11 |
| the domain | one stale sentence in the prompt (`06c`); words drifting from the glossary | field findings, `cannot_answer` reasons | vocabulary, memory, control |
| attacks, and how people approve | `06g`'s injection runs. "People approve 93% of prompts" is Anthropic's figure, untested here | approvals per task, from field counters | control |
| evals going stale | 16 of 17 dev cases passed every run (`07b`) | pass rates near 100% on held-out cases | evals |
| forks drifting from templates | `templates/CANDIDATES.md` rule 5 | fork record against template and kit hashes | templates |
| models being retired | not yet | provider deprecation notices | which evidence can be re-run. Golden traces keep grading reproducible, not the model's behavior |
| the instruments | watch triage runs on Haiku; the spygame Monitor is an LLM | the instrument's own eval (`npm run watch:eval`); spot checks | every finding that instrument produced |
| the agents writing this repo | Claude Code and Gemini both write here (`AGENTS.md` includes `CLAUDE.md`) | review diffs for claims without evidence | guides, sources, this spec |
| your attention and budget | the repo is a week old and `watch/decisions.jsonl` has 2 entries | the queue's size | how much the loop can test |

### Noticing drift: rules and canaries

| option | wins when | costs |
|---|---|---|
| **rules** code can check: a harness's tool count passes the most a run tested, sessions pass 100K tokens, a price ratio changes, the model ID changes | the trigger is a number or an ID | cheap, but "the model changed" reopens almost every guide |
| **canaries:** a few lab scripts re-run on each new model with a control in the same sweep, reopening a guide only when its canary moves more than the noise floor (07's permutation test) | you need to know whether it changed, not whether it might have | costs real API money on every new model |

Start both small: rules for tool count, context size and model ID, and three
or four canaries (to-do).

## How you'd know the loop helps

- **For each field harness:** a fixed held-out eval and the cost per run,
  tracked across versions. The loop never writes to that held-out set,
  though it can add to the dev set.
- **For the lab:** how often a pick from the guides held up in a field
  harness and how often it was revised, and how often a canary reopened a
  guide that then changed.
- **The warning from OpenRSI:** a loop may mostly confirm where it started.
  If that's measured, it's a fine result: it means the baseline was good.

## Seams

A seam is a place where the one-repo layout strains. Log each one when it
shows, with the date and what strained. Signals:

- the same data passed between two parts in two ad-hoc formats
- a boundary rule that needs an exception (like the import checks in
  `kit/kit.test.ts`)
- one part wanting a different cadence (watch on a cron) or different
  visibility (a private harness, customer data)
- a field harness that belongs in its own repo, next to what it works on, but
  would have to pull in the whole lab
- a format that two parts both edit

A seam leads first to a schema or a boundary check inside the repo. A repo
split follows only when the seam is about visibility or ownership. The most
likely first split is a public lab vs. a private harness. With customer-ops
on toy data, that isn't expected soon.

### Seam log

| date | seam | what strained | what we did |
|---|---|---|---|
| | | | |

## Other ways to run the loop

This spec describes a tradeoff map that people curate with agents' help.
Other approaches disagree with it:

- **Automated search over harness designs:** ADAS (Meta Agent Search), the
  Darwin Gödel Machine, and GEPA- or DSPy-style prompt optimization. They
  search designs against a benchmark instead of mapping tradeoffs, and claim
  search finds designs people don't. The weak spot to test is that they need
  a fixed eval, and ours saturated (`07b`). They aren't in `docs/sources.md`
  yet.
- **[OpenRSI](sources.md#alexwortega-openrsi):** an outer agent rewrites the
  inner agent's scaffold, and keeps a rewrite only if a private score
  improves. Its rewrites plateaued at the starting scaffold.
- **A framework instead of forks:** every harness imports one runtime and
  writes a config, so an upgrade reaches all of them at once.
  `templates/CANDIDATES.md` argues against it here ("an option for every
  structural variation turns the kit into a framework"). It wins when many
  harnesses need the same fix fast.

## Roadmap

There are no dates. Each stage says what moves it on.

**Stage 0: tighten what exists.**
- A decision log for the spygame player, written after the fact from what it
  already chose.
- A strength convention in the guides, plus a check that every number in a
  guide's evidence links a run.
- The fork record from `npm run new` gains kit file hashes.
- Start the seam log and the weekly log (`docs/changes.md`).
- The lab's map ([lab.md](lab.md)) replaces the syllabus, the field
  harnesses' plans move to `field/`, and the queue
  ([queue.jsonl](queue.jsonl)) starts with one writer.
- The queue keeper's first runs happen by hand. Write its skill after them.
- *Moves on when* spygame's decision log exists and two guides use the
  strength convention.

**Stage 1: the second harness, by hand.**
- Customer-ops, built from the gated-agent and orchestrator candidates
  (Phase 3), with its own decision log.
- The code that derives counters from traces, written when both harnesses
  need it.
- Harness findings from both harnesses land beside the watch handoffs.
- *Moves on when* two decision logs exist and both harnesses report counters.

**Stage 2: extract.**
- A decision card schema built from the fields both logs used.
- Builder v0: given a situation, print the picks, their evidence and
  strength, and the gaps. No scaffolding yet.
- The canary suite and drift rules.
- One hypothesis queue, with limits.
- *Moves on when* a gap from Builder v0 has led to a lab run.

**Stage 3: scaffold and close the loop.**
- The Builder scaffolds a fork: template, kit files, decision log,
  fake-model tests, counters.
- Upgrades to harnesses in use go through PRs with the eval gate.
- Split the repo only if the seam log calls for it.

Lessons 10 and 11 come in when a harness needs them (the spygame player's
whole-game runs need durability, and a big tool catalog needs lesson 11),
not as a gate on everything else.

## Before this spec is final

### Decisions for you

- [x] **The repo's stated purpose** (2026-12-01): reframe both. `CLAUDE.md`
  and the README now call this a lab that agents run, where a person catches
  up by reading and checking what they find. Agents optimize for "runnable,
  small, and easy to check".
- [x] **The gates** (2026-12-01): agents fill the queue and run what's in
  it, within its limits. You review the weekly log, every guide change, and
  every upgrade to a harness in use.
- [x] **Queue limits** (2026-12-01): 3 open at once, $10 each, a control in
  the same sweep, dropped after 14 days untouched or when testing what would
  falsify it costs more than its budget.
- [x] **Customer-ops data** (2026-12-01): toy data shaped like real data,
  with the privacy boundary built as if it were real. Revisit when a job or
  project brings real data.
- [x] **What you read to catch up** (2026-12-01): a weekly log,
  [`docs/changes.md`](changes.md).
- [x] **This spec and the syllabus** (2026-12-01): the syllabus became
  [lab.md](lab.md), a map of the lab's categories, and this spec is the
  zoomed-out vision.
  - Categories follow the guides. Each one lists what's been run and what's
    open.
  - Lesson IDs stay as run IDs. A more formal scheme can come later, when a
    seam asks for one.
  - The Templates section was dropped, since `templates/CANDIDATES.md` has it.
  - Phases 2 and 3 moved to [field/spygame.md](field/spygame.md) and
    [field/customer-ops.md](field/customer-ops.md).
  - The four threads moved here, beside the ground rules.
  - The two Gemini skills that wrote to the syllabus now write to `lab.md`.
- [x] **Where the queue lives** (2026-12-01): its own local file,
  [queue.jsonl](queue.jsonl). The queue keeper is the only writer, and any
  agent can read it ([lab.md](lab.md#the-queue)).

### Investigations an agent can run

- [ ] **Spygame's decision log.** Write it from what the player already
  chose (surface, visibility arm, Monitor cadence, caching, model), naming the
  guide or run behind each choice and whether spygame's situation is inside
  what that run tested. Note which fields it needed.
- [ ] **Evidence strength audit.** List each guide's recommendations with
  their runs, sessions and models. Flag the ones resting on 3 runs or fewer
  or on one session. Draft a strength scale from what turns up, and try it on
  two guides.
- [ ] **The spygame Monitor's findings by category so far.** Is the
  `harness_error` and `perception_error` stream big enough to feed the lab?
- [ ] **Counters a trace can't give.** Human corrections and gate decisions
  are likely candidates. Does the trace format need a field or a sidecar file?
- [ ] **Canaries.** Pick three or four. Candidates: `07i` (ablation), `07h`
  (tool count), `09c` (fork cost), `06a` (`afterDeny`). Cost one sweep on
  Haiku 5.5 with a control, and write down the rule for reopening a guide.
- [ ] **Counterweight sources.** Read ADAS, the Darwin Gödel Machine and
  GEPA, and add each to `docs/sources.md` as a claim to test. Decide whether
  one becomes a lab question, such as an optimizer against a guide's pick on
  one decision.
- [ ] **Re-runnable evidence.** Which guide evidence has golden traces (it
  can be re-graded), and which of the models it relies on have retirement
  dates?
- [ ] **The original brainstorm.** Re-read the Gemini draft
  (`~/.gemini/antigravity/brain/6083c651-630c-42f6-9513-56d0d059a95a/ecosystem_spec_roadmap.md`)
  for anything this spec dropped that should come back.

- [ ] **A check over the queue.** Once `queue.jsonl` holds entries, add a
  `node:test` check for its format and limits (open count, spend, age), so
  the limits are hard guardrails rather than prose (thread 4).
- [ ] **The keeper's skill.** Write it after the first keeper runs by hand,
  from what they actually did.

### Reconciling

- [ ] Line up Stages 0–1 with spygame's steps 5–6 and customer-ops' step 4,
  so work on findings and self-improvement isn't planned twice.
- [ ] Once the decisions above are made, drop "draft" from this spec's title
  and from its link in the README.
