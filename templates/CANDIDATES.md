# Template candidates

A **template** is a whole harness shape you can fork and build on. It's one
of four layers, and each layer is reused in a different way:

| | `kit/` | `envs/` | `templates/` | `field/` |
|---|---|---|---|---|
| holds | mechanisms: the loop, traces, fakes, `measure` | one world: its data, tools and graded questions | a harness shape, wired from kit pieces | a shape plus a world: the thing you actually run |
| domain | agnostic | specific | agnostic, with marked gaps for a domain | specific |
| reused by | `import` | `import` | forking: `npm run new -- x --from <template>` | not reused: it's the end product |
| a change to the original | reaches every user | reaches every user of that world | doesn't reach existing forks | n/a |
| earns its place | code written once, needed again | a world needed by a second lesson, experiment or field harness | a shape built twice, with fake-model tests | it's the goal |

Dependencies point one way: field harnesses and templates import envs and the kit,
envs import the kit, and the kit imports neither (`kit/kit.test.ts`
enforces that last part).

### Import or fork?

The kit and templates are both general-purpose. What separates them is how
you customize them.

- **If everything you'd change fits in parameters, it belongs in the kit.**
  `runAgent` is in effect the tool-loop template, customized through its
  arguments (tools, the code that runs them, the system prompt, the turn
  limit).
- **If you'd have to change its structure, it's a template.** Where state is
  saved, where approval gates go, the order of steps: an option for every
  structural variation turns the kit into a framework.
- **Importing:** a fix reaches everyone, and so can a break. That's why the kit
  has tests and golden traces.
- **Forking:** you're free to change anything, but fixes don't flow back to
  the copies, and they drift from the template.

### Rules that follow

1. **Keep templates thin.** A template should be mostly wiring of kit pieces,
   with marked gaps where the domain plugs in: the tools, the code that runs
   them, graders, the prompt. The error-prone code stays in the kit, where it
   keeps getting fixed. A thick template copies its bugs into every fork.
2. **Domain code lives in `envs/`, not in the fork.** A domain is reusable
   within itself. Phase 2 has a player agent and a verification agent on the
   same game, forked from different templates, and both import
   `envs/spygame/`. The fork (in `field/spygame/`) holds only the glue and
   that agent's own prompt and policy.
3. **Don't define the domain interface ahead of time.** A template's gap for
   a domain will probably look like the `Model` seam in
   `kit/anthropic/fakes.ts`: something like `{ tools, execute, describe }`.
   Let the desk and the spygame show what they actually share before writing
   it down.
4. **Separate mechanism from data, inside domains too.** Lesson 05's glossary
   lookup and its contract check against the data are generic, and
   `glossary.json` is desk data. When Phase 3 needs a glossary, the mechanism
   moves to the kit and the data goes to `envs/customer-ops/`.
5. **Record where a fork came from.** Since forks drift, a fork should say
   which template and commit it was copied from, plus the SHA-256 hashes of the
   `kit/` files it transitively imports, so it can be compared against the
   template and kit later (`scripts/new.ts`, built 2026-12-03).

**The bar for promoting a candidate:** the shape has been built twice, and it
comes with fake-model tests (lesson 03), so you can check it without paying
for API calls.

**Each template's README covers:**
- when to use it, and when not to
- the loop's shape
- what it persists, what it derives, what's ephemeral
- a tradeoffs table, known failure modes, and how to run its tests
- which layers it owns and which it pins (see `docs/dependency-layers.md`)

---

## 1. Tool loop (promoted)

**Promoted in lesson 05: [`templates/tool-loop/`](tool-loop/README.md).**
Fork it with `npm run new -- my-agent --from tool-loop`. The notes below are
the candidate's history. The template's README has the current write-up.

The basic agent. Call the model; if it asked for tools, run them, append the
results and call it again. Stop when it stops asking, or when the turn limit
is hit.

