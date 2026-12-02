# Harness Lab: notes for agents working here

This is a lab that agents run. The user is catching up on where harness
engineering is, in human time, by reading what agents find and checking it.
Optimize for "runnable, small, and easy to check": small scripts that are the
evidence, and findings a person can verify fast (every number names its run,
model, date and sample size). Not production polish. How the lab connects to
the harnesses it informs is in `docs/ecosystem.md` (draft).

The goal is a map of tradeoffs. Try several ways of doing one job, measure
each, and write down when each one is the right pick, so a real harness can
later be chosen by the tradeoffs its situation can accept. Be open to ideas
from anywhere, and bring in ones that disagree, both with each other and with
Anthropic's own defaults: this repo runs on Claude and is mostly written by
Claude, so in-house conventions are the easy default and need a counterweight.
Frame alternatives as options with tradeoffs rather than declaring winners or
losers (avoid "refuted", "reversed course", or "strictly better"): even when
one approach fits most cases, note where another option's tradeoffs could still
win. Reserve formally "sunsetting" an approach for when evidence shows it has no
remaining use case where it is the better pick.

## Layout and what persists

See the table in README.md. The rules that matter when you change things:

- `lessons/NN-name/` are reference lessons. Each one is self-contained: a README
  (concept, scripts, Try, Break it, Persist vs. iterate, Journal prompts) plus
  small scripts named `a-*.ts`, `b-*.ts`, and so on, each runnable on its own.
  Lessons never import from other lessons or experiments, but they may import
  from `kit/` and `envs/` once code has graduated there.
- `experiments/` is where agents test hypotheses: watch picks and queue items
  (`docs/lab.md#the-queue`). Fork with `npm run new`, and write the brief
  before coding. Every folder stays disposable. A guide, source or template
  candidate cites one through a link pinned to a commit
  (`…/tree/<sha>/experiments/NN-name`), with link text such as "experiment
  02" rather than the path, so the link still works once the folder is
  retired. Only the logs listed in `scripts/retire-guard.ts` name the plain
  path.
  `npm run retire` refuses while any other file does, and prints a pinned
  link to use instead.
- `kit/` only takes code that has already been written once and is needed
  again. Don't pre-build abstractions there. Files at the top of `kit/` are
  provider-neutral and never import an SDK (`kit/kit.test.ts` enforces
  this). Anthropic-shaped code goes in `kit/anthropic/`. Don't build a
  provider-agnostic layer: add `kit/<provider>/` when a second provider is
  actually used. The kit is domain-agnostic: nothing in it knows about
  tickets or games, and it never imports from `envs/`, lessons, experiments
  or templates (also enforced by `kit/kit.test.ts`). Model-visible text that
  moved into the kit from a lesson (tool descriptions, schemas, prompts)
  keeps the lesson's wording, since the lesson's runs are its evidence and
  carry no version stamp. To use other text, pass it from the caller, or
  name the run that measured it. The kit's `cannot_answer` doesn't match
  lesson 09's copy yet (`field/customer-ops/PLAN.md#open`).
- `envs/<name>/` holds domains: the worlds agents act in (the support desk,
  the spygame, customer-ops). Each has its data, the tools onto it and
  questions the harness can grade. Same bar as the kit: an env moves here
  when a second lesson, experiment or field harness needs it. Envs import the
  kit, never each other, and never a field harness. Keep the data free of
  SDK imports, with the tool definitions in their own file.
- `field/<name>/` holds a harness that does real work in a domain: its code,
  its `PLAN.md`, and its tests. The domain it acts in stays in
  `envs/<name>/`. Field harnesses import envs and the kit. Before a field
  harness runs on a model that the runs behind its decisions didn't use,
  run the model check (`docs/ecosystem.md#how-many-runs-on-which-models`).
  A fix to a field harness makes a new version: add a line to its
  `versions.jsonl` with the parent, origin, what changed and why, the eval
  it was checked against, and its claim (or "domain only"). Don't compare
  runs across versions unless they ran in one sweep. Customer-ops' measured
  runs (`run.ts --eval`, `compare-knowledge.ts`) refuse an unlogged version
  and print the line to fill in. If you changed the kit or a domain for
  something else, its origin is `upstream`. Never edit an earlier line.
