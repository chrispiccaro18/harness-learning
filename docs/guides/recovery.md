# Recovery: when a run stops before it's done

**The question:** a run with side effects stopped partway: a crash, a
Ctrl-C, or a budget. How does the next run pick up without doing anything
twice, and without forgetting anything?

**Short answer:** put the guarantee in the effect, not in a record. Whether
an email was sent is a fact about the world, so let the world enforce it:
key each effect by its intent (task + ticket + kind), or check the outbox
before the call, and refuse a duplicate. Then any session can finish the
job, even one with no record. On top of that, continue the stopped run's own
conversation where you can. Rebuild it from the trace, and settle the calls
that were in flight from a journal of effects. That's the cheapest recovery,
because nothing gets planned twice. A fresh start that does neither redoes
the task, and redoes its effects with it.

*Updated after a follow-up run:* this guide first led with replay. A
duplicate-refusing tool with no record matched it, 0 duplicates and 0
missed in 10 of 10 runs across both crash windows. A test also showed that
replay's own safety came from the call-ID key: without it, the retry of an
in-doubt call sent an email twice.

*Updated after 10:* `06d` tested one synchronous worker crashing mid-turn on a
desk that never changed. When runs span 100–200 turns, pause for human
approval, or run across lease-claiming workers ([durability.md](durability.md),
[lesson 10](../../lessons/10-durability/README.md)): full per-step snapshots
grew O(N²) (`47.2×` `jsonl-replay` at 100 turns, `93.3×` at 200 turns) where a
delta log + periodic snapshot stayed compact (`15.3×` smaller at 200 turns);
`durability: "exit"` lost uncommitted turns on crash (`+23%` live tokens to
redo turn 1); mid-node `interrupt()` duplicated pre-pause side effects (`2.0`
vs. `1.0`) unless wrapped in deterministic `task()`s (whereas `tool-boundary`
pauses never re-executed earlier code); multi-worker retries needed monotonic
`lease_epoch` fencing, transactional `outbox` + webhook `claim_id`,
and `arm-before-admit` wakeup alarms; and checkpoints resumed after underlying
ticket state changed shipped stale facts (`0/2`) unless guarded by a SHA-256
source fingerprint (`2/2`).

## How the next run picks up

| | use it when | avoid it when | measured (crash at the 3rd of 6 emails, 5 runs each) |
|---|---|---|---|
| **The effect refuses duplicates** (keyed by intent, or a check of the outbox before the call) | Always, for any effect that matters. It needs no record, so it works when the record is missing, stale or wrong. | The refusal doesn't say what was done before. Then the agent may not trust it: one run left three tickets open because it couldn't tell (1 of 10). | 0 extra emails, 0 missed, in 10 of 10 across both crash windows. 9 of 10 closed all six. |
| **Replay**: the old conversation, plus the journal, plus call-ID keys | You have the trace and the journal. It doesn't plan again, so it's the cheapest. | The effects aren't keyed. Then a call in doubt is a gamble: in a test, the same retry was right after one crash and sent an email twice after the other. | 0 extra emails, 0 missed, in 15 of 15, and 2 turns |
| **A fresh start** with the same task | Runs with no side effects. | Anything already done would be done again. | Every email already sent went out again, in 15 of 15 |
| **A fresh start that can see the history** (the tools show what was done) | It's useful for people, and as context. | It's your only defense. The model read "1 email sent" and sent another anyway (10 of 10). The history also misled it: earlier emails about one problem made it skip the other (4 of 5). | |

## When the harness stops a run itself

| | measured (a 3-turn limit on a 5-turn task) |
|---|---|
| **A hard limit** | It stops mid-thought: all six customers were emailed and no ticket was closed, in 5 of 5. No answer to you. Some emails said "we're closing this ticket". |
| **A warning the turn before** | The agent stopped acting and reported what was left (5 of 5). Nothing half-done, and nothing done. |
| **`task_budget`** (beta) | Advisory, with a 20,000-token minimum. On a task that needed about that much, the model finished by reading less and writing shorter emails, about 30% cheaper (seen in 2 of 2 runs). It's a soft limit, so you still need a hard one. |

