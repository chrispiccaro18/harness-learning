# 10 · Durability & async runs: how does a harness pause, survive crashes, and accept mid-run steering?

Lessons `01`–`09` ran synchronous `while` loops while a caller waited, and `06d`
only tested single-session crash recovery with an append-only effect journal.
Long-running harnesses pause for hours on human approvals, survive worker
evictions and process crashes, coordinate across webhooks or background queues,
and accept user follow-up messages while model or tool calls are already in
flight. Every choice here trades storage, step latency, replay determinism, or
schema complexity against crash blast radius and human responsiveness.

| file | shows |
|---|---|
| `usage.ts` | Token, cost and latency totals per run, and the model wrapper that records each call to `traces/raw/`. Every script uses it. |
| `checkpoints.ts` | `10a`'s checkpoint shapes: `JsonlReplayStore`, `FullSnapshotStore` and `DeltaPeriodicStore`. |
| `durable-run.ts` | `10a`'s `runDurableAgent` with `"sync"` / `"async"` / `"exit"` durability, a crash on purpose, and cold resume. |
| `tool-boundary.ts` | `10b`'s `startToolBoundaryRun` / `resumeToolBoundaryRun`: pause before a gated tool call, resume from disk. |
| `interrupt.ts` | `10b`'s `runInterruptibleNode`: LangGraph-style `interrupt()` + `task()` memoization. |
| `leases.ts` | `10c`'s `SqlFencedQueue`: an expired lease is swept and its `lease_epoch` goes up, so a late write from the old worker fails with `StaleLeaseError`. Its code, `AB002`, is borrowed from `absurd`, whose SQL raises it when a run that has already failed tries to save a checkpoint. |
| `outbox.ts` | `10c`'s `TransactionalOutboxEngine`: a run's checkpoint and the notifications it stages commit in one SQLite transaction, and webhook events are claimed by `claim_id` with a TTL so a redelivery runs once. |
| `run-manifest.ts` | `10c`'s `CodeOwnedRunStateMachine`: a `.run.json` the model moves only through lifecycle tools, with a SHA-256 fingerprint of the desk, so a run resumed after its data changed starts its items over. |
| `steering.ts` | `10d`'s `validateTranscript` and `startSteerableRun`, with its four modes. `SteerRace.tla` is `open-swe`'s TLA+ spec of quick follow-ups reaching a run that's still going or about to stop. The race it checks: a follow-up that arrives while the closing `end_turn` call is in flight is never read. `queue-racy` has that race, and `queue-safe` closes it. |
| `persistence-probes.ts` | `10a`'s deterministic 100-turn storage, crash-window, and cold-resume benchmark (`runOfflinePersistenceBenchmark`). |
| `pause-probes.ts` | `10b`'s offline pause/resume and non-deterministic branch probes (`runOfflinePauseProbes`). |
| `pause-live.ts` | `10b`'s live credit-approval pause/resume trial runner (`runLivePauseResumeTrial`, `ISSUE_CREDIT_TOOL`). |
| `leases-probes.ts` | `10c`'s offline fault-injection matrix (`runOfflineCoordinationMatrix`). |
| `leases-live.ts` | `10c`'s live lease/outbox and `.run.json` lifecycle drift trial runners (`runLiveLeaseOutboxTrial`, `runLiveLifecycleDriftTrial`). |
| `steering-probes.ts` | `10d`'s offline async race and `SteerRace.tla` probes (`runOfflineSteeringProbes`). |
| `a-persistence.ts` | 100–200 turn deterministic storage/latency/crash-window benchmark (`jsonl-replay` vs. O(N²) `full-snapshots` vs. `delta-periodic`, and `"sync"` / `"async"` / `"exit"`) + live `claude-haiku-5-5` mid-run crash and cold resume from disk. |
| `b-pause-resume.ts` | Explicit `tool-boundary` pause hooks vs. LangGraph-style exception-driven mid-node `interrupt()` without and with `task(name, fn)` memoization (including non-deterministic pre-pause branching), tested offline and on live `claude-haiku-5-5` credit approvals. |
| `c-leases-outbox.ts` | Durable coordination designs on `node:sqlite` `DatabaseSync` and `.run.json`: monotonically fenced `lease_epoch` SQL queues (`absurd` `AB002`), transactional `outbox` + webhook `claim_id` (`open-swe`), and SHA-256 source-fingerprint drift invalidation (`openwiki`). The fourth, `arm-before-admit` DO SQLite intents (`pi-durable-cloudflare`), is a re-creation and runs in [replications/pi-durable-cloudflare](../../replications/pi-durable-cloudflare/README.md). |
| `d-steering.ts` | Mid-flight user follow-ups (`naive-push` protocol corruption vs. `steer` at `tool_result` boundary vs. `queue-racy` / `queue-safe` closing `open-swe` `SteerRace.tla`'s loop-exit race). The `poteto/noodle` `control.ndjson` vs. `stablyai/orca` SQLite Dispatch/Mailbox comparison runs in [replications/noodle](../../replications/noodle/README.md) and [replications/orca](../../replications/orca/README.md). |
| `durability.test.ts` | Offline `node:test` unit suite (0 API calls) covering O(N²) vs. linear storage, cold resume, `interrupt()` memoization and branch drift, SQLite lease fencing, transactional outbox claims, SHA-256 drift invalidation, and `SteerRace.tla`. |

```bash
npm test                                                              # offline unit tests (0 API calls)
./run lessons/10-durability/a-persistence.ts --turns 100 --runs 2     # storage shapes, durability modes & crash resume
./run lessons/10-durability/b-pause-resume.ts --runs 2                # tool-boundary vs. mid-node interrupt() + task()
./run lessons/10-durability/c-leases-outbox.ts --runs 2               # AB002 leases, outbox, .run.json drift
./run lessons/10-durability/d-steering.ts --runs 2                    # mid-run steering & SteerRace.tla
```

## What we found

Measured on `claude-haiku-5-5` on 2026-12-01 across 42 raw JSONL trace files
(`traces/raw/*10*.jsonl`), paired with deterministic offline benchmarks and
fault-injection matrices.

> **Small-`n` caveat:** Live LLM trials in `10a`–`10d` ran `n = 2` per arm (`42`
> trace files total) alongside deterministic `n = 1` / 25-reload offline probes.
> Structural outcomes (`47×`–`93×` O(N²) checkpoint growth, `1.0` vs. `2.0`
> pre-pause side effects, `AB002` stale-lease rejection, `0/2` vs. `2/2` under
> mid-pause source drift, `0.0` vs. `4.0` wasted `get_ticket` calls on mid-run
> redirect) are deterministic or large behavioral gaps; exact API latencies and
> cent fractions are small-sample snapshots.

> **Audit note:** a fresh-context read of the raw traces found the first `10c`
> graders looser than they should be (substring `includes("closed")` on a summary
> that could contain `closed` in its title, no check of the `ANSWER:` line, and no
> check that `get_ticket` actually ran), plus a `durability: "exit"` bug that would
> have duplicated the pre-resume transcript on a resumed checkpoint. All three were
> fixed with offline tests, and the tightened graders were re-run over the recorded
> `10b`/`10c` traces without new API calls: every reported pass rate is unchanged
> (`10b` `2/2` per arm, `10c` lease/outbox `2/2`, drift `0/2` vs. `2/2`).

### a · Persistence & replay shapes (`10a`)

**1. Deterministic 100-turn & 200-turn benchmark** (offline scripted model,
`snapshotEvery = 20`, simulated `2ms` sync flush / `10ms` async background flush,
cold resume averaged over 25 reloads):

| shape | durability | turns | written KB | disk KB | fg persist ms | cold resume ms | crash@50 lost | resumed step |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| `jsonl-replay` | `sync` | 100 | 56.2 | 56.2 | 229.7 | 0.230 | 0 | 50 |
| `full-snapshots` | `sync` | 100 | 2,654.1 | 2,650.7 | 254.0 | 0.174 | 0 | 50 |
| `delta-periodic` (`K=20`) | `sync` | 100 | 211.5 | 211.2 | 226.3 | 0.199 | 0 | 50 |
| `delta-periodic` (`K=20`) | `async` | 100 | 212.2 | 212.0 | 7.9 | 0.156 | 3 | 47 |
| `delta-periodic` (`K=20`) | `exit` | 100 | 104.5 | 104.5 | 3.2 | 0.154 | 50 | 0 |

- **Full per-step snapshots grew O(N²): `47.2×` `jsonl-replay` at 100 turns and
  `93.3×` at 200 turns.** Doubling `--turns` from `100` to `200` grew
  `jsonl-replay` `2.0×` (`56.2 KB` → `113.3 KB`) while `full-snapshots`
  quadrupled **`3.98×`** (`2,654.1 KB` → `10,567.8 KB`), because step `k`
  rewrites the entire transcript from turns `1..k`.
- **Delta log + periodic snapshots (`DeltaChannel` shape) bounded both storage
  and cold-resume work.** At 200 turns (`K = 20`), `delta-periodic` wrote
  `689.2 KB` (`15.3×` smaller than `full-snapshots`) while cutting cold resume
  from `0.532 ms` (`jsonl-replay`, parsing all 200 lines) to `0.301 ms`
  (seeking via byte offset to the latest snapshot + `< K` tail deltas).
- **`durability` tunes foreground step stall against crash loss window.** Under
  a simulated crash at turn 50, `"sync"` lost `0` turns (`226.3 ms` foreground
  persistence wait across 100 turns), `"async"` cut foreground stall **`29×`**
  (`7.9 ms`) at the cost of losing `3` still-flushing turns (`resumed step 47`),
  and `"exit"` paid almost zero step I/O (`3.2 ms`) while losing all `50`
  uncommitted turns (`resumed step 0`).

**2. Live crash after turn 1 + cold resume from disk** (Corvid Labs' 5 open bugs
+ exact `YYYY-MM-DD` opened dates on `createDesk(40, 4)`, `claude-haiku-5-5`,
`n = 2`/arm):

| arm | passed | dates kept | lost steps | s2 calls | total calls | `list_tickets` calls | cold ms | total in | avg $ | avg ms |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `jsonl-replay (sync)` | 2/2 | 5.0/5 | 0.0 | 2.0 | 3.0 | 1.0 | 0.03 | 4,644 | $0.00077 | 6,594 |
| `delta-periodic (sync)` | 2/2 | 5.0/5 | 0.0 | 2.0 | 3.0 | 1.0 | 0.12 | 4,644 | $0.00077 | 6,463 |
| `exit-only (exit)` | 2/2 | 5.0/5 | 1.0 | 3.0 | 4.0 | 2.0 | 0.03 | 5,703 | $0.00094 | 7,745 |

- **Crashing after turn 1 cost `exit-only` an extra turn, `+23%` input tokens,
  and `+22%` dollar spend.** Both `"sync"` stores resumed directly into turn 2
  (`get_ticket` on the 5 IDs already listed in session 1, `1.0` `list_tickets`
  call total), whereas `exit-only` woke up with an empty checkpoint (`step 0`)
  and had to run `list_tickets` a second time (`2.0` calls, `4.0` total turns).

### b · Pausing & resuming mid-run (`10b`)

**1. Deterministic pause/resume & replay-order probes (offline):**

| probe | paused & resumed | pre-pause effects | credit runs | task cache hits | resume value | anomaly |
|---|---|---:|---:|---:|---|---|
| `tool-boundary` | yes | 1 | 1 | 0 | `approved` | none |
| `interrupt-unmemoized` | yes | 2 | 1 | 0 | `mgr-ok` | duplicate pre-pause side effect (`2×`) |
| `interrupt-task-memo` | yes | 1 | 1 | 1 | `mgr-ok` | none |
| `interrupt-nondet-branch` | NO | 2 | 0 | 0 | `misrouted_reinterrupted` | task cache miss (`2×` effect) + resume index misrouted |

**2. Live desk credit approval pause & resume** (`T-0038` Acme Corp duplicate
charge `$45` credit, `claude-haiku-5-5`, `n = 2`/arm):

| variant | passed | paused cleanly | audit effects (expected 1) | credits issued | model calls | avg $ | avg ms |
|---|---:|---:|---:|---:|---:|---:|---:|
| `tool-boundary` | 2/2 | 2/2 | 1.0 | 1.0 | 4.0 | $0.00087 | 11,580 |
| `interrupt-unmemoized` | 2/2 | 2/2 | **2.0** | 1.0 | 4.0 | $0.00083 | 7,566 |
| `interrupt-task-memo` | 2/2 | 2/2 | 1.0 | 1.0 | 4.0 | $0.00087 | 9,716 |

- **`tool-boundary` avoided re-execution hazards by construction.** Saving
  `{ messages, completedResults, pendingCall, remainingCalls }` right before a
  gated `tool_use` executed meant resuming in a fresh process never re-ran any
  earlier code (`1.0` audit effect, `1.0` credit).
- **Mid-node `interrupt()` re-executes the handler from line 1.** Without
  `ctx.task(name, fn)`, the pre-pause compliance audit ran twice on every trial
  (`2.0` effects). Wrapping it in `ctx.task()` restored `1.0` execution when the
  code path stayed deterministic — while `interrupt-nondet-branch` showed the
  contract's fragility: inserting a conditional preflight check + interrupt on
  resume shifted both `callCounter` (missing the memoized task cache and
  running the side effect a second time) and positional `interruptCounter`
  (handing the supervisor's credit approval payload to the wrong interrupt).
- **Tradeoff:** `tool-boundary` is simpler and safer whenever pauses align with
  model `tool_use` calls; mid-node `interrupt()` + `task()` fits multi-step code
  nodes that pause partway through imperative logic and can enforce strict
  replay determinism.

### c · Leases, outboxes & inverted control (`10c`)

**1. Deterministic fault-injection matrix (`node:sqlite` `DatabaseSync` + `.run.json`):**

| mechanism | fault injected | stranded / stale | dup effects | fenced / deduped | outcome |
|---|---|---:|---:|---:|---|
| `1a. SQLite DO (admit-before-arm)` | crash after commit before alarm | 1 | 0 | 0 | turn stranded (no alarm armed) |
| `1b. SQLite DO (arm-before-admit)` | crash + client retry + intent replay | 0 | 0 | 2 | alarm recovered 1 turn, 0 stranded |
| `2a. SQL queue (unfenced lease)` | worker A stalls past TTL; wakes late | 1 | 1 | 0 | zombie worker A overwrote worker B |
| `2b. SQL queue (lease_epoch fencing)` | worker A stalls past TTL; wakes late | 0 | 0 | 2 | `AB002` fenced 2 late writes; kept B |
| `3a. Dual-write (no outbox/claim_id)` | crash after send + duplicate webhook | 0 | 2 | 0 | sent 3 notifications (2 duplicates) |
| `3b. Transactional outbox + claim_id` | crash before drain + duplicate webhook | 0 | 0 | 1 | delivered 1 notification, deduped 1 |
| `4a. Checkpoint without fingerprint` | ticket status mutates during pause | 1 | 0 | 0 | resumed with stale pre-mutation status |
| `4b. .run.json + SHA-256 fingerprint` | ticket status mutates during pause | 0 | 0 | 1 | detected drift, invalidated stale item & refreshed |

Rows 1a and 1b ran on a re-creation of `pi-durable-cloudflare`'s session, which
now lives in [replications/pi-durable-cloudflare](../../replications/pi-durable-cloudflare/README.md)
with its probe. Walls step 4a moved it there, and the probe gives the same rows.

**2. Live `claude-haiku-5-5` coordination runs (`n = 2`/arm):**

- **Fenced SQL queue + transactional outbox + webhook `claim_id` (`2/2` passed,
  `$0.00040`, `7,051 ms`):** Duplicate webhook delivery (`wh_bluefin_1`) was
  deduped (`2/2`); Worker 1 (`leaseEpoch = 1`) listed Bluefin's open bug
  (`T-0035`) and checkpointed to SQLite before stalling past TTL; Worker 2
  (`leaseEpoch = 2`) reused the step-1 checkpoint without re-listing, read
  `T-0035` in full, staged the digest in `outbox`, and fenced late zombie
  Worker 1 with `AB002` (`2/2`), delivering `1.0` digest.
- **Code-owned `.run.json` lifecycle with mid-pause ticket drift (`n = 2`/arm):**

| arm | fresh-state accuracy | drift invalidated | model calls | avg $ | avg ms |
|---|---:|---:|---:|---:|---:|
| `no-fingerprint-stale` | 0/2 | 0/2 | 10.0 | $0.00162 | 19,950 |
| `openwiki-fingerprint` | 2/2 | 2/2 | 11.0 | $0.00193 | 20,619 |

  In Session 1, the agent processed `T-0011` (`open`) via `lifecycle_next` →
  `get_ticket` → `lifecycle_submit` and paused. While paused, `T-0011` closed on
  the desk. Without a source fingerprint check, Session 2 skipped `T-0011` and
  reported it as still open in both runs (`0/2`): run 1 ended
  `ANSWER: T-0016=open; T-0011=open` and run 2 ended
  `ANSWER: T-0011=open; T-0016=open`. With
  `computeDeskFingerprint` (`sha256`), `beginOrResume` invalidated the stale
  `.run.json` progress (`2/2`), spent `+1.0` extra model call (`$0.00193` vs.
  `$0.00162`) re-reading `T-0011`, and reported `ANSWER: T-0011=closed; T-0016=open`
  (`2/2`).

### d · Mid-run steering & race conditions (`10d`)

**1. Offline async race & control-plane probes:**

| mode | valid wire | thinking ok | delivered | stranded | turns | behavior |
|---|---|---|---:|---:|---:|---|
| `naive-push` | **NO** | yes | 2 | 0 | 1 | `400` broken `tool_use` → `tool_result` adjacency |
| `steer` | yes | yes | 3 | 0 | 3 | pivoted after turn 1 + drained late arrival |
| `queue-racy` | yes | yes | 2 | **1** | 3 | stranded 1 late msg on loop exit (`SteerRace.tla`) |
| `queue-safe` | yes | yes | 3 | 0 | 4 | finished task 1, then atomically drained all queued msgs |

- **Pushing a user follow-up directly onto `messages` mid-tool (`naive-push`)
  corrupted the wire transcript immediately:** inserting `user(followUp)` between
  `assistant(tool_use)` and `user(tool_result)` triggers an Anthropic `400`
  protocol error.
- **Closing `SteerRace.tla`'s loop-exit race:** when a user message arrives while
  the closing `end_turn` generation is in flight, a loop that checked its queue
  only before calling `model()` (`queue-racy`) exited and stranded the message
  (`1` stranded). Atomically draining the inbox inside the `end_turn` exit
  transition (`steer` and `queue-safe`) left `0` stranded messages while keeping
  history append-only and signed `thinking` blocks intact.
- **File `control.ndjson` (`noodle`) vs. SQLite Dispatch/Mailbox (`orca`):**
  both delivered `2` unique commands and replayed `0` duplicates after a
  simulated restart. `noodle`'s file lock + `control-ack.ndjson` needs zero DB
  setup and adopts live PIDs across restarts (with `adoptedStdinSteerable = false`,
  so adopted sessions must read `control.ndjson` rather than stdin), while
  `orca`'s SQLite mailbox adds atomic multi-producer `UNIQUE(msg_id)` inserts
  and `pane_id` completion authority (`PaneAuthorityError` blocked a stale pane
  from settling the active dispatch). Both are re-creations and now run in
  [replications/noodle](../../replications/noodle/README.md) and
  [replications/orca](../../replications/orca/README.md) (moved in walls step
  4a, with the same results).

**2. Live mid-run redirect (`Acme Corp` → `Corvid Labs`, `claude-haiku-5-5`,
`n = 2`/arm):**

| arm | final Corvid ok | valid wire | stranded | Acme `get_ticket` calls | model turns | total in | avg $ | avg ms |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `no-steer` | 0/2 | 2/2 | 0.0 | 4.0 | 3.0 | 4,367 | $0.00074 | 6,700 |
| `steer` | 2/2 | 2/2 | 0.0 | **0.0** | 3.0 | 4,305 | **$0.00071** | 6,622 |
| `queue-safe` | 2/2 | 2/2 | 0.0 | 4.0 | 5.0 | 9,528 | $0.00147 | 11,504 |

- **`steer` pivoted at the Turn 1 `tool_result` boundary (`0.0` wasted Acme
  `get_ticket` reads, `2.1×` cheaper and `1.7×` faster than `queue-safe`).**
  Appending `[User follow-up]: ...` right after Turn 1's `tool_result` block let
  Haiku abandon Acme immediately on Turn 2 (`2/2`).
- **`queue-safe` finished Task 1 cleanly before starting Task 2.** Holding the
  follow-up until `end_turn` let the agent read all `4.0` Acme bugs and emit a
  complete Acme report first, then drain the Corvid Labs request in the same
  thread (`2/2`, `0.0` stranded) at `2.07×` the dollar cost (`$0.00147` vs.
  `$0.00071`). Pick `steer` when follow-ups redirect or cancel in-flight work;
  pick `queue-safe` when follow-ups are independent next tasks that shouldn't
  leave the current task half-done.

## Try

1. Run `./run lessons/10-durability/a-persistence.ts --turns 200 --offline-only` and compare `written KB` and `cold resume ms` at 100 vs. 200 turns across `jsonl-replay`, `full-snapshots`, and `delta-periodic`.
2. Run `./run lessons/10-durability/b-pause-resume.ts --runs 1` and inspect the checkpoint JSON structure saved by `startToolBoundaryRun` vs. `runInterruptibleNode`.
3. Run `./run lessons/10-durability/d-steering.ts --runs 2` and inspect a `10d-steer-*` trace in `traces/raw/` to see how `{ type: "text", text: "[User follow-up]: ..." }` lands right after `tool_result` inside the `user` turn.

## Break it

1. In `a-persistence.ts`, change `--snapshot-every` from `20` to `2` vs. `200` on `--turns 200 --offline-only` to see `delta-periodic` slide continuously between `full-snapshots` (write-heavy, instant load) and `jsonl-replay` (tiny writes, full-log scan on cold resume).
2. In `b-pause-resume.ts`, add a `Math.random()` or timestamp branch before `ctx.interrupt()` inside `approvalNode` and watch `ctx.task` miss its memoized key or misroute `resumeValues`.
3. In `leases.ts`, comment out the `lease_epoch` check inside `SqlFencedQueue.completeRun` and rerun `c-leases-outbox.ts --offline-only`: zombie Worker 1's late write overwrites Worker 2's completed answer instead of being fenced with `AB002`.

## Persist vs. iterate

- **Persists:** append-only / delta checkpoint schemas, `lease_epoch` fencing checks (`AB002`), webhook `claim_id` + transactional `outbox` tables, SHA-256 source-fingerprint validators, `validateTranscript` wire-protocol checks, atomic drain-before-exit steering loops, and offline fault-injection tests (`durability.test.ts`).
- **Iterates:** snapshot interval `K`, lease TTLs, which tools trigger human pause gates, whether a UI button sends `steer` vs. `queue`, and prompt wording around resumed or redirected turns.

## Graduate it

Nothing graduated. Each mechanism here is built once: apart from the
re-creations this lesson moved to `replications/`, nothing else in the repo
checkpoints a run, leases work, stages an outbox or steers a run in flight.

- **`checkpoints.ts` and `durable-run.ts`** measure the replay vs. snapshots
  tradeoff of the resumable environment agent (candidate 2 in
  `templates/CANDIDATES.md`, which records these results).
- **`tool-boundary.ts` is a second kind of approval gate,** beside the kit's
  `runGated` (`kit/anthropic/gated.ts`, graduated from lesson 06). They share
  no code: `runGated` waits in the same process for its hook's answer, and
  `tool-boundary.ts` saves the pending call to disk and returns, so another
  process can resume it.
- **`validateTranscript` (`steering.ts`) is the likeliest to graduate.** It
  checks the Messages API's own ordering rules, nothing about the desk, so by
  the kit's rule its second use moves it to `kit/anthropic/`.
- **Still open: `usage.ts`.** Its `UsageTotals`, `emptyUsage` and `sumUsage`
  are a rewrite of lesson 09's (the same fields and the same sums), committed
  just before lesson 09's copy graduated into `kit/anthropic/subagent.ts` with
  two more counters (`denials`, `checks`). Moving lesson 10 onto the kit's
  copy is a rewrite, so walls step 4, which only moves code, leaves it for its
  own change.

## Journal prompts

- For your longest-running agent, how many turns can you afford to lose on a worker crash (`0` → `"sync"`, a few seconds of in-flight steps → `"async"`, or the whole run → `"exit"`)?
- Do your human-in-the-loop pauses happen cleanly before specific write tools (`tool-boundary`), or deep inside multi-step imperative functions (`interrupt()` + `task()`)?
- If the world changes while a run is paused for hours (a ticket closes, a PR updates, a branch moves), what fingerprint should invalidate the checkpoint?
- When a user sends a message mid-run, do they usually mean "change course now" (`steer`) or "do this next after you finish" (`queue-safe`)?

## Sources tested here

- [LangChain `langgraph`](../../docs/sources.md#langchain-langgraph) — `DeltaChannel` vs. O(N²) snapshots, tunable `durability` (`"sync"` / `"async"` / `"exit"`), and mid-node `interrupt()` + `@task` replay tested in `10a` and `10b`.
- [Earendil Works `pi-durable-cloudflare`](../../docs/sources.md#earendil-works-pi-durable-cloudflare) — single-writer SQLite transactional intents, `requestId` receipts, and `arm-before-admit` alarms tested in `10c`, on a re-creation now in [replications/pi-durable-cloudflare](../../replications/pi-durable-cloudflare/README.md).
- [Earendil Works `absurd`](../../docs/sources.md#earendil-works-absurd) — SQL queues + monotonically fenced `lease_epoch` (`AB002`) tested in `10c`.
- [LangChain `open-swe` (Robin)](../../docs/sources.md#langchain-open-swe-robin) — checkpointed transactional `outbox` + webhook `claim_id` (`10c`) and `SteerRace.tla` steer/queue loop-exit race (`10d`).
- [LangChain `openwiki`](../../docs/sources.md#langchain-openwiki) — code-owned `.run.json` state machine, SHA-256 source-fingerprint drift invalidation, and inverted-control lifecycle tools tested in `10c`.
- [Lauren Tan `poteto/noodle`](../../docs/sources.md#poteto-noodle) & [Stably `stablyai/orca`](../../docs/sources.md#stablyai-orca) — `control.ndjson` + lock + cursor + PID adoption vs. SQLite Dispatch/Mailbox + `pane_id` completion authority tested in `10d`, on re-creations now in [replications/noodle](../../replications/noodle/README.md) and [replications/orca](../../replications/orca/README.md).