- `replications/<name>/` holds a re-creation of another project, made to test
  a source's claim. Its README names the upstream commit it copies, links
  the `docs/sources.md` entry it tests, and lists what it simplifies, leaves
  out or guesses. Nothing durable imports one; a lesson links to it (W10).
- `templates/` holds whole harness shapes to fork. A shape is promoted from
  `templates/CANDIDATES.md` only once it has been built twice and has
  fake-model tests.
- `traces/raw/` is gitignored and `traces/golden/` is committed. Trace format:
  one JSON object per line, `{ ts, ms, trace_id?, seq?, request_id?, env?, request, response?, error? }`.
  Golden traces are test fixtures. Never re-record one unless the user asks.
- `docs/guides/` turns lesson findings into decisions, one file per decision,
  each linking to the runs behind it. When a lesson's results change a
  recommendation, update the guide and say what changed. A guide never
  claims more than its evidence shows. Run sizes (decided 2026-12-02,
  `docs/ecosystem.md#how-many-runs-on-which-models`): a mechanism needs one
  deterministic run, a cost a range over 3 or more runs, and a behavior 5
  runs per arm to screen and 10 per arm in a fresh sweep before a guide's
  advice changes. Under 5 per arm, write "seen in k of n".
- `docs/lab.md` maps what the lab has run and what's open, by category. Any
  agent can add an open item there. `docs/queue.jsonl` (the hypotheses being
  run now) and `docs/changes.md` (the weekly log) have one writer, the queue
  keeper. Every other agent reads them and proposes through the places
  `docs/lab.md` lists. The four threads and the ground rules are in
  `docs/ecosystem.md`.
- `docs/sources.md` holds outside ideas as claims to test: who claims it,
  what kind of evidence they have, and what our runs found. When a lesson's
  question comes from a source, cite the source in the lesson README and add
  or update its entry. When a run tests a claim, record the result, link
  the run, and end the status with *revisit when*: the change that would
  stop the run from answering the claim (another model, a longer session,
  data that changes). If a later run reopens a status, keep the old result
  beside the new one. A source's claim isn't a finding until a run here
  backs it, and guides cite our runs, not the source.

## Code conventions

- TypeScript run directly by Node 26 (`./run file.ts`, which loads `.env`).
  There's no build step, so use only erasable syntax: no `enum`, `namespace` or
  constructor parameter properties, and `import type` for type-only imports.
  Relative imports end in `.ts`. Type-check with `npm run check`. Tests are
  `*.test.ts` files using `node:test`; `npm test` runs them all, including
  the walls (`npm run walls`, `docs/walls.md`), which check the rules on this
  page. A wall's failure says what to do. Don't add to
  `scripts/walls/allow.json` to make one pass: it lists the violations that
  existed when the walls went up, it only shrinks, and CI refuses any new
  entry under an existing wall, whatever the labels. Fix the violation, or
  change the check if it's wrong. The labels `big-slice`, `kit-reviewed`
  and `walls-change` let CI pass an exception, so only the repo owner adds
  them. Never add one yourself; ask. Tests must never call the API: use the
  fakes in `kit/anthropic/fakes.ts` (scripted, replay; see lesson 03).
- Use `@anthropic-ai/sdk` and its types (`Anthropic.MessageParam`, etc.). Don't
  redefine API shapes.
- Dependency stance (`docs/dependency-layers.md`): the SDK handles transport
  and types; the harness owns its behavior (the loop, tool execution, traces,
  resume). SDK helpers like the tool runner appear only in comparison scripts.
- Model: `process.env.MODEL ?? "claude-haiku-5-5"`. The user chose Haiku for
  experiments. Don't switch the default.
- Hand-write a mechanism before showing the SDK helper that does it for you
  (for example, the manual tool loop before the tool runner).

## Current API facts the lessons rely on

- Append `response.content` (all blocks), not just the text. Thinking blocks
  have to come back unchanged.
- Keep history append-only. Editing earlier messages, the top-level `system`
  or the `tools` list invalidates later thinking blocks. Use mid-conversation
  `role: "system"` messages for instructions added partway through.
- There's no `temperature`/`top_p` and no assistant prefill. Use `effort` and
  structured outputs or `strict` tools instead.
