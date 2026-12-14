# Walls: rules the repo enforces, not just states

*Status (2026-12-03): steps 0 to 5 built: the walls, the kit (W7 on, and
every kit module with a W8 header), the spygame split, the experiment links
(#33), lessons 10, 11 and 09, and the sources. In step 4, lesson 10's three
re-creations and lesson 11's psh classifier moved to `replications/`, both
lessons' helpers and lesson 09's long scripts split by mechanism, and each
of the three lessons got its Graduate it. In step 5, `docs/sources.md`'s
line references moved to `notes/`, and the entries that held them were
trimmed to who claims what, on what evidence, and our status. Step 6
took on three of the four `allow.json` leftovers that no step covered, all
built: 6a the lesson README gaps, 6b lesson 07's `eval.ts`, and 6c
`kit/shell.ts`'s `/desk`. What's left in `allow.json` is the fourth: lessons
10 and 11's seven lettered scripts, which stay on the ratchet.
The static walls are in `scripts/walls/`, run by `npm test` and `npm run
walls`, with today's
violations in `scripts/walls/allow.json`. CI runs them on every PR
(`walls`), and `walls-gate` checks the diff and labels. The `master` ruleset
requires both, with no bypass (applied 2026-12-02). Guard hooks in both
agent harnesses deny the ways around them, and a pre-push hook runs them
before each push. Decisions made 2026-12-02. As the
walls go up, this file becomes the list of which rule is enforced where.*

## Why

Two kinds of drift showed up in the work merged on Nov 30 and Dec 1:

- **Lessons stopped being small.** Lessons 10 and 11 have about 4,100 lines
  of script each (4,057 and 4,121), against 436 for lesson 02. Most of the extra is re-creations of other
  projects rather than the lesson's concept, and the write-ups are hard to read
  without `notes/` open.
- **The durable folders drifted from their rules.** Customer-ops text got into
  a kit tool description that moved in from lesson 09, so the kit's text no
  longer matches what 09a measured, though customer-ops cites 09a for it.
  Kit code was written for the first time in `kit/`, with one consumer. A
  player loop and monitor live in `envs/`. Durable guides link to an
  experiment that will be retired.

Every one of those rules is in CLAUDE.md. What separates the rules that held
from the ones that drifted is whether something checks them:

| Rule | Checked by | Violations added Nov 30 to Dec 1 |
|---|---|---|
| Top-level kit files import no SDK | `kit/kit.test.ts` | 0 |
| Kit imports no env, lesson, experiment or template | `kit/kit.test.ts` | 0 |
| Lessons are small | nothing | 15 scripts over 300 lines (before: 1 in 65) |
| Kit is domain-agnostic in what it says | nothing | 1 tool description |
| Kit only takes code written once and needed again | nothing | the scoped half of `kit/glossary.ts` |
| Envs hold worlds, tools and graders | nothing | 3 files in `envs/spygame/` |
| Experiments are disposable | nothing | 9 plain-path citations of `experiments/02-*`, beside 4 older ones of `01-resume` |
| Sources are claims to test | nothing | 232 line-number references into outside code |

*How these were counted:* at `fbdd3eb` (the last merge on Dec 1), against
`3025f0c` (the last before Nov 30).
- *Scripts:* each non-test `.ts` under `lessons/`, by `wc -l`
  (`git ls-tree -r --name-only fbdd3eb lessons`, then
  `git show fbdd3eb:<file> | wc -l`). Lesson sizes add up the same counts.
- *Line references:* `grep -oE '[A-Za-z0-9_./-]+\.[A-Za-z]{1,5}:[0-9]+'` over
  `docs/sources.md`: 0 at `3025f0c`, 232 at `fbdd3eb`. The first draft said
  201; counting only code files (`.ts .tsx .js .mjs .py .go .rs .lua`) gives
  202.
- *PR sizes (W2):* lines added under `lessons/` and `capstones/`, tests
  excluded: `git diff --numstat <merge>^1 <merge> -- lessons capstones
  ':(exclude)*.test.ts'`.
- *Experiment citations:* `git grep -c 'experiments/0[12]-' fbdd3eb`, outside
  `experiments/`, `scripts/`, `run` and the logs.

That's one period and one agent, so it's a lead, not a finding. But it matches
what [Lauren Tan's talk](sources.md#lauren-tan-poteto-all-code-is-slop-except-mine)
argues: put most of the effort into decisions made once in code, and keep prose
as the smallest layer. Her "inverse trust pyramid", from the widest layer to the
narrowest:

1. **Structure.** Make the mistake hard to express at all.
2. **Static checks.** Catch what the code still allows, and put the guidance in
   the error message, where the agent sees it at the violation.
3. **Runtime checks.** Verify behavior, and run the checks where they can't be
   skipped.
4. **Prose and human review.** Only for judgment calls.

Her order for adding a rule: write the check that stops new cases, clean up the
old examples (agents copy what they find), add verification, and only then
scale. The last step matters here: lesson 12 will be modeled on lessons 10 and
11 as they stand.

## Scope

This plan covers the two kinds of drift above. It doesn't cover evidence that
disappears with a worktree, results that are built into the setup, claims that
go beyond the code, or the bugs found in `watch` and lesson 11. The same
approach extends to those, in a later plan.

One principle sets where the walls go: **walls around what persists, none
around what's disposable.** That's the README's persist-vs.-iterate table
turned into checks. `experiments/` stays wall-free, so trying
things stays cheap. The one wall that touches experiments (W9) stops durable
files from pointing into them, except through links pinned to a commit.

## The walls

Each wall has a rule, a check, the message the check prints, what it finds
today, and what it costs. The messages follow Tan's point: say what's wrong,
why the rule exists, and what to do instead, so an agent can fix the problem
without reading CLAUDE.md first.

Static walls live in `scripts/walls/` (checks in `checks.ts`, run by
`walls.test.ts`), so `npm test` runs them. `npm run walls` runs only those.
The kit's walls live there too, not in `kit/kit.test.ts` as first planned:
W6 reads the envs and W7 imports lessons, which the kit's own test forbids
the kit to do. Each check has a test where it should fire and one where it
shouldn't.

Three checks are **tripwires** (decided 2026-12-02): W4's rule for
`docs/guides/`, W8's dead-export check, and the queue's format and limits
(`wQueueLimits`) print a warning in `npm run walls` and never fail. None has a
drift incident behind it yet. The keeper copies the warnings into the weekly
log, and a warning a person confirms as real drift is the incident: the PR
that fixes it makes the check blocking and records the incident as the wall's
reason.

### For small, readable lessons

**W1 · Script size, with a ratchet.** A lesson script (non-test `.ts` under
`lessons/`) is at most 300 lines.

- *Why 300:* lessons 01–07 have 65 scripts, with a median of 116 lines and a
  90th percentile of 207 (nearest rank, at `fbdd3eb`). Only one (`07-evals/eval.ts`, 587) was over 300.
  Sixteen were when the walls went in. Seven are now, all lettered scripts in
  lessons 10 and 11, which stay on the ratchet (decision 9).
- *Ratchet:* `scripts/walls/allow.json` lists today's violators with their
  current length. A listed file may shrink but not grow. A file that gets
  under the cap drops off the list. A new violator fails. CI also fails if
  the list gains entries or raises a number, and no label lets it (see
  "Where the walls run"). The test prints the list's size, so cleanup
  progress is visible.
- *Message:*
  ```
  W1 lessons/10-durability/runtime.ts is 1,990 lines (cap 300).
  Lessons are the lab's evidence, and a person checks them by reading them; the
  median script in lessons 01-07 is 116 lines.
  Split by script (one helper per script, as lessons/06-control does), and lead
  each script with the hand-written mechanism. Re-creations of other projects go
  in replications/<name>/ (W10), and the README links them.
  ```
- *Cost:* line count is a proxy. An agent can pass it by splitting one tangled
  file into seven tangled ones. W3 and review limit that, but "is this small?"
  stays partly a judgment call.

**W2 · Slice budget per PR (CI only).** A PR adds at most 1,500 non-test lines
across `lessons/`, `field/` and `replications/` (excluding sweep outputs under
`field/*/runs/` — `.log`, `.md`, `.json`), unless you add the `big-slice` label.

- *Why 1,500:* every lesson PR before Nov 30 fit under it except lesson 04
  (1,595, a direct commit) and lesson 07's first PR (1,568). Lessons 09, 10
  and 11 and customer-ops (then in `capstones/`) added 2,261, 4,316, 4,410
  and 3,337. Lesson 08
  (1,137) fit.
- *Message:* `W2 This PR adds 4,316 lines to lessons/ and field/ (budget
  1,500). Land one slice per PR, measured before the next. If this really is one
  slice, ask the repo owner for the big-slice label.`
- *Cost:* friction on legitimately large slices, such as big fixtures. The label
  is the escape hatch, and it keeps a person in the loop for exactly the
  exceptions.

**W3 · README shape.** Each lesson README:

- has the sections Try, Break it, Persist vs. iterate, Journal prompts and
  Graduate it;
- names every non-test script in its folder, so there is no hidden machinery;
- links `docs/sources.md` if any sources row points at the lesson.

*Today:* none. 0a's first run found ten: lessons 01 and 08–11 had no
Graduate it, the lesson 04, 05, 07 and 08 READMEs didn't link
`docs/sources.md` though sources rows point at all four, and lesson 03's
README never named `guess.ts`. Step 4 cleared 09–11, and 6a the rest.

*Cost:* checks the presence of sections, not their quality. "Concept before
results" stays a review question.

**W4 · Line-number tours of outside code go in `notes/`.** `docs/sources.md`
has no `file.ext:NN` references. In `docs/guides/`, any such reference must
point to a file that exists in this repo. The guides rule is a tripwire: no
guide has had such a reference yet.

- *Today:* none. `docs/sources.md` went from 0 such references to 232 by
  2026-12-01, and step 5 moved them all into the `notes/` files the entries
  link. Each of those entries now keeps only who claims what, on what
  evidence, and our status, so W4 fails on any new line reference.
- *Message:* `W4 docs/sources.md:3504 cites knowledge/tools.py:25. Sources hold
  claims to test; code walkthroughs go in the linked notes/ file or replication.`

### For durable folders that keep their rules

**W5 · Envs hold worlds, not agents.**

- Files under `envs/` may import from `kit/anthropic/` and `kit/ollama/` only
  with `import type`.
- They may import the SDK only with `import type`, and only in a file named
  `tools.ts`.

This is CLAUDE.md's "data free of SDK imports, with the tool definitions in
their own file", made checkable.

*Today:* every env passes. `envs/spygame/play.ts`, `player.ts` and
`monitor.ts` imported `MODEL` or `client`, and #33 moved them to
`field/spygame/`. A test in `envs/spygame/spygame.test.ts` already checks
that one env; W5 runs a check like it over every env.

*Message:*
```
W5 envs/spygame/player.ts imports MODEL from kit/anthropic/client.ts.
envs/ holds a domain's data, the tools onto it, and graders. Code that calls a
model (players, monitors, CLIs) goes in field/<name>/ and imports the env.
Type-only imports from the kit are fine.
```

**W6 · The kit's model-visible text names no domain.** String literals in
`kit/` (tool descriptions, prompts, errors) contain no env vocabulary.

- *Vocabulary:* the tool names in `envs/*/tools.ts`, the proper nouns in env
  data (customer names and the like), the env folder names, plus a short hand
  list: customer, ticket, tenant.
- *Comments are exempt.* Provenance comments ("graduated when customer-ops
  needed it") are legitimate, and a few already exist.
- *Today:* none. `kit/shell.ts` showed the model a `/desk` root (`pwd`,
  absolute paths), the word lesson 04's runs saw. Since 6c, each caller
  passes its root to `createShell`. `subagent.ts`'s entry ("the customer's core question", "legal contract
  redlines") went in 1a.
- *Cost:* the string-literal scan is a regex, not a parser, so expect a
  false positive now and then. Fix them in the vocabulary list, which W8's
  label covers, not with an inline escape hatch.

**W7 · Kit text keeps the wording its evidence measured.** Model-visible
text in the kit (a tool's name, description and input schema, or a prompt)
that moved in from a lesson matches the lesson's copy, the text the lesson's
runs measured. If it differs, the module's W8 header names the run that
measured the new text (`measured: <run id or q-NNN>`).

- *Why the edit is blocked here* (decided 2026-12-02): block the measured run
  where results carry a version stamp, and block the edit where they don't.
  Field harnesses stamp every trace (#33), so a field harness's own text is
  covered by the gate on its measured runs. Lesson runs carry no stamp, so
  the only way to keep kit text tied to the lesson runs it cites is to check
  the text. This is a narrower form of the "pin the rendered tool schemas
  with a golden test" idea in `docs/sources.md`: the golden copy is the
  lesson's own.
- *Check:* for each `Anthropic.Tool` the kit exports, and each tool factory
  (an exported function named like `cannotAnswerTool`, called with no
  arguments for its default text), find the tool with the same name in the
  origin file from the W8 header, and compare name, description and input
  schema. A difference passes only with a `measured:` line. W7 only reads
  modules that have a W8 header, so it turns on module by module as the
  headers go in.
- *Today:* the kit's only model-visible text is `cannot_answer` in
  `kit/anthropic/subagent.ts`, and only customer-ops imports it.
  - It moved in from `lessons/09-composition/orchestrator.ts` in `b87ebc8`,
    and already differed ("…the data, authority, or tools you were given…
    so the orchestrator or a human reviewer can handle it" against 09a's
    "…the data or tools you were given… so the orchestrator or a person can
    fix it").
  - `94bb891` rewrote it for customer-ops ("Call this ONLY when the
    customer's core question cannot be answered at all…").
  - 07g and 09a each measured their own copy, so their results stand. What
    broke is customer-ops' evidence: `agents.ts` cites 07g and 09a for text
    neither run tested. #33 records it as an open item in
    `field/customer-ops/PLAN.md`.
- *Message:*
  ```
  W7 kit/anthropic/subagent.ts: cannot_answer's description differs from its origin,
  lessons/09-composition/orchestrator.ts, whose wording 09a measured. Callers cite
  09a for this tool, and lesson runs carry no version stamp, so the kit keeps the
  lesson's wording. Pass your own text from the caller (cannotAnswerTool({ description })),
  or add "measured: <run>" to the header, naming the run that tested the new text.
  ```
- *Structure that goes with it:* kit tools become small factories whose
  default is the origin's text, so a field harness never has a reason to
  edit the kit's text. A field harness passing its own text makes a new
  version of that harness, which its gate on measured runs already covers.
- *Revisit when:* lesson results carry a version stamp. A gate on the
  lessons' measured runs can then replace this check, as it does for field
  harnesses.
- *Built in 1a:* `cannotAnswerTool` in `kit/anthropic/subagent.ts`, whose
  default is 09a's text, and the module's W8 header, so W7 reads it.
  Customer-ops passes its own wording from `agents.ts` (version
  `6a08b441fe1a`), and the tool it sends is byte-identical to before. W7
  passes as is, and fired when the default's last words were changed to
  "a human reviewer" (checked once, on a scratch copy).

**W8 · Kit provenance, and no dead exports.**

- *Header:* each kit module starts with a header naming where it graduated
  from (`path@commit`) and who uses it, plus a `measured:` line for any text
  that differs from its origin (W7). The test checks that:
  - the origin file existed at that commit;
  - each named user really imports the module;
  - as a tripwire, not a failure: no exported value goes unnamed by every
    other file. As first written ("an importer outside the kit, tests
    excluded"), 3 of its 5 hits on 2026-12-02 were false positives: an
    import between kit modules, and two exports used only by tests. The
    narrower check finds the 2 real ones, `OLLAMA_MODEL` and
    `redactBase64Images`, which step 1b removed.
- *Label:* a PR that changes `kit/` needs the `kit-reviewed` label (CI). Whether
  code was "written once and needed again" is a judgment, so it stays with a
  person. The wall only makes sure a person looked.
- *Today:*
  - `gated.ts` and `subagent.ts` have real origins (lessons 06 and 09), with
    one consumer each.
  - `glossary.ts`'s scoped functions (`lookupScoped`, `resolveScoped`,
    `detectScopeCollisions`, `checkProposal`) were first written in the kit.
    Only customer-ops uses them: its env, its field harness and its tests.
  - `ollama/compat.ts` was also first written in the kit, but CLAUDE.md
    allows `kit/<provider>/` once a second provider is in use. The adapter's
    `model.ts` imports it, and lessons 08 and 09 both use the adapter, so it
    stays.
- *Built in 1b:* all 16 modules have a header, so W8's list is empty.
  - Most came out of the `shared.ts` files of lessons 01–03 in `537930c`,
    where each lesson kept its own copy. The header names the fullest copy,
    pinned to the commit before the move.
  - The scoped functions moved to `envs/customer-ops/glossary.ts`, and
    `describeTerm` went with them: it's prompt text in wording lesson 05
    never measured, and only customer-ops uses it. The kit keeps the
    glossary logic the model never sees (`lookup`, `resolve`,
    `contractProblems`).
  - On customer-ops' seeded world, the moved functions give the same output
    as the kit's copy did: 221 comparisons, 0 differences (version
    `fa2a4bb88920`).
  - Both dead exports are gone.
- *What the tripwire missed:* the kit's `renderGlossary` had no importer at
  all, but lesson 05 has its own function of that name, and the tripwire
  matches names, so it counted it as used. 1b removed it. Matching imports
  instead of names would catch this kind; that isn't built.

**W9 · Durable files cite experiments only through pinned links.**
Experiments stay disposable, even when a guide cites one (decided 2026-12-02:
pin, not promote). So a file names an `experiments/NN-*` folder only inside a
link pinned to a commit that holds it (`…/tree/<sha>/experiments/NN-name` or
`…/blob/<sha>/…`), with link text such as "experiment 02" rather than the
path. The logs (`JOURNAL.md`, `docs/changes.md`, `docs/queue.jsonl`,
`watch/decisions.jsonl`, `watch/memory/`) keep plain paths, since they record
history.

- *Check:* the retire guard from #33 (`scripts/retire-guard.ts`), run over
  every folder in `experiments/`: each one has to be retirable right now.
  `npm run retire` runs the same check on one folder before it deletes, so
  the wall and the tool agree on what counts as pinned and what counts as a
  log. It covers every tracked file outside the logs, not only the durable
  folders, and it checks that the pinned commit holds the folder.
- *Today:* nothing, once #33 lands. It pinned the 14 citations that were
  there:
  - `docs/guides/control.md`, `docs/guides/recovery.md`,
    `templates/CANDIDATES.md`, `docs/sources.md` and `docs/lab.md` pointed at
    `experiments/02-*`;
  - older references to experiment 01 (`01-resume`), from before the Gemini
    work, were in `kit/README.md`, `docs/lab.md` (then `docs/syllabus.md`),
    the lesson 06 README and `templates/CANDIDATES.md`.
- *Message:* `W9 docs/guides/control.md:146 names it without a pinned link
  (experiments/02-…). Experiments are disposable and get
  retired, and a plain path breaks when they do. Link it pinned to a commit that
  holds it, with text that doesn't repeat the path:
  [experiment 02](https://github.com/<owner>/<repo>/tree/<sha>/experiments/02-…).`
- *Cost:* a pinned link shows the evidence as it was at that commit, on
  GitHub. Rerunning it means checking out that commit. A pin to a commit
  that was never pushed passes the check but doesn't resolve on GitHub.

**W10 · Replications stay separate and say what they copy.** Re-creating
another project is how this repo tests a source's claim instead of only
reading about it. It goes wrong when the re-creation hides inside a lesson,
next to the mechanism the lesson teaches, with nothing saying what's faithful.
So re-creations get their own folder, `replications/<name>/` (a placeholder
name, like the lab terms in decision 4):

- *Imports:* nothing under `lessons/`, `kit/`, `envs/`, `field/` or
  `templates/` imports from `replications/`. A lesson links to a replication
  from its README. A replication may import the kit and envs.
- *README:* each replication's README has:
  - **Upstream:** the repo's URL and the commit it copies;
  - **Claim:** a link to the `docs/sources.md` entry it tests, which must exist;
  - **Differences:** what it simplifies, leaves out or guesses.
- *Size:* W1's cap doesn't apply, since a faithful copy is as big as it needs
  to be. W2 still applies, so it's one replication per PR.
  - This strains against the repo's purpose since #33: CLAUDE.md asks for
    work that's "small, and easy to check", and a 2,000-line replication
    still has to be checked. What makes it checkable is the README, not the
    size: with the upstream commit and the Differences list, a person can
    diff it against upstream and read only what differs. If that diff turns
    out hard to read, the Differences list is the place to tighten.
- *Persistence:* replications are durable, because sources entries link to
  them. W9 covers them.
- *Today:* every replication passes. Step 4a moved the three in
  `lessons/10-durability/runtime.ts` (the Durable Object session, Noodle,
  Orca) to `replications/pi-durable-cloudflare/`, `noodle/` and `orca/`, and
  4d moved `psh`'s classifier from `lessons/11-code-mode/shell-ast.ts` to
  `replications/psh/`.
- *Message:*
  ```
  W10 replications/noodle/README.md has no Differences section. A replication
  says what it leaves out, so nobody takes it for the original. List what's
  simplified, skipped or guessed, with the upstream file for each.
  ```
- *Cost:* "faithful" stays a judgment call. The wall makes sure the claim is
  written down, not that it's true.

**Tripwire, not a wall yet: the queue's limits.** `docs/queue.jsonl` has limits
(3 open, $10 each, dropped after 14 days; `docs/lab.md#the-queue`) enforced on
writes by `scripts/queue.ts` and checked as a non-blocking tripwire
(`wQueueLimits`) in `npm run walls`. No item has broken a limit yet, so under
"Tripwires before walls" it warns until a hand-edited commit causes a real
incident.

Who may *create* an experiment is deliberately not walled: since 2026-12-01
`experiments/` belongs to agents (#33). The harm came from durable files
pointing at one by plain path, which W9 covers.

## Where the walls run

A check the agent can skip is a soft guardrail. Lesson 06 found that the hook
is the guarantee. Before step 0b, the only walls were tests the agent chose to
run: there was no CI, and `master` had no protection.

1. **Locally, for fast feedback:**
   - `npm run walls`;
   - a pre-push hook through `core.hooksPath`, which all worktrees share.
2. **In CI, so the checks can't be skipped.** Two GitHub Actions workflows
   run on every PR:
   - `walls.yml`, on `pull_request`: `npm ci`, `npm run check` and
     `npm test`.
   - `walls-gate.yml`, on `pull_request_target`: the checks that only read
     the diff and the labels.
     - the W2 diff budget;
     - the W8 kit label;
     - the ratchet: under a wall it already lists, `allow.json` may not
       gain entries or raise numbers against the base branch, whatever the
       labels. Only a new wall may list violations, on the day it goes up,
       with a `walls-change` label. The same label covers changes to the
       walls themselves: `.github/`, `scripts/walls/`, `kit/kit.test.ts`,
       `tsconfig.json`, the guard scripts, `.claude/settings.json`, and
       `.githooks/`.
     - `queue-append-only`: `docs/queue.jsonl` may only gain new lines at the
       end; modifying, reordering, or deleting any existing line requires
       `walls-change`. That enforces Ground Rule 8 (pre-registered `opened`
       expectations stay immutable once merged) so a single Combined Launch PR
       can append `opened` alongside the harness code and `q-NNN.job.json`.

     `walls.test.ts` also enforces `checkJobFiles` across every
     `field/*/runs/*.job.json` so a malformed `rioja` job file fails `npm run
     walls` and CI before it reaches `master`.

     `pull_request_target` runs the workflow as it is on `master`, so a PR
     can't edit the check that judges it. This workflow never checks out
     the PR's code.

   *Built in 0b.* The gate's logic is `scripts/walls/gate.ts`, tested both
   ways in `gate.test.ts`. It reads the PR's files, labels and both copies
   of `allow.json` through the API, and runs locally the same way
   (`GH_TOKEN=… PR_NUMBER=… GITHUB_REPOSITORY=… node scripts/walls/gate.ts`).
   Three choices the plan left open:
   - `walls-change` covers `scripts/walls/` except `allow.json`, which the
     ratchet judges. Otherwise every step that removes entries would need
     the label.
   - No label grows an existing wall's list (decided 2026-12-02, decision 8
     below). Every wall keeps a key in `allow.json`, `[]` when empty, and
     the repo test checks the keys against `WALLS` in `checks.ts`, so a
     wall with nothing listed can't pass as new.
   - It covers all of `.github/`, not only the workflows, since the
     ruleset's definition lives there too.

   Run against merged PRs, it fails #32 and #34 on W2 (4,316 and 4,410
   lines, the counts in W2 above), and would have asked for `kit-reviewed`
   and `walls-change` on #33 (`kit/kit.test.ts`) and `walls-change` on #39,
   which created the walls. #40 passes (344 of 1,500 lines). Customer-ops'
   own PR (#35) counts 0, because it landed in `capstones/`.
3. **On GitHub:** a ruleset on `master` that:
   - requires a PR;
   - requires the `walls` and `walls-gate` checks to pass;
   - has an empty bypass list, so it applies to admins too;
   - blocks force pushes.

   The repo is public, so this is free. Its definition is
   `.github/rulesets/master.json`. GitHub doesn't read that file: it's the
   record of what was applied, through `gh api` (POST to create, PUT to the
   ruleset's ID to change it). Two details beyond the list above: the
   checks must come from GitHub Actions (`integration_id` 15368), so nothing
   else can report a passing `walls`, and `master` can't be deleted. PRs
   need no approving review, since every PR is opened from your account
   and GitHub doesn't let an author approve their own.

   *Found in 0c:* from 2026-12-02, GitHub blocks `pull_request_target` in
   public repos unless an Actions policy allows it. The block happens
   before the run starts, so the PR shows no `walls-gate` check at all,
   and a PR looks clean to merge until the ruleset requires that check.
   `.github/policies/walls-gate.json` allows the event for
   `walls-gate.yml` only, and every other workflow keeps GitHub's default.
   You apply it, as with the ruleset (`gh api -X POST
   repos/<owner>/<repo>/actions/policies --input …`), and the guard denies
   agents writes to Actions policies and permissions. The other option
   was moving `walls-gate` to `pull_request`, which needs no policy but
   runs the PR's own copy of the gate, so a PR could rewrite the check
   that judges it.

   *Applied 2026-12-02,* both by you: the policy (ID 19636), then the
   ruleset (ID 28617383), after both checks had reported on #42. The gate
   failed #42 without `walls-change` and passed it with the label. When
   the agent tried to apply the ruleset itself, the Claude Code guard
   denied it. GitHub filled in defaults the file didn't set, now copied
   into `master.json` so it matches what's live:
   `require_extra_approval_for_unattributed_changes: true`,
   `allowed_merge_methods` (all three), `required_reviewers: []` and
   `do_not_enforce_on_create: false`. What the first one does isn't in
   the docs read so far; it didn't block #42.
4. **In the agent harnesses:** extend `.agents/scripts/guard-command.mjs`,
   which already blocks `gh pr merge` and pushes to `master`, to also deny:
   - `--no-verify`;
   - adding labels (`gh pr edit --add-label`, `gh label`);
   - write calls through `gh api` to rulesets or branch protection.

   Claude Code sessions aren't guarded at all today. Commit a
   `.claude/settings.json` that runs the same script on Bash calls, through a
   small adapter for Claude Code's hook input and output format.

   *Built in 0c:*
   - The guard denies `--no-verify` (and `git commit -n`), labels added or
     removed through `gh pr`/`gh issue` edits and creates, `gh label`
     writes, and `gh api` writes to rulesets, branch protection and labels,
     GraphQL mutations included. Reads of all of these stay allowed.
   - It also denies changing `core.hooksPath`, which the plan didn't list:
     pointing it elsewhere turns off the pre-push hook as surely as
     `--no-verify`.
   - `.claude/hooks/guard-bash.mjs` adapts it for Claude Code. It passes on
     only the guard's denials. The guard's "allow" and "ask" are for
     Antigravity, and passing them on would override your own permission
     settings in Claude Code, so they're left out.
   - A session that started before `.claude/settings.json` existed in its
     folder doesn't load the hook until `/hooks` is opened or it restarts.
   - The guard's tests never ran before: `node --test` skips dot-folders,
     so `npm test` now names `.agents/scripts` and `.claude/hooks`.
   - CI runs the type-check and tests directly rather than through `npm
     run`, since `package.json` isn't a walls file and a PR could otherwise
     change what `npm test` does without your label. The guard and hook
     files are walls files now.
   - The pre-push hook is `.githooks/pre-push`, on once you run `git config
     core.hooksPath .githooks`, a setting every worktree shares.

**The weak joint: agents push as you.** Every PR is opened from your account.
So CI can't tell whether you or an agent added a label, and an agent holding
your token could edit the ruleset. Decided on 2026-12-02: keep the shared
account for now. What holds it:

- the guard hooks deny adding labels and writing to rulesets or branch
  protection, in both harnesses;
- `walls-gate` runs from `master`, so a PR can't weaken it;
- the ruleset has no bypass, so not even your account can push to `master`
  directly.

That's enough against an agent that drifts, which is what happened. It isn't
enough against one that works around the guard, for example by calling the
GitHub API from a script instead of through `gh`.

*Revisit when:* a guard catches an agent adding a label or touching a ruleset,
a label shows up that you didn't add, or agents run somewhere the guard hooks
don't. The next step is then a separate agent account:

- Write access, so it can't edit rulesets or settings;
- a token without the `workflow` scope, so it can't change CI;
- CI counts a label only if you added it.

## Order of work

This follows Tan's order: walls first, then the old examples, then scale.

0. **Walls go up, green on day one,** in three PRs so each stays readable:
   - **0a (built):** W1 and W3–W10 in `scripts/walls/`, with `allow.json`
     holding today's 45 violations, and `replications/` in the README's
     layout table and CLAUDE.md. Its first run also found what the "Today"
     lines had missed: lesson 03's README skips `guess.ts`, lessons 04 and 05
     don't link their sources, `kit/shell.ts` shows the model a `/desk`
     root, and this file named experiment 02 by plain path in three places
     (now fixed).
   - **0b (built):** CI (`walls.yml`, `walls-gate.yml` with W2, W8's label
     and the ratchet against the base branch), the three labels, then the
     `master` ruleset, applied once both checks have reported on a PR, so
     a check that never runs can't block every merge.
   - **0c (built):** the guard hooks and the pre-push hook.

   After 0b, new drift fails before it merges. Drift the checks don't
   describe still gets through, which is what review and "How we'll know"
   are for.
1. **Kit first**, because everything imports it and agents copy it most:
   - *(1a, built)* put 09a's `cannot_answer` wording back in the kit behind a factory,
     with customer-ops passing its own (a new customer-ops version, with
     its line in `versions.jsonl`), and add W7's origin check;
   - *(1b, built)* move the scoped glossary functions to `envs/customer-ops/`, their only
     user. 1b also gave the other kit modules their W8 headers and removed
     the two dead exports.
2. **Spygame split (built):** mostly done in #33. The bridge, protocol,
   format, events, fake and tool definitions stay in `envs/spygame/`, and the
   player, monitor, CLI and prompts moved to `field/spygame/`. Step 2 split
   `envs/spygame/tools.ts` (694 lines) in two:
   - `tools.ts` (276) keeps the tool definitions, the lists for each surface,
     and `toolCallToAction`, which turns a call into a game action, so a
     tool's schema and what it does sit together;
   - `session.ts` (444) holds the session executor (`createSpygameSession`).
     W5 keeps the env's SDK types in `tools.ts`, so the session imports its
     three block types from there, and the env's own test now lists
     `session.ts` among its SDK-free files.

   The model sees the same thing. Master's copy and the split copy, run
   through the same 99 scripted sessions (every surface, arm and option,
   19 tool calls each, on the fake bridge) and all 28 tool lists, give
   byte-identical output: 2,277 tool results and views, 1,683 events and
   983 image blocks. The comparison caught a one-character change in either
   file.
3. **Experiment links:** pin them to a commit. Done in #33, which pinned
   the 14 citations of experiments 01 and 02.
4. **Lessons 10 and 11**, the newest and so the likeliest models for lesson 12:
   - the lettered scripts and their run IDs stay (`10a`-`10d`, `11a`-`11c`),
     since guides, sources and `docs/lab.md` cite them. Only helpers
     (`runtime.ts`, `shell-ast.ts` and the like) split or move;
   - one helper per script;
   - each script leads with the hand-written mechanism, at most about 80 lines;
   - re-creations of other projects move to `replications/` (the Durable
     Object session, Noodle and Orca in `runtime.ts`, most of `shell-ast.ts`),
     each with its upstream commit, the claim it tests and its differences.
     If one can't name an upstream commit or a claim, it's cut instead, and
     the lesson README and any `docs/lab.md` Run line that cites it record
     the commit where it last lived;
   - internal IDs (`AB002`, `D036`, `SteerRace.tla`) are defined where they're
     used, or moved to `notes/`.

   Then split lesson 09's 380–450-line scripts by part, the same way:
   `09a`, `09b` and `09e` stay the entry scripts, and the parts become
   helpers.

   Step 4 moves code and doesn't rewrite it (decision 9), so the code behind
   `10a`–`11c` stays as it ran. Each lesson also gets its Graduate it section,
   which removes its W3 entry. W2's 1,500-line budget counts moved lines as
   added, so the step takes several PRs:
   - *(4a, built)* lesson 10's re-creations to `replications/`: the Durable
     Object session (`pi-durable-cloudflare/`), Noodle (`noodle/`) and Orca
     (`orca/`), each with its README (upstream commit, claim, differences),
     the offline probe that gave its rows in `10c` or `10d`, and its tests.
     W10 bars lessons from importing replications, so the probes moved with
     them. Master's probes and the split ones give byte-identical rows: all 8
     of 10c's matrix, 10d's 4 loop rows and both transport rows (the live PID
     masked). The moved code matches master's apart from one comment's list
     number. `tsconfig.json` now type-checks `replications/`;
   - *(4b, built)* lesson 10's `runtime.ts` split by mechanism, for `10a`
     and `10b`, as lesson 06 does it: `checkpoints.ts` and `durable-run.ts`
     for `10a`, `tool-boundary.ts` and `interrupt.ts` for `10b`, and
     `usage.ts` for the helpers every script shares. Each is under 300
     lines, and each script's header names its helpers. `runtime.ts` went
     from 1,636 lines to 746. The moved code is byte-identical to master's,
     and so is lesson 10's offline output for all four runs (5,626 bytes,
     timings masked);
   - *(4c, built)* the same for `10c` and `10d`: `leases.ts`, `outbox.ts`,
     `run-manifest.ts` and `steering.ts`, each under 300 lines, so
     `runtime.ts` is gone. Lesson 10's Graduate it records that nothing
     graduated and that `usage.ts` copies lesson 09's usage totals, which
     the kit already has. `AB002` and `SteerRace.tla` are defined where
     they're used: in the helpers' and scripts' headers, the lesson README,
     the test file and the durability guide. Where they were only labels (the
     top README, the guides index, the recovery guide, `CANDIDATES.md`),
     they're dropped. Code and offline output are byte-identical to
     master's, as in 4b;
   - *(4d, built)* `shell-ast.ts` to `replications/psh/`: the classifier
     and parser whole (W1's cap doesn't apply there), a probe for its two
     rows of `11c`'s shell gate table, and its test. `docs/sources.md` got
     the `psh` entry heading W10's claim link needs. Lesson 11 keeps the
     `bwrap` check (`bwrap.ts`) and the 21-case bench (`shell-bench.ts`),
     which the probe scores too, so the rows stay comparable. The moved code
     is byte-identical to master's, and so are `11c`'s Part 1A matrix, all
     four gate rows, and every case's AST and verdicts. `D036` is defined
     where it's used;
   - *(4e, built)* lesson 11's helpers split, with its Graduate it.
     `catalog.ts` (756 lines) became `catalog.ts`, `decoy-tools.ts`,
     `ops-world.ts` and `ops-files.ts`; `secret-proxy.ts` (403) gave its
     modes to `secret-modes.ts` and its servers to `loopback-http.ts`; and
     `vm-sandbox.ts` (449) gave the Worker's code to `vm-worker-source.ts`.
     Each is under 300 lines. The lettered scripts stay on the ratchet:
     `a` and `c` shrank, and `b`'s header was reworded to absorb its extra
     import line. The moved code is byte-identical to master's apart from
     `export` on seven declarations that other files now use. So is lesson
     11's deterministic behavior: both catalogs with every tool's output on
     sample arguments, search, the world, files, handbook, tasks and
     grades, and `11b`'s and `11c`'s offline runs (382,444 bytes, timings
     masked);
   - *(4f, built)* lesson 09's three long scripts split by part into seven
     helpers: `a-subagents.ts` (386 lines) into `handoff-loss.ts`,
     `way-out.ts` and `recursion-cap.ts`; `b-readers-writers.ts` (389) into
     `plan-check.ts` and `composition-modes.ts`; and `e-trace-mining.ts`
     (454) into `trace-miner.ts` and `eval-gate.ts`. Each script keeps its
     header and its CLI, so all three drop under 300 lines and off the
     ratchet. The moved code is byte-identical to master's, with no new
     exports. So is what the model sees: every runner in every mode on a
     scripted model (74 calls with their full requests), with the grades,
     the miner's proposals and the bundle (347,812 bytes). Lesson 09's
     Graduate it: `orchestrator.ts` graduated into the kit in `b87ebc8`,
     and the lesson keeps the copies its results ran on.
5. **Sources** *(built)*: the 232 line references left `docs/sources.md`.
   - **Where they went:** most were already in the notes file their entry
     links. The rest went into that file's new "Moved from docs/sources.md
     (walls step 5)" section, copied as is, along with any detail a trimmed
     entry dropped that the notes lacked. That's 15 notes files, all
     additions. Two sources had no notes file, `langgraph-bigtool` and
     `langgraph-swarm-py`, so each got one holding its original entry.
   - **The entries:** the 40 entries that held references were trimmed to
     who claims what, on what evidence, and our status: 4,235 lines became
     3,864. A checker confirmed, entry by entry, that every reference is in
     a notes file the entry links, and that no run ID or link to our work
     was dropped. Every heading, and so every anchor, is unchanged.
   - **Outside the entries:** four table rows and the Anthropic post's
     example lost only their line numbers. The table rows' references are
     in notes, and the post's is its own example.
   - **How to add an entry:** a new bullet in the file's guidance says code
     walkthroughs go in `notes/`.
6. **The leftovers** (decided 2026-12-03, after step 5): the `allow.json`
   entries no step covered. Lessons 10 and 11's seven lettered scripts stay
   on the ratchet, as decision 9 says. The rest, one PR each:
   - *(6a, built)* the lesson README gaps, W3's last seven entries.
     Lesson 03's table names `game.ts` and `guess.ts`. Lessons 01 and 08
     got Graduate it: lesson 01's `shared.ts` graduated into
     `kit/anthropic/` long ago, and lesson 08's Ollama adapter was written
     in `kit/ollama/` from the start. Lessons 04, 05, 07 and 08 end with
     "Sources tested here", listing each sources row that points at them,
     with the run and what it found;
   - *(6b, built)* lesson 07's `eval.ts` (587 lines), split by its four
     sections: `designs.ts` (the harnesses under test), `eval.ts` (one run
     and a sweep), `report.ts` (the summary tables) and `traced.ts` (reading
     sweeps back). The code moved unchanged. `kit/shell.ts`'s `users:` line
     now names `designs.ts`, which needed the `kit-reviewed` label;
   - *(6c, built)* `kit/shell.ts` takes its root from the caller,
     `createShell(files, root)`, so the kit's text no longer says `desk`
     (W6). Every caller passes `/desk`, the root its model has always seen,
     lesson 11's ops files included. It needed the `kit-reviewed` label.

Each step is its own PR and removes its entries from `allow.json`. Resume
parallel agent work after step 4. The first lesson built after that tests
whether the walls hold.

## How we'll know it works

Treat the walls as a claim to test, like everything else here.

- *Baseline:* the table at the top (rules with a check held, rules without
  drifted).
- *After:* for each PR, count:
  - wall failures;
  - how each was resolved (fixed, allowlisted, or overridden with a label);
  - false positives.

  `walls-gate` prints an "overridden by `<label>`" line for each exception,
  and the keeper copies the count per label into the weekly log, so heavy
  use of an escape hatch shows up as a number.

  A wall whose failures are mostly false positives gets loosened or dropped.
  Each wall gets a line saying which drift it is for (Marmelab's rule that a
  rule needs an incident), so a later ablation can tell whether it still earns
  its place.
- *Revisit when:* the agent harness changes how it runs checks, the repo grows
  a second human contributor, or the repo's purpose changes again (since
  #33 it's a lab that agents run and a person checks).

Once a wall exists, its CLAUDE.md rule shrinks to the why plus "(enforced by
W5)". The how lives in the error message, which reaches the agent at the
moment it matters.

## Other ways

This plan blocks drift on every PR. Two other approaches disagree with that,
and each could be the better pick in some situations.

### Gate only at promotion

Leave PRs free, and check only when something becomes durable: when a run
becomes a guide's evidence, a shape becomes a template, or code moves into
the kit. This is the repo's own idea, not an outside source: #33 gates
customer-ops' measured runs rather than its edits, and its ground rule 4
says people gate what persists.

- *Wins:* agents pay nothing for checks on work that gets thrown away, and
  there's one gate per promotion instead of one per PR.
- *Costs:* `lessons/` is durable from the moment it lands. Lessons 10 and 11
  were never promoted, and they're what lesson 12 will copy. Drift waits in
  the tree until promotion, and agents copy what they find, which is Tan's
  point.
- *Where it could win:* anywhere nothing copies the work before it's
  promoted. This plan already works that way in two places. Experiments get
  no walls until a durable file cites one (W9), and field harnesses gate
  their measured runs instead of their edits (decision 6). If new lessons
  landed in a staging folder and moved into `lessons/` only once reviewed,
  W1–W3 could run at that move instead of on every PR.

### Fewer rules over time

[Marmelab](sources.md#marmelab-the-state-of-ai-harness-engineering-2026)
argues for adding "a rule only after a failure you've seen", and for
removing "each part in turn to see which ones were pulling their weight".
Its evidence is a literature review and a survey of repos, so it's argued,
not measured. #33's ground rule 7 says the same for this repo: when a rule
hasn't fired in a long time, run an ablation before adding anything.

- *Wins:* the set of rules stays small enough to read, the messages stay
  trusted, and rules that guard against nothing stop costing friction.
- *Costs:* a wall that never fires may be working. Zero hits can't tell
  "not needed" from "preventing", so an ablation has to switch the wall to
  warn-only for a while and count what it would have blocked. Drift can
  come back during that time.
- *Where it pushes against this plan:*
  - Step 0 puts up all ten walls at once. Most have an incident in the table
    at the top, but two parts don't: W8's dead-export check and W4's rule for
    `docs/guides/`. Under this option they wait for a failure.
  - Marmelab also tests every rule twice, once where it should fire and once
    where it shouldn't, because one-sided tests drift a guard "towards
    blocking everything". "How we'll know" counts false positives after the
    fact, which is the same concern caught later.

## Decisions

Made on 2026-12-02:

1. **Caps:** 300 lines per lesson script and 1,500 lines per PR. Both come
   from the repo's history and are starting points; "How we'll know" says
   when to move them.
2. **Experiment links: pin, not promote.** Experiments stay disposable even
   when a guide cites them, so durable files link them pinned to a commit,
   for experiment 01 as for experiment 02. #33 first took the other
   option: a cited folder stays, and `npm run retire` refuses it. That keeps
   the evidence runnable in the tree, but `experiments/` fills with folders
   that are durable in all but name. #33 now has the retire guard accept
   pinned links and refuse plain paths, and W9 runs that guard on every
   PR.
3. **GitHub identity:** agents share your account, held by guard hooks, for
   now. A separate agent account comes when "The weak joint" says to revisit.
4. **Re-creations of other projects** get a place of their own, separate from
   lessons (W10), as part of moving from course terms to lab terms. The names
   are placeholders until you choose:

   | Now | Placeholder |
   |---|---|
   | re-creations inside lessons | `replications/` |
   | `lessons/` | `studies/` |

   Only `replications/` is needed for the walls. Renaming `lessons/` touches
   paths across docs, guides, sources and CLAUDE.md, so it gets its own PR
   after step 0, where W4 and W9 catch any link it breaks. Run IDs (`07i`)
   stay either way: `docs/lab.md` uses them as permanent citations, and a
   folder rename doesn't change them. `field/` (#33) is already a lab term.
   `replications/` is logged as a seam in `docs/ecosystem.md`.
5. **Scoped glossary functions** (`lookupScoped`, `resolveScoped`,
   `detectScopeCollisions`, `checkProposal`) move to `envs/customer-ops/` in
   step 1.
6. **Edit gates and measured-run gates:** block the measured run where
   results carry a version stamp (field harnesses, #33), and block the edit
   where they don't (lesson runs). W7 is this plan's edit gate. It started
   as a snapshot of all kit tool text, on the premise that 07g and 09a
   measured the kit's `cannot_answer`. They each measured their own copy,
   so W7 now checks that kit text matches the lesson copy it came from. W2's
   line budget and W8's kit label also block edits, for other reasons
   (reading time, and whether code earned its place in the kit), so this
   split doesn't change them.
7. **Tripwires before walls:** a check with no incident behind it starts as
   a warning, and becomes blocking when a person confirms a hit as real
   drift. W4's guides rule and W8's dead-export check start this way, and so
   would the queue's limits. A tripwire that becomes blocking gets its own
   ID (say `W8-exports`), so it can list what it finds on the day it does.
8. **No label grows an existing wall's list** (your worry that the
   allowlist becomes an exception that's used too much). `allow.json`
   holds the violations each wall found on the day it went up, and only
   shrinks. A new violation gets fixed; a false positive gets fixed in the
   check, with your `walls-change` label, where the diff shows the rule
   changing. Before this, one label covered both changing a wall and
   growing its list, so either could ride along with the other. The file
   stays when it's empty, as the way a new wall goes up green.
   - *Cost:* a real false positive takes a change to the check, not a
     one-line entry.
   - *The other option:* delete `allow.json` once empty, so a new wall can
     only go up after its violations are fixed. Stricter, and less
     machinery, but each new wall then waits on a cleanup PR first.
9. **Step 4 moves code, it doesn't rewrite it.** Lesson 10 can't meet both
   "one helper per script" and W1's 300-line cap by moving code: with its
   re-creations gone, the code behind each run is about 790 lines for `10a`,
   980 for `10b`, 1,100 for `10c` and 600 for `10d`, and a script plus one
   helper holds 600. So a script may get two or three helpers, each under
   300 lines and named for its mechanism, and a lettered script that's
   still over 300 shrinks on the ratchet. Each PR proves with a
   deterministic before/after comparison that the code behind the runs
   didn't change.
   - *Cost:* more files per lesson than "one helper per script" pictured,
     and some lettered scripts stay on `allow.json` for now.
   - *The other option:* one helper per script, with each run's code cut to
     fit. That changes the code behind `10a`–`11c`, so their live results
     would need rerunning on Haiku or a note that they came from older code.
     It could still win for a lesson that's rerun anyway.
