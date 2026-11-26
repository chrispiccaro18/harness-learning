# Template candidates

A **template** is a whole harness shape you can fork and build on. That's a
different thing from `kit/`, which holds small building blocks (a tracer, a
session log, replay) that templates and lessons import.

| | `kit/` | `templates/` |
|---|---|---|
| holds | building blocks | whole harness shapes built from those blocks |
| earns its place | code written twice | a harness shape built twice |
| used by | `import` | forking: `npm run new -- x --from <template>` |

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

## 1. Tool loop

The basic agent. Call the model; if it asked for tools, run them, append the
results and call it again. Stop when it stops asking, or when the turn limit
is hit.

- **Built so far:** three times, and used a fourth time by lesson 04.
  - `lessons/02-agent-loop/b-loop.ts` (hand-written)
  - `lessons/02-agent-loop/d-tool-runner.ts` (the SDK's runner)
  - `kit/anthropic/loop.ts` (the model injected as a parameter, with
    scripted and golden-replay tests in lesson 03). It started as
    `lessons/03-fake-model/loop.ts` and graduated when lesson 04 needed it.

  It meets the bar, and the kit pieces it needs are in place. Promote it
  during lesson 05.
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
  - **Trace format:** a full request per line can stand alone, while one
    record per message is smaller and works with threads.
- **Open questions:** where approval gates go (lesson 06), and streaming.

## 2. Resumable environment agent

An agent that acts in an environment and can stop and pick up again exactly
where it left off.

- **Built so far:** `experiments/01-resume`. The second build should be the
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
  - Tool results are recorded late, which matters once tools have side
    effects (lesson 06).
  - Resuming after an `end_turn` that didn't succeed needs a new user
    message.

## 3. Later candidates

These need lessons that haven't happened yet.

- **Long-running agent with context management (lesson 05).** Compaction,
  clearing old tool results, or starting a new transcript from the
  environment's state. Tradeoffs: what a summary loses, prompt-cache hits,
  whether thinking blocks stay valid.
- **Gated agent (lesson 06).** Approval gates, budgets, interrupts, tools that
  are safe to run twice, and recording tool results as soon as they exist.
- **Orchestrator + workers (lesson 09).** The Phase 3 shape. Many agent runs
  share one environment session (the customer), and it involves choosing a
  model for each worker and handling the handoff between them.

---

## When the first template lands

- [x] Graduate the tracer and fakes into `kit/` (`kit/anthropic/trace.ts`, `kit/anthropic/fakes.ts`).
- [ ] Graduate the session log (needed by the resumable agent, not by the tool loop).
- [ ] Add `templates` to `include` in `tsconfig.json`.
- [ ] Make `npm run new -- x --from <name>` look in `templates/` too.
