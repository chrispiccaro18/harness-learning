# Ecosystem loop: spec and roadmap

**Status: active** (finalized 2026-12-09; all pre-final decisions, investigations,
and reconciliations in [Spec completion record](#before-this-spec-is-final) are
checked off). It started on 2026-12-01 as a brainstorm drafted with Gemini, then
reviewed against the repo. Nothing here is built unless it links to code that
exists. Decisions made so far are recorded in that section, with their dates.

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

Customer-ops' step 4 ([field/customer-ops.md](../field/customer-ops/PLAN.md)) is
this same loop inside one harness:
human corrections become proposed rules, evals score them, and a person
approves them. This spec is that loop across harnesses. Whatever Phase 3 builds
for its reviewer is a candidate mechanism here, and the other way round.

## What already exists

Most of the loop exists in some form. What's missing is mostly the
connections between the parts.

| part | in the repo today | missing |
|---|---|---|
| Observatory | `watch/`: watchlist (11 repos), per-repo memory, `patterns.md`, `decisions.jsonl`, handoff packets, and `npm run watch:meta` (Top-3 Track B picks), automated twice weekly on `spain` (`observatory-watch.timer`, [docs/observatory.md](observatory.md)) with Haiku vs. local Ollama shadow triage. `scripts/observatory/drift.ts` (deterministic Ollama digest parity, SDK/model drift, `*Revisit when*` & decision-gap inventory) and `scripts/observatory/counters.ts` (privacy-safe trace counters + unqueued field claims), all surfaced in the Private Tasting Room (`:8443`). `docs/sources.md`: outside claims with evidence and `*Revisit when*` | `spygame` Monitor findings flowing into Observatory; canary suite for new models; counterweight sources (ADAS, DGM, GEPA) in `docs/sources.md` |
| Lab | lessons 01–11, `evals/`, `envs/desk/`, 13 guides in `docs/guides/` with `[strength: …]` tags checked by `docs/guides/guides.test.ts`, [lab.md](lab.md), the queue ([queue.jsonl](queue.jsonl)), `experiments/`, and the automated local-GPU hub (`rioja` on `spain` with budget proxy, NUT UPS preflight, parameterized templates in `docs/sweep-candidates.json`, `rioja-close-done.timer` auto-opening Stage 4 Closing PRs with Summary & Takeaway reports, 4-tab Private Tasting Room `:8443`, and public `gh-pages` snapshot) | a canary suite to re-run a guide's evidence on a new model; additional sweep templates beyond `mixed-model-sweep` |
| Builder | `templates/tool-loop/`, the candidates in `templates/CANDIDATES.md`, `npm run new -- x --from <template>` writing the template, commit, and transitive `kit/` file SHA-256 hashes into the fork's README (`scripts/new.ts`). Customer-ops is the second build of the gated-agent and orchestrator candidates. It moved `gated.ts` (from lesson 06), `subagent.ts` (from lesson 09) and the unscoped half of `glossary.ts` (from lesson 05) into the kit. The scoped half (`lookupScoped`, `resolveScoped`, `detectScopeCollisions`, `checkProposal`) was first written in the kit, with customer-ops as its only user, so it moved to `envs/customer-ops/`, with `describeTerm`, whose prompt wording lesson 05 never measured (decided 2026-12-02 in PR #37, done in step 1b of the walls plan) | Decision Card schema + Builder v0 (everything that chooses; today you and an agent read the guides and choose) |
| Field | `field/spygame/`: a Player, an LLM Monitor that tags findings `game_bug`, `ux_mismatch`, `perception_error`, `harness_error` or `observation`, and [`DECISIONS.md`](../field/spygame/DECISIONS.md). `field/customer-ops/`: five layers running end to end, [`DECISIONS.md`](../field/customer-ops/DECISIONS.md), `versions.jsonl`, an eval with 5 held-out cases, a reviewer that turns repeated human corrections into proposed checks, Slice 1–3 comparisons, and privacy-safe trace-derived counters (`scripts/observatory/counters.ts`) | `spygame` version stamps (`versions.jsonl`) and trace counter wiring; `customer-ops` reviewer auto-writing `versions.jsonl` and committing installed patches out of `state/` |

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
   applied to the Builder. The spygame player and customer-ops are the two
   harnesses built by hand from the lab's guides. The Builder is extracted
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
| Change a harness's code | a PR you approve | stays a PR |
| Install a check, tool or glossary entry a harness's own reviewer proposed | its eval gate plus a person (customer-ops' `HumanReviewer`). It makes a new version, logged with its claim ([Changes made in the field](#changes-made-in-the-field)) | stays with a person. The version log is how the lab sees it |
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
   each, `field/spygame/README.md`). That's a lab question about optional
   inspection tools, found in the field. Customer-ops found three by reading
   its traces: a cache write paid once per specialist role, retried searches
   on a bare "0 found", and a check that missed a negation. Each is now an
   open item or a Run line in [lab.md](lab.md). Not every harness finding
   becomes a lab question, but every change it leads to is recorded (see
   [Changes made in the field](#changes-made-in-the-field)).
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

### Changes made in the field

A field harness changes between the lab's runs, and most of those changes
don't come from the lab. Customer-ops' reviewer installs a check after people
correct the same thing twice, its gardener merges glossary terms, and a
person fixes a prompt. Each one changes the harness that produced the data
the loop reads, so pooling data across it mixes two harnesses, and a fix can
hide a failure the lab never sees.

A fix starts two loops (decided 2026-12-02):

1. **Fast and local: the fix is a new version.** The old version stops being
   used for that work but isn't deleted, so it can be rerun. Every trace
   carries its version's stamp, and the version records how it came about:
   `built`, `field-fix`, `lab-upgrade`, or `upstream` when the kit or the
   domain changed under it for some other reason. Data from a field-fix
   version is its own group, never pooled with its parent's.
2. **Slow and general: the fix writes down its claim.** What the fix
   suggests about harnesses in general, or "domain only". The queue keeper
   reads the claims weekly and opens a queue item when a claim goes against
   a guide's pick or the same fix shows up in a second harness.

The first loop acts on thin evidence, usually the harness's own eval at one
run per case ("seen in k of n"), which is fine for a local change that can
be rolled back. The second confirms at 10 runs per arm before a guide
changes. The retired version and its replacement are a ready-made comparison
for it: rerun both in one sweep.

**What's built (customer-ops, 2026-12-02):**
- `field/customer-ops/version.ts` stamps every trace with a version id. The
  id covers the code `run.ts` reaches through imports (the harness, its
  domain and the kit files it uses), the installed patches, and the global
  glossary and policy versions. The model isn't in the id: each request
  already records it, so runs split by version and model.
- `field/customer-ops/versions.jsonl`, written by hand for now: one line per
  version, with its parent, origin, what changed and why, the eval it was
  checked against, and its claim. A test checks the format and that every
  parent comes before its child.
- **The gate on measured runs** (decided 2026-12-02). `run.ts --eval` and
  `compare-knowledge.ts` refuse to start on a version with no line in the
  log, and print the line to fill in. There's no override. Other runs only
  say the version is unlogged. Editing stays free, including kit edits made
  for a lesson. Whoever measures next writes the line, as `upstream` if the
  change came from elsewhere. That's the person about to produce numbers
  someone will compare, so they're the one who can say what changed.
  Gating every edit with a test was the alternative: it would charge lesson
  agents for customer-ops' bookkeeping, and the stamp already keeps data
  apart without the log.
- **Where each kind of gate goes** (decided 2026-12-02). Block the measured
  run where results carry a version stamp, and block the edit where they
  don't. Field harnesses stamp every trace, so their edits stay free and
  their measured runs are gated, as above. Lesson runs carry no stamp, so
  the only way to keep text tied to a lesson's runs is to check the text.
  The walls plan (PR #37, W7) does that for the kit: model-visible text that
  moved into the kit from a lesson has to match the lesson's copy, unless
  it names the run that measured the new text. That check can give way to
  a measured-run gate once lesson results carry a stamp.
  - The case that raised it: the kit's `cannot_answer` is the kit's only
    model-visible text, and only customer-ops uses it. Its text already
    differed from lesson 09's copy when it moved into the kit (`b87ebc8`),
    and `94bb891` rewrote it for customer-ops. 07g and 09a each measured
    their own copy, so their results stand. Customer-ops cites them for text
    neither run tested, and its version line for `94bb891`
    (`db96cc829640`) doesn't mention the rewrite. The open item is in
    [its plan](../field/customer-ops/PLAN.md#open).

**Not built yet:** the reviewer writing its own line when it installs a
patch, and moving installed patches out of `state/` (which git ignores) into
the committed log. Write those after a few more lines by hand show which
fields matter. One version history per harness for now: a line can name the
use case a fix targets, and the history splits only when two use cases need
different versions at once.

### Observatory → Lab: hypotheses

- **Today:** watch handoff packets and `watch:meta`'s top picks, the open
  *revisit when* lines in `docs/sources.md`, and `watch/decisions.jsonl` for
  what happened to each finding. The loop has run twice by hand, before the
  queue existed:
  - **watch:** openclaw's PR `#210125` became a brief, an experiment in
    `experiments/` and changes to two guides, `sources.md` and
    `CANDIDATES.md` (`q-001`).
  - **field:** customer-ops' Slice 1 compared four knowledge designs and
    changed the vocabulary guide (`q-002`).
- **Next:** both kinds go through one queue that agents fill and run within
  these limits (decided 2026-12-01):
  - at most 3 hypotheses open at once
  - up to $10 of API spend each, with a control in the same sweep as every
    arm
  - dropped after 14 days untouched, or when testing what would falsify it
    would cost more than its budget
- **Each hypothesis carries a fixed envelope:** where it came from, the
  claim, the expected effect and what would falsify it, the control, a
  budget, and what it could change. Beyond that, the format depends on the
  source (decided 2026-12-01, format in [lab.md](lab.md#the-queue)):
  - a watch item carries the watch's fixed brief. It comes from outside code
    we can't go back to, and it's compared across repos.
  - a field item carries free-form detail and a pointer to the harness's
    data. We own that data and can go back to it, so the format follows
    what the harness found.
- **This was the seam the spec waited for.** By 2026-12-01 there were three
  formats: the watch brief, customer-ops' `ProposalPatch`, and this spec's
  draft. Neither real run used the draft, and neither stated an expected
  effect before it ran. The envelope keeps what the keeper needs, and the
  watch brief now asks for the expectation.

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
| tool ecosystems | 40 tools broke nothing on Haiku 5.5 (`07h`). At 120 tools all five ways of delivering them passed, and code mode cost about half of sending every schema up front (`11a`, 2 runs per cell) | tool count in a harness's decision log | tool design, code mode |
| the domain | one stale sentence in the prompt (`06c`); words drifting from the glossary | field findings, `cannot_answer` reasons | vocabulary, memory, control |
| attacks, and how people approve | `06g`'s injection runs. "People approve 93% of prompts" is Anthropic's figure, untested here | approvals per task, from field counters | control |
| evals going stale | 16 of 17 dev cases passed every run (`07b`) | pass rates near 100% on held-out cases | evals |
| forks drifting from templates | `templates/CANDIDATES.md` rule 5 | fork record against template and kit hashes | templates |
| models being retired | not yet | provider deprecation notices | which evidence can be re-run. Golden traces keep grading reproducible, not the model's behavior |
| the instruments | watch triage runs on Haiku; the spygame Monitor is an LLM | the instrument's own eval (`npm run watch:eval`); spot checks | every finding that instrument produced |
| the agents writing this repo | Claude Code and Gemini both write here (`AGENTS.md` includes `CLAUDE.md`) | review diffs for claims without evidence | guides, sources, this spec |
| your attention and budget | on 2026-12-01 alone, master gained two lessons, a field harness and an experiment (about 19,500 lines), and five guides changed. The API spend was well under a dollar | the queue's size; how long the weekly entry is | how much the loop can test |

### Noticing drift: rules and canaries

| option | wins when | costs |
|---|---|---|
| **rules** code can check: a harness's tool count passes the most a run tested, sessions pass 100K tokens, a price ratio changes, the model ID changes | the trigger is a number or an ID | cheap, but "the model changed" reopens almost every guide |
| **canaries:** a few lab scripts re-run on each new model with a control in the same sweep, reopening a guide only when its canary moves more than the noise floor (07's permutation test) | you need to know whether it changed, not whether it might have | costs real API money on every new model |

Start both small: rules for tool count, context size and model ID, and three
or four canaries (to-do).

## How many runs, on which models

Decided 2026-12-02 ([Decisions for you](#decisions-for-you)). Lessons 10 and
11 ran 2 runs per cell, and so did most of customer-ops' Slice 1. Whether
that's enough depends on what kind of finding it is.

| kind of finding | examples | what it needs | other models |
|---|---|---|---|
| **mechanism:** code or protocol, the model isn't in it | O(N²) snapshot growth (`10a`), the cache prefix order (Slice 1), VM escapes (`11b`), lease fencing (`10c`) | a fake-model test or a deterministic benchmark. One run is enough | not needed, unless the provider's API works differently |
| **cost and size:** depends on what the model did, but varies little | tokens, cache reads, dollars per run | 3 or more runs, reported as a range | when a harness runs on another model |
| **behavior:** what the model chooses to do | duplicate sends (`q-001`), the confused deputy (`11c`, 6 of 6), retried searches (Slice 1) | sized to the gap, below | the model check, below |

**Behavior runs,** pass or fail, each arm against a control in the same
sweep, with `07e`'s permutation test:
- **2 per arm can't show a difference.** Even 2/2 against 0/2 comes up by
  chance one time in three. Report it as "seen in k of n".
- **5 per arm screens.** It can tell 5/5 from 0/5 (chance about 1 in 125),
  and 5/5 from 1/5 just barely (about 1 in 20). Gaps of about 80 points.
- **10 per arm before a guide's recommendation changes,** in a new sweep, so
  the win runs again (ground rule 8). `07e`'s 10/10 against 5/10 came out at
  p 0.035. Gaps of about 50 points.
- Smaller gaps need 20 or more per arm. Run that only when one decision
  hinges on it.

Money isn't what limits this on Haiku. At the per-run costs measured here
($0.0006–$0.01), 10 runs × 4 arms × 6 cases is 240 runs, about $0.15–$2.40.
Wall time and reading are the limits.

**The model check.** Before a harness runs on a model with a tradeoff it
took from runs on another model, rerun those runs on the new model:
- only the behavior findings behind its decisions, since mechanisms carry
  over
- only the deciding cells: the arm it picked and the runner-up
- with the original model in the same sweep as the control
- 5 runs per cell per model

A result that looks different is confirmed at 10 per arm before the guide
records it beside the old one: it holds, it's weaker, or it flips. A flip
reopens the decision before the harness ships. The decision
log's "inside what the run tested?" field is what triggers a check, and it
enters the queue as a field item, under the queue's limits. Customer-ops'
Slice 3 (local `gemma4:e2b` workers) would be the first. Canaries cover new
models as they come out. The model check covers the models a harness actually
uses, so it costs less.

## Runs on local GPUs

Live on `spain` (decided 2026-12-06, completed 2026-12-08–09). Built: the job
file and its check (`scripts/rioja/job.ts`), the receipt's `sweep` field, the
runner (`scripts/rioja.ts`, logic in `scripts/rioja/core.ts`, tested with
fakes), GitHub reporting (`scripts/rioja/github.ts`), per-worker `.sweep.lock`
over SSH, token isolation (`RIOJA_*` stripped from child steps), budget-capped
Anthropic proxy (`scripts/rioja/proxy.ts`), optional rootless container sandbox
(`scripts/rioja/sandbox.ts`), NUT UPS power preflight (`ups@portugal`),
parameterized sweep templates (`scripts/rioja/templates.ts`,
`docs/sweep-candidates.json`), deterministic Stage 4 reports with Summary &
Takeaway + Conclusion & Further Tests (`scripts/rioja/report.ts`), automated
Closing PR timer (`rioja-close-done.timer` on `spain`, `--auto-merge-no-change`
off initially), 4-tab Private Tasting Room (`:8443`, `scripts/tasting-room-ctl.ts`)
+ public read-only snapshot (`gh-pages`), cluster-wide log rotation & RAID-1
archival ([docs/cluster-logging.md](cluster-logging.md)), and the `spain`
runbook ([docs/rioja.md](rioja.md)). Sweeps that use local models run through
`rioja`, a deterministic job runner on spain. It isn't an agent. This design
came out of PR #70: a hub session wrote its own queue lines, which collided
with the keeper's (see the seam log).

**Who does what.** GitHub holds the canonical repo. Only spain keeps state:

| part | where | does | never does |
|---|---|---|---|
| keeper session | daily driver | opens, ingests and closes `q-NNN` | run sweeps |
| runner session | daily driver | writes the harness change and the job file, then the results PR | write `queue.jsonl`, run code on spain |
| `rioja` (`scripts/rioja.ts`) | spain, as `agent-worker` under systemd | runs merged jobs against the workers, keeps traces, reports to GitHub | interpret results, retry on its own, run unmerged code |
| france, italy | GPU workers | serve Ollama over Tailscale | hold a repo or API keys |

**Planned extension (cloud / Haiku-only sweeps from `:8443`):** Today `rioja`
and the Private Tasting Room (`:8443`) only launch local-GPU
`mixed-model-sweep` jobs on `france`/`italy`. Extending `rioja` with a
`"spain"` cloud-only worker mode (skipping remote SSH `.sweep.lock` and Ollama
preflight) plus an allowlisted `cloud-sweep` / `field-sweep` template in
`scripts/rioja/templates.ts` will let `:8443` kick off any headless Haiku-only
field or experiment sweep through the same budget-capped Anthropic proxy,
trace archive, and Stage 4 Closing PR loop (see
[docs/rioja.md#8-roadmap-cloud--haiku-only-sweeps-from-the-tasting-room-8443](rioja.md#8-roadmap-cloud--haiku-only-sweeps-from-the-tasting-room-8443)).

Names follow the cluster's terroir taxonomy:
- A host is a country.
- An agent or model on it is a cheese from that country.
- A tool or server is a wine.
- Storage, queues and datasets are breads, charcuterie and pantry items.

So the runner on spain is `rioja`, and its job store is `/srv/chorizo/`.
Traces stay in `/srv/traces/`, which existed before the taxonomy.

**Stages and triggers.** A merged PR starts each stage, so no one needs to
SSH in to launch a run:

| # | stage | who | started by | hands off |
|---|---|---|---|---|
| 1–2 | launch (pre-register + prepare) | keeper + runner (one Combined Launch PR, or separate Pass 1 + Stage 2 PRs when parallel runners share one `opened` commit) | you ask for a pass | Launch PR: appended `opened` line in `docs/queue.jsonl` + harness change + `field/<h>/runs/q-NNN.job.json` |
| 3 | sweep | `rioja` | you merge the Launch PR (both `opened` and the job file appear on `master`) | `/srv/chorizo/<job>/attempt-N/run.json`, traces in `/srv/traces/q-NNN/` |
| 4 | report | runner (or `npm run rioja -- report <job>`) | `rioja` comments `done` on the Launch PR | results PR: `q-NNN.md`, logs, receipt |
| 5 | ingest | keeper | you merge the results PR | Pass 2 PR: `ran`, `closed`, guides |

`rioja` polls `origin/master` every few minutes. It starts a job when all
of these hold:
- the job file is on `master`
- its `queue_id` is open at that commit
- `/srv/chorizo/` has no record of the job

**Combined Launch PR (Pass 1 + Stage 2 in 1 PR).** `walls-gate` enforces
`queue-append-only` on `docs/queue.jsonl`: existing lines can never be edited,
reordered, or deleted without `walls-change`, while appending a new `opened`
line needs no label. Because `rioja` only runs jobs after merge, a single
Launch PR can append `opened` to `docs/queue.jsonl` *and* add the harness code
and `q-NNN.job.json` together, keeping Ground Rule 8 intact (pre-registered
`expect`, `falsified_if`, and `control` are locked on `master` before the
sweep starts) while cutting one manual PR merge. Use a separate Pass 1 PR
only when launching multiple parallel runner branches that would otherwise
conflict on `docs/queue.jsonl`.

**Where you're the bottleneck.** Merging Pass 1 + Stage 2 leaves three merges
(each gating something different):
1. Launch PR: what is tested, the bar it must clear, and what code runs on spain next to the API key.
2. The results PR: that the write-up matches the logs.
3. Pass 2: what the guides say.

Retry, cancel and unlock are commands only you run. Running only merged
code means two runner PRs per item. If that delay starts to hurt, a
`rioja approve <job>` that runs one branch commit is the option to add.

**Schemas.** The job file is in git and written by the runner:

```json
{ "queue_id": "q-009", "harness": "800395fc10ab",
  "workers": ["france", "italy"], "per_worker": "sequential",
  "argv": ["./run", "field/customer-ops/compare-mixed-models.ts", "--runs", "10", "--log", "{out}/{worker}.log"],
  "preflight_argv": ["./run", "field/customer-ops/compare-mixed-models.ts", "--runs", "1", "--scenario", "mm-03-etna-wh4219"],
  "estimate_usd": 0.6, "max_usd": 2, "timeout_min": 90 }
```

- The file is named `<queue_id>[.<slug>].job.json`, and that name (minus
  `.job.json`) is the job id. A slug lets one item have more than one job.
- `per_worker` is `"sequential"` or `"parallel"`:
  - **`"sequential"`** runs one worker at a time in one worktree. Pick it when
    wall-clock latency comparisons must stay isolated from shared Anthropic API
    concurrency, or when you want `max_usd` and worker failures to stop before
    starting the next GPU.
  - **`"parallel"`** creates one worktree per worker (`worktree-<worker>`) so
    raw traces stay isolated, acquires each worker's `.sweep.lock`
    independently, and runs all workers concurrently (halving wall time on 2
    GPUs). On any worker failure or `max_usd` breach, `rioja` aborts sibling
    workers immediately. Tradeoff: workers share `spain`'s network and
    Anthropic API concurrency (possible latency jitter), and two in-flight
    steps can slightly overshoot `max_usd` before abort lands.
- `argv` is a list of arguments, never a shell string. It must start with
  `./run` and a script that exists in the repo. Each worker gets one run
  of it, with `{out}` set to that worker's output directory and `{worker}`
  to its name. A worker `<name>` resolves to `OLLAMA_<NAME>_URL` in spain's
  `.env` (for example `OLLAMA_FRANCE_URL`), so no addresses go into git.
  The step runs with `OLLAMA_HOST` set to that URL.
- A step reports its spend with a stdout line `RIOJA_SPENT_USD=<usd>` (or
  `total_anthropic_api_usd=$<usd>`, which the customer-ops compare scripts
  already print). The last such line counts. `rioja` checks `max_usd`
  after each step, so a single step can run past it.
- `npm run queue -- check` validates every job file (built in
  `scripts/rioja/job.ts`). `queue_id` must exist in the queue, and while
  the item is open, `max_usd` must fit its remaining budget. `harness` must
  be logged in that harness's `versions.jsonl`. A job for a closed item
  stays valid as the record of what ran, and rioja refuses to start it.

On spain, `rioja` alone writes two files:
- `status.json`: `{ job, queue_id, sha, attempt, state, pid, started_at, ended_at, error?, spent_usd }`.
  `state` is `queued`, `preflight`, `running`, `done`, `failed` or
  `cancelled`.
- `run.json`, one per attempt: facts only,
  `{ job, queue_id, sha, harness, attempt, workers: { <name>: { preflight?, main } }, spent_usd, traces: [{ path, sha256, bytes }] }`,
  where each step is `{ exit, wall_s, log, log_sha256, spent_usd }`.
  Each step runs in a fresh git worktree of the job's commit, and its
  traces move to `/srv/traces/<queue_id>/<job>/attempt-N/<worker>/<step>/`.

The receipt gains an optional `sweep: { job, attempt, run_sha256 }`, which
ties each number in a results PR to traces on spain by hash.

**Reporting to GitHub.** `rioja` holds a fine-grained token for this repo
only, with three permissions: pull requests write, commit statuses write
and metadata read. It posts two things:
- A comment on the merged PR that added the job file. rioja finds that PR
  from the commit that added the file. It comments when an attempt starts
  running, is queued by a retry, is done, fails or is cancelled. The
  preflight state gets no comment. Each comment ends in
  `<!-- rioja {"job":…,"queue_id":…,"state":…,"attempt":…,"sha":…,"spent_usd":…,"run_sha256"?,"error"?} -->`,
  which `parseMarker` reads back. A session or routine subscribed to the PR
  can later start the runner from that fixed schema.
- A commit status `rioja/<job>` on the commit it runs, at every state:
  `pending` while queued or running, `success` when done, `failure` when
  failed, and `error` when cancelled.
- PR labels on the merged code PR (best-effort; requires **Issues: Read and
  write** on `RIOJA_GITHUB_TOKEN`): adds `rioja:running` while `queued`/
  `running`, removes it on `done`, and swaps it to `rioja:failed` on `failed`/
  `cancelled` so active or broken sweeps are easy to filter in GitHub.

The token goes in `RIOJA_GITHUB_TOKEN` in `spain`'s `systemd`
`EnvironmentFile` (`/etc/rioja/rioja.env`), separate from the job worktree's
`.env` (`/srv/chorizo/job.env`), and `rioja` strips `RIOJA_*` from child
sweep processes so sweep scripts never inherit the GitHub token. Without it,
rioja runs and only logs. A failed GitHub call is logged and never stops a
sweep.

Leave out `repository_dispatch` for now. It needs contents write, which
would let spain push code.

**Recovery.** Simple on purpose:
- **One lock.** It's `/srv/chorizo/lock/` and records the job, pid and
  start time. If the systemd timers on the workers need to see a local
  lock, `rioja` writes it over SSH and removes it along with its own.
- **Locks are always released.** A `finally` in `rioja` and systemd
  `ExecStopPost=rioja reconcile` cover kills. At startup, `rioja` marks any
  `running` job with a dead pid `failed: crashed` and releases its locks,
  so a reboot cleans up.
- **Health checks come before the lock.** `rioja` first checks that each
  worker's Ollama answers. A worker that's down fails the attempt in
  seconds, and that counts as one of the 2 attempts. The one-run preflight
  then runs under the lock, since it uses the GPU.
- **No resume.** A failed attempt is a failure, never a partial result,
  because half of an interleaved sweep isn't the pre-registered design.
  Its files stay in `attempt-N/`, and its spend counts toward the receipt.
- **Your commands:**
  - `rioja status`
  - `rioja retry <job>`: a fresh attempt on the commit the first attempt
    ran, so the two attempts can be compared. A fix that needs new code
    goes in a new job file with a slug.
  - `rioja cancel <job>`
  - `rioja unlock`: refuses while the owning pid is alive unless you pass
    `--force`
  - `npm run rioja -- fetch <job>` (from the daily driver): pulls
    `status.json`, `run.json` and `*.log` from `spain` into gitignored
    `traces/raw/rioja/<job>/` for Stage 4 without copying raw traces.
- **After 2 failed attempts** the job stops and goes back to the keeper,
  which can drop the item or re-scope it in a new Pass 1.

**The other option.** The runner session can drive the workers itself:
it runs the compare script on the daily driver with `OLLAMA_HOST` pointed
at a worker, then rsyncs the traces to spain. This needs nothing built,
and the runner sees failures as they happen. That makes it the better pick
for a one-off or exploratory run. Its costs: the daily driver has to stay
awake for the whole sweep, the Tailscale round trip lands in the wall times
(equally across arms), and the traces reach spain only after the run.
`rioja` is the pick for pre-registered sweeps that are long, run overnight,
or queue up behind each other.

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
| 2026-12-01 | evidence in a disposable folder | Two guides, `sources.md` and `CANDIDATES.md` cite `experiments/02-…`, which `npm run retire` would delete. The watch also told agents to fork into `experiments/`, which `CLAUDE.md` said belonged to you | `experiments/` is now where agents test hypotheses (your call). `retire` refuses a folder that anything outside the logs cites (`scripts/retire-guard.ts`, with a test). On 2026-12-02 that changed: folders stay disposable, durable files cite them through links pinned to a commit, and `retire` refuses only plain paths and pins to a commit without the folder |
| 2026-12-01 | three formats for a thing to test | the watch's brief, customer-ops' `ProposalPatch` and the queue's draft, with neither real run using the draft | a fixed envelope, plus a fixed brief for watch items and free-form detail for field items ([lab.md](lab.md#the-queue)). The watch brief now asks for the expected effect |
| 2026-12-01 | two layouts for a field harness | spygame's Player and Monitor lived in `envs/spygame/`. Customer-ops split its domain (`envs/`) from its harness (`capstones/`). The code said "capstone", this spec "field harness" | one layout and one name: `field/<name>/` holds a harness's code, `PLAN.md` and tests, and `envs/<name>/` its domain. `capstones/` became `field/`, the plans moved out of `docs/field/`, and a test keeps `envs/spygame/` from importing its harness |
| 2026-12-01 | a harness changed outside the loop | customer-ops' reviewer and gardener change the harness between sessions. The record of what they installed lives in `state/`, which git ignores, so the data the loop reads can't be tied to the harness that produced it | decided 2026-12-02: a fix makes a new version, stamped on every trace, and writes down its claim. Customer-ops has the stamp and a hand-written `versions.jsonl` ([Changes made in the field](#changes-made-in-the-field)) |
| 2026-12-02 | re-creations inside lessons | Lessons 10 and 11 mixed each lesson's mechanism with re-creations of other projects (a Durable Object session, Noodle and Orca in `runtime.ts`, most of `shell-ast.ts`), with nothing saying what was faithful, and grew to about 4,100 lines of script each | built in step 4 of [walls.md](walls.md): re-creations live in `replications/<name>/` (a placeholder name), each with its upstream commit, the claim it tests and its differences (W10) |
| 2026-12-03 | field sweeps had no receipt path | `scripts/queue.ts` scanned only `experiments/*/receipt.json`, so field comparisons under `field/<name>/` (`q-003`) edited `docs/queue.jsonl` in the runner session instead of handing off to the single-writer keeper | `scanPendingReceipts` now also scans `field/*/runs/*.receipt.json` (`isReceiptLogged` clears them from the pending list once ingested, while the committed receipt stays in `field/`) |
| 2026-12-06 | a runner on new hardware wrote the queue | The first sweep on the local GPU hub (PR #70) opened, ran and closed its own `q-007`/`q-008` in `docs/queue.jsonl`. Those IDs collided with the keeper's from #69, and the runs weren't pre-registered. This is the second runner to write the queue, after `q-003` | Closed #70 unmerged and re-opened its hypothesis as `q-009` through Keeper Pass 1. Hub sweeps go through `rioja` ([Runs on local GPUs](#runs-on-local-gpus), draft), whose only inputs are merged job files and whose only output is a receipt for the keeper |
| 2026-12-09 | batch Closing PRs collided on `docs/queue.jsonl` (operational state vs. durable knowledge) | Launching a batch (`q-018` + `q-019`) via `rioja-close-done.timer` opened PR #145 and PR #146, both appending a `ran` line to `docs/queue.jsonl`. Merging #145 immediately conflicted #146. More broadly, machine-written operational queue/run state (`queue.jsonl`, `*.job.json`, `*.receipt.json`, run logs) now has a concurrent daemon write cadence that strains the slow, human-reviewed monorepo | Immediate fix (`#147`, verified conflict-free on 3-sweep batch `#152`–`#154`): `rioja close-done` without `--keeper-cmd` commits only file-disjoint sweep artifacts (`*.md`, `*.log`, `*.receipt.json`) and deduplicates against committed receipts on `origin/master`. **Decision (2026-12-10):** stay in-repo (Option A) because this lab is public/open-source and public queue/receipt provenance is a feature; reduce PR churn by batching multiple `done` jobs into a single Closing PR (`orchestrateCloseDone` `batch: true`), automating Keeper Pass 2, and backing up `spain` operational state to RAID-1 `/srv/archive`. *Revisit when* onboarding a private/real-data field harness (which lives in its own private repo synced via `harness.lock.json`) |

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

Customer-ops got ahead of this order: it was built by hand on 2026-12-01,
before Stage 0 was done. The stages below are updated for that.

**Stage 0: tighten what exists (done 2026-12-03).**
- Decision logs for customer-ops ([`field/customer-ops/DECISIONS.md`](../field/customer-ops/DECISIONS.md))
  and spygame ([`field/spygame/DECISIONS.md`](../field/spygame/DECISIONS.md)),
  with structural checks and a field comparison for Stage 2.
- A strength convention (`[strength: …]`) across all 13 guides
  ([`docs/guides/README.md`](guides/README.md#evidence-strength)), plus a check
  (`docs/guides/guides.test.ts`) that every evidence bullet links a resolved run
  and tags its kind, run basis, and model.
- The fork record from `npm run new` records transitive `kit/` file SHA-256
  hashes (`scripts/new.ts`).
- Start the seam log and the weekly log (`docs/changes.md`). Both started.
- The lab's map ([lab.md](lab.md)) replaces the syllabus, the field
  harnesses' plans move to `field/`, and the queue
  ([queue.jsonl](queue.jsonl)) starts with one writer. Done on 2026-12-01.
- The queue keeper's first runs happened by hand (`q-001`–`q-003` and the
  two-pass `q-004`–`q-006` cycle on 2026-12-03), and its reusable skill is now
  in `.agents/skills/queue-keeper/SKILL.md`.
- *Moved on 2026-12-03:* both decision logs exist and all 13 guides use the
  strength convention.

**Stage 1: the second harness, by hand (done 2026-12-09).**
- Both field harnesses (`customer-ops` and `spygame`) have decision logs
  ([`field/customer-ops/DECISIONS.md`](../field/customer-ops/DECISIONS.md),
  [`field/spygame/DECISIONS.md`](../field/spygame/DECISIONS.md)), version
  stamping (`version.ts` + `versions.jsonl`), and privacy-safe trace-derived
  counters split by harness and version (`scripts/observatory/counters.ts`,
  surfaced in `:8443`).
- Harness findings from customer-ops already flow into the queue (`q-002`–`q-017`)
  and `observatory:counters` scans `field/*/versions.jsonl` for unqueued claims.
- *Moved on 2026-12-09:* two decision logs exist, both harnesses stamp traces
  with `versions.jsonl`, and both report privacy-safe trace counters. *(Follow-up
  left for later: having customer-ops' reviewer auto-write `versions.jsonl` and
  commit installed patches out of `state/`.)*

**Stage 2: extract (done, 2026-12-09).**
- A decision card schema built from the fields both logs used (**built
  2026-12-09:** `scripts/builder/cards.ts`, 9 cards covering composition,
  providers, vocabulary, tool-design, control, schemas, caching, long-sessions,
  and recovery).
- Builder v0 (**built 2026-12-09:** `scripts/builder/builder.ts`,
  `npm run builder`): given a situation, prints the starting template, picks
  with evidence and strength, and the gap list including 5-run model checks for
  untested models, plus `--queue-draft <card_id>` to emit pre-registered queue
  envelopes directly from gaps.
- Drift rules (**built 2026-12-09:** `scripts/observatory/drift.ts` — Ollama
  worker digest parity, SDK/model drift, open `*Revisit when*` & decision gaps)
  and the Canary Suite (**built 2026-12-09:** `scripts/observatory/canaries.ts`,
  `npm run observatory:canaries` — 4 pinned scripts `06a`, `07h`, `07i`, `09c`,
  est. `$0.90` for new model + Haiku 5.5 control, with deterministic `07e`
  permutation + `>= 25%` cost-shift reopen rules).
- *Moved on 2026-12-09:* Builder v0's `DC-06` gap (`invoice-auditor`,
  `code-validated-schemas` preliminary) emitted `q-020` via `--queue-draft DC-06`,
  ran at `n = 10` interleaved batches (`30` runs on `claude-haiku-5-5`, `$0.0261`),
  and closed cleanly (`10/10` valid on both `code-validated-other` and `strict-other`,
  `p = 0.6573`).

**Stage 3: scaffold and close the loop (done, 2026-12-10).**
- Builder v1 scaffolding (**built 2026-12-10, `#151`:** `scripts/builder/scaffold.ts`,
  `npm run builder -- ... --scaffold <dir>`): forks the matched template
  (`tool-loop`, `gated-agent`, or `orchestrator`) with rewritten `kit/` imports,
  pre-populated `DECISIONS.md`, `harness.lock.json` (template commit + transitive
  `kit/` SHA-256 hashes), PII-free sidecar `episodes.ts`, initial `versions.jsonl`,
  and runnable offline fake-model starter tests.
- PR-gated upgrades & `07i`-style subtraction/ablation passes (**built 2026-12-10,
  `#155`, `#157`, `#158`, `#160`:** `scripts/builder/upgrade.ts`,
  `npm run builder -- --upgrade <dir> | --upgrade-all`): checks `kit/` hash drift,
  template commits behind, Decision Card drift, dead rules (`0` denials/warnings
  across `>= 10` episodes), and high human-override rates; wired into
  `field/customer-ops/` (`episodes.ts` + `harness.lock.json`, version
  `3f9f2e66590a`), `field/spygame/` (`harness.lock.json`), `observatory:counters`
  + `:8443`, and `observatory:drift`.
- Monorepo seam evaluated (`2026-12-10`, see [Seam log](#seam-log)): keep the
  public open-source lab in one repo (Option A) with batched `rioja close-done`
  Closing PRs and token-hardened `git push` auth, reserving a separate private
  repo for any future real-data field harness synced via `harness.lock.json`.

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
  - Phases 2 and 3 moved to `docs/field/`, and later the same day to
    [field/spygame/PLAN.md](../field/spygame/PLAN.md) and
    [field/customer-ops/PLAN.md](../field/customer-ops/PLAN.md), beside
    each harness's code.
  - The four threads moved here, beside the ground rules.
  - The two Gemini skills that wrote to the syllabus now write to `lab.md`.
- [x] **Where the queue lives** (2026-12-01): its own local file,
  [queue.jsonl](queue.jsonl). The queue keeper is the only writer, and any
  agent can read it ([lab.md](lab.md#the-queue)).
- [x] **Who `experiments/` belongs to** (2026-12-01): the agents. You'll make
  your own directory or repo for your own experiments. `retire` refuses a
  folder that a guide, source or candidate still cites (changed 2026-12-02,
  next item).
- [x] **How durable files cite an experiment** (2026-12-02): through a link
  pinned to a commit, not the plain path. A folder stays disposable even when
  a guide cites it, and the link still resolves after `retire`. The other
  option kept a cited folder in place: its evidence stays runnable in the
  tree, but `experiments/` fills with folders that are durable in all but
  name. `retire` now refuses plain paths, and pins to a commit that doesn't
  hold the folder. The 14 citations to experiments 01 and 02 were pinned the
  same day.
- [x] **The queue's format by source** (2026-12-01): watch items keep a
  fixed brief, and field items can be free-form, since we own their data
  and can go back to it. Every item shares an envelope the keeper needs.
- [x] **Run sizes** (2026-12-02): mechanisms need one deterministic run,
  costs a range over 3 or more, and behavior 5 per arm to screen and 10 per
  arm in a fresh sweep before a guide changes. Under 5 is reported as "seen
  in k of n". See [How many runs](#how-many-runs-on-which-models).
  - The first rerun is the vocabulary guide, whose short answer changed on
    2 runs per scenario (`q-002`). `q-003` reran it the same day at 10 per
    cell: the short answer held, and the saving shrank from 31% to 14–15%.
- [x] **The model check** (2026-12-02, from your idea): before a harness
  runs on a model the runs behind its decisions didn't use, rerun the
  deciding behavior cells on it at 5 per cell, with the original model as
  the control. A different-looking result is confirmed at 10 per arm.
- [x] **Changes made in the field** (2026-12-02, your two loops): a fix
  makes a new version, stamped on every trace, and writes down its claim.
  The keeper moves a claim into the queue when it goes against a guide or
  recurs in a second harness. First step built for customer-ops. See
  [Changes made in the field](#changes-made-in-the-field).
- [x] **Edit gates and measured-run gates** (2026-12-02): block the measured
  run where results carry a version stamp (field harnesses), and block the
  edit where they don't (lesson runs). For the kit, the edit gate checks
  that text moved in from a lesson still matches the lesson's copy (W7 in
  the walls plan, PR #37). See
  [Changes made in the field](#changes-made-in-the-field).

### Investigations an agent can run

- [x] **Customer-ops' decision log** (2026-12-03):
  [`field/customer-ops/DECISIONS.md`](../field/customer-ops/DECISIONS.md) maps
  `D-01`–`D-09` across all five layers, naming the guide/runs, tested envelope,
  fit (`inside` / `partial` / `outside`), and follow-up gaps (`D-06`
  `cannot_answer` wording and `D-01` `gemma4:e2b` model check).
- [x] **Spygame's decision log** (2026-12-03):
  [`field/spygame/DECISIONS.md`](../field/spygame/DECISIONS.md) maps `S-01`–`S-08`
  and compares fields against customer-ops', showing that `modality` (pixel PNGs +
  animation) and `world_lifetime` (stateful external LÖVE process) belong in
  Stage 2's `tested_envelope`.
- [x] **Evidence strength audit** (2026-12-03): all 13 guides now carry
  `[strength: …]` tags checked by `docs/guides/guides.test.ts`, under-5 behavior
  cells are phrased as *"seen in k of n"*, `docs/guides/README.md` qualifies code
  mode's `n = 4` (`2×2`) and `11c`'s `n = 2`/cell figures, and the cross-guide
  rerun table is in [`docs/guides/README.md`](guides/README.md#evidence-strength).
- [x] **The spygame Monitor's findings by category so far** (2026-12-09):
  Across [`q-008`](../field/spygame/runs/q-008.md)'s 15 live fights (`seeds 42..46`,
  3 shapes, `claude-haiku-5-5`), the Monitor logged `0` `game_bug`, `0`
  `perception_error`, `1` `harness_error` (`vision-semantic-gated` seed 46 calling
  `pick_option` on a handler tip unsupported by `love_bridge.lua`, plus 1 pre-sweep
  smoke `click({ x: null, y: null })`), `21` `ux_mismatch` (`6` control, `6`
  `vision-semantic-gated`, `9` `headless-gated`), and `1` `observation`. **Verdict:**
  the `harness_error` + `perception_error` stream (`1/23` findings) is too sparse on
  its own to feed the lab queue; real lab questions came from deterministic counters
  and arm comparisons (`0` `what_happened` calls across both Haiku and Opus in
  [`field/spygame/README.md`](../field/spygame/README.md), and `6.1%` vs. `1.4%` vs.
  `0.0%` invalid/no-op action rates in `q-008`). Keep Monitor `harness_error` /
  `perception_error` wired as a low-volume tripwire rather than a primary queue feed.
- [x] **Counters a trace can't give** (2026-12-09): `kit/anthropic/trace.ts`
  (`TraceRecord`) already supports deriving turns, tokens, cache reads, cost, stop
  reasons, tool `is_error` rates, and `cannot_answer` counts (`scripts/observatory/counters.ts`).
  Three signals cannot be derived from raw API traffic: (1) **human corrections,
  approvals, rejections, and mid-run steers**, (2) **named code-side gate outcomes**
  (`{ rule_id, outcome: "allowed" | "denied" | "warned" }`, needed to spot dead rules
  that never fire as well as frequent denials), and (3) **post-run grader verdicts &
  `heldOutLooks`**. **Design pick:** keep `TraceRecord` pure 1:1 wire records (so
  `03b` replay never drifts) and emit a tiny PII-free **sidecar JSONL** keyed by
  `trace_id` (e.g. `episodes.jsonl`) in Stage 3 for human overrides, hook outcomes,
  and verdicts.
- [x] **Canaries** (2026-12-09): picked 4 pinned scripts (`06a` `afterDeny`,
  `07h` tool count, `07i` ablation, `09c` fork cache) in
  `scripts/observatory/canaries.ts` (`npm run observatory:canaries`), estimated
  at `$0.90` per candidate+control sweep, with deterministic reopen rules
  (`|diff| >= 15 pp` & `07e` `p < 0.05` for behavior; `>= 25%` shift for cost).
- [x] **Counterweight sources** (2026-12-09): read and added **ADAS**
  (`arXiv:2408.08435`), **Darwin Gödel Machine** (Sakana AI / UBC), and **GEPA**
  (`arXiv:2507.19457`) to [`docs/sources.md`](sources.md#automated-harness--prompt-optimizers-counterweight-to-manual-guides)
  as untested counterweight claims against manual guides and Decision Cards.
  **Lab-question verdict:** ADAS and DGM require large search budgets and scalar
  benchmark oracles outside our `$10` cap, whereas **GEPA** (`~20–100` reflective
  trace rollouts) fits our queue budget and is a concrete future lab candidate:
  comparing GEPA reflective prompt evolution against a guide's code-hook pick
  (e.g., `q-004` `sole-call stopWhen` or `q-011` end-of-run `check()`).
- [x] **Re-runnable evidence** (2026-12-09): only **3** golden traces are committed
  under `traces/golden/` (`desk-eval-mobile-app.jsonl`, `desk-eval-most-open-bugs.jsonl`,
  `guess-seed7.jsonl` — all `claude-haiku-5-5`, covering `03b` replay and `07a` desk
  evals). Guide evidence (`docs/guides/*.md`) relies on `claude-haiku-5-5` (64 refs),
  local Ollama `gemma4:e2b` / `gemma4:e2b-lab16k` (69 refs), `qwen3:4b` (9 refs), and
  `qwen3:8b-lab16k` (4 refs). Local Ollama models never retire while digests stay
  pinned (`observatory:drift`); cloud `claude-haiku-5-5` has no committed golden
  sweeps, so re-runnability relies on committed sweep scripts + running
  `npm run observatory:canaries -- --model <successor> --control claude-haiku-5-5`
  *before* any Anthropic retirement cutoff while both models can still run in one sweep.
- [x] **The original brainstorm** (2026-12-09): re-read
  `ecosystem_spec_roadmap.md`; nearly every component (Decision Cards, Builder v0,
  Drift Sensors, Canary Suite, privacy-safe trace summaries, monorepo-first rule) is
  now built or captured here. **Three items worth carrying into Stage 3:** (1) a
  **subtraction/ablation pass** (`07i`) alongside additions so harnesses shrink when
  models improve, (2) **dead-rule tracking** in hook counters (`allowed`/`denied`/`warned`)
  to flag guardrails that never fire, and (3) an explicit **fix preference order**
  (`deterministic tool/env fix -> harness step / hard hook -> prompt/glossary line`,
  matching what `q-009`–`q-011` and `q-017` already bore out).

- [x] **A check over the queue** (2026-12-02): `scripts/queue.ts` enforces the
  format, pre-registered expectations and limits (open count, spend, age) on
  writes, `scripts/queue.test.ts` tests them, and `wQueueLimits` in
  `scripts/walls/checks.ts` runs as a tripwire in `npm run walls`.
- [x] **The keeper's skill** (2026-12-03): `.agents/skills/queue-keeper/SKILL.md`
  codifies the two-pass single-writer workflow (Keeper Pass 1 pre-registration,
  worktree-isolated runners dropping `experiments/*/receipt.json` or
  `field/*/runs/*.receipt.json`, and Keeper Pass 2 ingestion, guide updates, and
  `docs/changes.md` logging).

### Reconciling

- [x] **Stages 0–1 reconciled with spygame steps 5–6 and customer-ops step 4**
  (2026-12-09):
  - **Spygame steps 5–6** (domain findings store and turning game bugs into
    `PATH//HACK` regression tests) stay domain-local; only its `versions.jsonl`
    claims and privacy-safe trace counters (`scripts/observatory/counters.ts`)
    feed Stage 1's Observatory.
  - **Customer-ops step 4 (`reviewer.ts`) `ProposalPatch` vs. queue envelope:**
    `ProposalPatch` (`id`, `incidentId`, `kind: check > tool > prompt`, `role`,
    `title`, `rationale`, `checkSpec`) drives the fast local **field-fix** loop
    (gated by local evals + `HumanReviewer`), whereas `docs/queue.jsonl`'s
    envelope (`source`, `claim`, `expect`, `falsified_if`, `control`,
    `budget_usd`, `lands_in`) drives the slow general **guide-change** loop.
    A `ProposalPatch` enters `docs/queue.jsonl` only when its `versions.jsonl`
    claim challenges a guide or recurs in a second harness.
  - **Held-out counter vs. held-out rule:** `customer-ops`'s `heldOutLooks`
    counter (`evals/customer-ops.jsonl`, 5 held-out cases, still `heldOutLooks = 0`
    through `q-007`) directly implements `#how-youd-know-the-loop-helps`'s
    held-out discipline.
- [x] **Dropped "draft"** (2026-12-09) from this spec's title and from its links
  in `README.md` and `AGENTS.md`.