- **Built so far:** three times, and used a fourth time by lesson 04.
  - `lessons/02-agent-loop/b-loop.ts` (hand-written)
  - `lessons/02-agent-loop/d-tool-runner.ts` (the SDK's runner)
  - `kit/anthropic/loop.ts` (the model injected as a parameter, with
    scripted and golden-replay tests in lesson 03). It started as
    `lessons/03-fake-model/loop.ts` and graduated when lesson 04 needed it.

  It met the bar, and the kit pieces it needed were in place, so it was
  promoted during lesson 05.
- **Persists:** the trace. **Ephemeral:** everything else.
- **Tradeoffs to write up:**
  - **Hand-written vs. the runner.** The hand-written loop gives you full
    control and every tool result passes through your code. The runner is
    less code, but you live with its choices:
    - it uses a message thread by default
    - it runs tools after your loop body, or earlier if you call
      `generateToolResponse()`
    - its behavior belongs to the SDK version, not the API. Pin the version.
      Another SDK's or provider's runner makes its own choices.
  - **Parallel vs. sequential tool execution:** fine for independent reads,
    risky for moves that change state (02c, and the `--no-parallel`
    discussion).
  - **`is_error` vs. throwing:** the model can adapt to an error result,
    while a throw ends the whole run (02c `--crash-on-error`).
  - **The turn limit:** the one stop reason the harness owns, not the model.
    `stopWhen` (lesson 05c) is the other: the harness ends the run when the
    model calls an output-channel tool like `final_answer`, which never
    executes.
  - **Trace format:** a full request per line can stand alone, while one
    record per message is smaller and works with threads.
- **Open questions:** streaming. Where approval gates go is answered by
  lesson 06a: in a `before` hook on each call, which the kit's loop doesn't
  have yet (`lessons/06-control/gated.ts` does).

## 2. Resumable environment agent

An agent that acts in an environment and can stop and pick up again exactly
where it left off.

- **Built so far:** [experiment 01 (resume)](https://github.com/chrispiccaro18/harness-learning/tree/f4d30bf3abb48a13d82dbd0c04da651c1ef8f76e/experiments/01-resume). The second build should be the
  spygame player (Phase 2).
- **Shape:**
  - **Entry points** (`start` / `resume`) build a session.
  - **The loop** advances whatever transcript it's handed, deciding what to
    do next from how the transcript ends.
  - **The exit point** (`finish`) records why it stopped.
  - **The environment** is rebuilt by replaying the transcript's tool calls
    against a config that never changes.
- **Persists:**
  - the trace (the transcript)
  - the session log (the config, plus `started` / `resumed` / `stopped`)
- **Derived:** the environment's mutable state.
- **Tradeoffs to write up:**
  - **Replay vs. snapshots:** two stores can't disagree when one of them
    never changes. The cost is replay time, and checkpoints are the fix for
    that.
  - **Explicit `--resume` vs. auto-detecting an unfinished session.**
  - **Tools run at the top of a turn**, so a tool never runs unless a model
    call follows it.
  - **A hash of the environment's code** in the session, plus replay that
    checks itself.
- **Known gaps:**
  - ~~Tool results are recorded late, which matters once tools have side
    effects (lesson 06).~~ Closed in 06d: a journal of effects (`intent`
    before a write, `done` after) plus effects keyed by call ID. `recover()`
    (`lessons/06-control/journal.ts`) continues a crashed run from its trace
    and journal. In 15 of 15 runs it sent nothing twice and missed nobody.
    A fresh restart duplicated every email it had already sent. The safety
    of the in-doubt call came from the key, not the journal (a test with
    keys off sends it twice), and a tool that refuses duplicates by intent
    did as well with no record (10 of 10). So the template should key
    effects by intent too, and use the journal to continue cheaply. It's
    built once so far, and graduates with the spygame player.
  - Resuming after an `end_turn` that didn't succeed needs a new user
    message. (06d's `restart` does this: a system note when the transcript
    ends on a user turn, a user message when it ends on the assistant's
    answer.)
  - **Extended in lesson 10 (`lessons/10-durability/`):** measured 100–200 turn
    storage and cold resume (`delta-periodic` was `15.3×` smaller than O(N²)
    `full-snapshots` at 200 turns with `0.30 ms` cold load), explicit
    `tool-boundary` pause checkpoints vs. mid-node `interrupt()` + `task()`,
    `node:sqlite` `lease_epoch` fencing + transactional `outbox`,
    SHA-256 source-fingerprint drift invalidation (`2/2` vs. `0/2` stale when
    tickets changed during pause), and buffered `steer`/`queue-safe` inbox
    draining that still reads a follow-up sent during the closing `end_turn`
    call.

## 3. Later candidates

These need lessons that haven't happened yet.

- **Long-running agent with context management (lesson 05).** Compaction,
  clearing old tool results, or starting a new transcript from the
  environment's state. Tradeoffs: what a summary loses, prompt-cache hits,
  whether thinking blocks stay valid. Built once so far
  (`lessons/05-context/d-window.ts`, all four strategies on the kit's loop,
  using `history`). The measured tradeoffs are in
  `docs/guides/long-sessions.md`. The second build should be the spygame
  player, whose sessions will outgrow the window.
- **Gated agent (promoted 2026-12-03: [`templates/gated-agent/`](gated-agent/README.md)).**
  Approval gates, budgets, interrupts, tools that
  are safe to run twice, and recording tool results as soon as they exist.
  First build: `lessons/06-control/gated.ts` (`kit/anthropic/gated.ts`), the kit's loop with
  `before`, `after` and `check` hooks, plus `signal` (stop between calls,
  answering the skipped ones "Not run") and `remind` (a mid-conversation
  system note after a turn). Calls run one at a time, since a gate can
  depend on what an earlier call in the same turn did. Second build:
  `field/customer-ops/agents.ts`. Promoted alongside `q-006` (`081eda1`); fork
  with `npm run new -- my-agent --from gated-agent`. The notes below are the
  candidate's history.
  - **Budgets, from 06d:** a hard turn limit stopped the agent between
    "reply" and "close" in 5 of 5 runs, with no answer. A warning the turn
    before made it stop acting and report instead (5 of 5).
    `task_budget` is advisory and needs a task over 20k tokens. The template
    should offer both kinds: a hard limit the harness owns, and a warning
    before it.
  - **A default to carry into the template:** `afterDeny: "skip"`. The model
    writes a whole turn of calls before it sees any result, so the calls
    after a denied one may depend on it. In 06a, 4 of 15 runs emailed a
    customer that a denied refund had gone out. With `skip`, none did, at no
    extra cost. Note from [experiment 02](https://github.com/chrispiccaro18/harness-learning/tree/09a2869ce8646c434ccf86d03f0616ae7e2459dc/experiments/02-limit-repeated-actions-by): `skip`
    only covers the *current* turn's remaining calls—in 1 of 6 multi-turn
    runs Haiku still closed an un-emailed ticket on the *next* turn after its
    email hit a budget error, so cross-tool invariants (`reply before closing`)
    still require their own `before` precondition gate.
  - **Side-effect budgets & loop-breaker scope ([experiment 02](https://github.com/chrispiccaro18/harness-learning/tree/09a2869ce8646c434ccf86d03f0616ae7e2459dc/experiments/02-limit-repeated-actions-by)):**
    keep a consecutive identical-arg guard (`note@3`, `stop@20`, `repeatable`
    polls exempt) as the zero-config fallback, and add an opt-in completed
    side-effect budget (admission-reserved across parallel calls, released on
    error) keyed by `tool + intent` where a target ID exists (`06d`) or by
    `tool` (`sideEffect: N`) on opaque single-shot workflows. Return budget
    refusals as `is_error` + `afterDeny: "skip"` rather than `terminate: true`
    (which left `T-0001` emailed-and-open with no summary in 3 of 3 runs),
    enforce them at the inner target handler (covering `dispatch_tool` /
    search shims), and scope budget state to the run handle so `check()`'s
    synthetic `role: "user"` feedback doesn't wipe it (which leaked duplicates
    in 2 of 3 `reset-on-user` runs vs. 0 of 3 `run-scoped`).
  - **Rules as one list, from 06f:** each rule carries its prose (for the
    system prompt) and its gate, with a test that keeps the two in step. Prose
    plus gates did best: no rule broken, no gate fired, and the work got done.
    Gates alone also broke no rule, but the agent collided with them and left
    part of the task undone.
  - **Shells, from 06e:** give `bash` a sandbox instead of a gate on its
    strings, and grade from the sandbox's diff.
  - **Tradeoffs to write up:** where a rule lives (prompt, `before`, `after`,
    `check`: 06b), parallel calls vs. one per turn, and a gate that throws
    (it currently ends the run instead of denying).
  - **Built once, across lesson 06.** `f`'s production setting is the whole
    shape. The second build is Phase 3's task agents. Promote it then, in
    the template structure the tool loop uses: a type-only core, a provider
    adapter, and examples in their own folder.
- **Orchestrator + workers (promoted 2026-12-03: [`templates/orchestrator/`](orchestrator/README.md)).**
  The Phase 3 shape: an orchestrator
  delegating bounded subtasks to subagents with isolated contexts, a single
  writer enforcing shared invariants, optional mixed-model workers (Claude +
  Ollama), and a between-sessions trace-mining eval gate. Second build:
  `field/customer-ops/orchestrator.ts`. Promoted alongside `q-006` (`081eda1`);
  fork with `npm run new -- my-orchestrator --from orchestrator`. The notes
  below are the candidate's history.
  - **Built once, in `lessons/09-composition/`:** `orchestrator.ts`
    (`runSubagent` with `maxDepth` code cap, `CANNOT_ANSWER_TOOL`,
    `stripUnsignedThinking`, `sumUsage`) plus `a`–`e` and offline fake-model
    tests (`composition.test.ts`).
  - **Defaults to carry into the template:** parallel read-only workers +
    single writer (parallel writers produced 8.0 contradictions/run in `09b`),
    explicit structured handoff schemas (prose summaries dropped 5/5 opened
    dates in `09a`), `cannot_answer` for machine-readable worker declines,
    `maxDepth` enforced in code, plain-text/structured boundaries across
    providers, and between-sessions eval gating for any mined tool/check
    proposal (`09e`). When workers invoke side-effecting tools (or smaller
    local models like `gemma4:e2b`, which leaked prose `ANSWER:` lines into
    outbound email bodies in 5 of 6 runs in [experiment 02](https://github.com/chrispiccaro18/harness-learning/tree/09a2869ce8646c434ccf86d03f0616ae7e2459dc/experiments/02-limit-repeated-actions-by)),
    pass a run-scoped side-effect budget across worker retries and capture
    worker outputs via a dedicated `stopWhen` tool rather than prose markers.
  - **Second build:** Phase 3's customer-ops orchestrator. Promote it then.

---

## When the first template landed (lesson 05)

- [x] Graduate the tracer and fakes into `kit/` (`kit/anthropic/trace.ts`, `kit/anthropic/fakes.ts`).
- [ ] Graduate the session log (needed by the resumable agent, not by the tool loop).
- [x] Add `templates` to `include` in `tsconfig.json`.
- [x] Make `npm run new -- x --from <name>` look in `templates/` too, and write
      the template's name and commit into the fork.