## If cost doesn't matter

Effects that refuse duplicates as the wall, and replay on top for the cheap,
already-planned path. Have the refusal quote what was done before. Show the
history in the tools too, for people reading the run, not as the defense.
Warn before a hard limit.

## Rules either way

- **Write effects down as they happen.** A trace sees a tool's result only
  when the next request goes out. Write an `intent` before every write and a
  `done` after it, append-only.
- **Key every effect twice: by its intent and by its call.** A call-ID key
  makes a retry of the same call safe (replay). An intent key (task +
  ticket + kind) also covers a new session that plans the same work again
  with new call IDs (`dedupe`). Check that your email, payment and ticket
  APIs accept idempotency keys before you rely on either. When an outside
  API cannot dedupe on its own ([experiment 02](https://github.com/chrispiccaro18/harness-learning/tree/09a2869ce8646c434ccf86d03f0616ae7e2459dc/experiments/02-limit-repeated-actions-by),
  45 Haiku runs), enforce a caller-side completed-effect budget (reserved at
  batch admission, released on error, kept across synthetic `check()` turns):
  key it by intent (`tool + ticket_id`, 3 of 3 on both unattended retries and
  3-ticket fan-out) when the schema has a target ID, or by tool name (`sideEffect: N`)
  only on opaque single-shot workflow tools (3 of 3 on unattended retries,
  1 of 3 covered on 3-ticket fan-out at `N = 1`).
- **A call in doubt is a question for the world, not the model.** Without a
  key, `intent` with no `done` means "ask the system that did it, or a
  person". Don't let the model guess.
- **A record is a prompt when the model reads it, and data when code reads
  it.** Code settling calls from the journal never got one wrong. The same
  facts shown to the model as history were ignored (10 of 10) or misread (4
  of 5). Let code read records for anything that must be right. Show them to
  the model as context, rendered fresh from the world.
- **Leave a transcript that can be continued.** When the harness stops a run
  between calls, answer the skipped calls ("Not run: the run was stopped"),
  so every `tool_use` has a result.
- **Decide whether half-done is worse than not started.** A warning gets you
  the second, and a hard limit can leave you the first.

## Evidence

- [06d · Stops and restarts](../../lessons/06-control/README.md#d--stops-and-restarts) `[strength: mechanism + behavior: screened · n=5/window (10–15 pooled, 69 runs; task_budget n=2) · 2 sessions · claude-haiku-5-5]`:
  five stops, four resumes, 69 runs. The crash tests in
  `lessons/06-control/stops.test.ts` cover both crash windows with a scripted
  model, with and without idempotency keys.
- [Experiment 02](https://github.com/chrispiccaro18/harness-learning/tree/09a2869ce8646c434ccf86d03f0616ae7e2459dc/experiments/02-limit-repeated-actions-by) `[strength: mechanism + behavior: preliminary · n=3/cell (45 Haiku runs) · 1 session · claude-haiku-5-5]`:
  caller-side completed-effect budgets (`tool + ticket_id` vs. `sideEffect: N`,
  seen in 3 of 3 on unattended retries).
- [10 · Durability & async runs](../../lessons/10-durability/README.md) `[strength: mechanism + behavior: preliminary · deterministic + n=2/arm live (42 traces) · 1 session · claude-haiku-5-5]`:
  100–200 turn persistence benchmarks, `tool-boundary` vs. `interrupt()` +
  `task()` pauses, `node:sqlite` lease fencing + transactional outbox + SHA-256
  drift invalidation (seen in 2 of 2 vs. 0 of 2), and mid-run steering.

**Revisit when:** effects go to systems without idempotency keys (Phase 3's
CRM and billing), runs last long enough to crash more than once, and in the
spygame, where the "world" is a game process that can crash too.
