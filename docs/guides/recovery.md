# Recovery: when a run stops before it's done

**The question:** a run with side effects stopped partway: a crash, a
Ctrl-C, or a budget. How does the next run pick up without doing anything
twice, and without forgetting anything?

**Short answer:** continue the stopped run's own conversation instead of
starting the task again. Rebuild it from the trace, and settle the calls that
were in flight from a journal of effects written as they happened. Retry the
ones in doubt with their original IDs against tools that never act twice on
one ID. A fresh start redoes the task, and redoes its effects with it.

## How the next run picks up

| | use it when | avoid it when | measured (crash at the 3rd of 6 emails, 5 runs each) |
|---|---|---|---|
| **Replay**: the old conversation, plus the journal, plus idempotency keys | Any run with effects. It's the only option that doesn't plan again. | The tools can't be keyed by call ID. Then a call in doubt needs the outside world or a person to settle it. | 0 extra emails, 0 missed, in 15 of 15, and the cheapest (2 turns) |
| **A fresh start** with the same task | Runs with no side effects, or tools that refuse duplicates anyway. | Anything already done would be done again. | Every email already sent went out again, in 15 of 15 |
| **A fresh start that can see the history** (the tools show what was done) | It's useful for people, and as a check on replay. | It's your only defense. The model read "1 email sent" and sent another anyway (10 of 10). The history also misled it: earlier emails about one problem made it skip the other (4 of 5). | |
| **A fresh start whose tools refuse duplicates** | A second line of defense behind replay, or for tasks that restart from scratch. | The refusal doesn't say what was done before. One run in five left work undone because it couldn't tell. | 0 extra emails in 5 of 5. All six closed in 4 of 5. |

## When the harness stops a run itself

| | measured (a 3-turn limit on a 5-turn task) |
|---|---|
| **A hard limit** | It stops mid-thought: all six customers were emailed and no ticket was closed, in 5 of 5. No answer to you. Some emails said "we're closing this ticket". |
| **A warning the turn before** | The agent stopped acting and reported what was left (5 of 5). Nothing half-done, and nothing done. |
| **`task_budget`** (beta) | Advisory, with a 20,000-token minimum. On a task that needed about that much, the model finished by reading less and writing shorter emails, about 30% cheaper (2 runs each). It's a soft limit, so you still need a hard one. |

## If cost doesn't matter

Replay, with tools that refuse duplicates as a second wall. Show the history
in the tools too, for people reading the run, not as the defense. Warn
before a hard limit.

## Rules either way

- **Write effects down as they happen.** A trace sees a tool's result only
  when the next request goes out. Write an `intent` before every write and a
  `done` after it, append-only.
- **Key every effect by the call that caused it.** A retry with the same ID
  must return the first result and do nothing. Check that your email,
  payment and ticket APIs accept idempotency keys before you rely on retries.
- **A call in doubt is a question for the world, not the model.** Without a
  key, `intent` with no `done` means "ask the system that did it, or a
  person". Don't let the model guess.
- **Leave a transcript that can be continued.** When the harness stops a run
  between calls, answer the skipped calls ("Not run: the run was stopped"),
  so every `tool_use` has a result.
- **Decide whether half-done is worse than not started.** A warning gets you
  the second, and a hard limit can leave you the first.

## Evidence

- [06d · Stops and restarts](../../lessons/06-control/README.md#d--stops-and-restarts):
  five stops, four resumes, 64 runs. The crash tests in
  `lessons/06-control/control.test.ts` cover both crash windows with a
  scripted model.

**Revisit when:** effects go to systems without idempotency keys (Phase 3's
CRM and billing), runs last long enough to crash more than once, and in the
spygame, where the "world" is a game process that can crash too.
