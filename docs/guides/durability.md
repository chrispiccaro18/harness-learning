# Durability: how a harness pauses, survives crashes, and accepts steering

**The question:** once a run outlives one synchronous HTTP request — pausing
for human approval, surviving worker crashes or lease expirations, emitting
webhooks, and accepting user messages mid-flight — how should the harness store
state, pause, fence stale workers, and steer the loop?

**Short answer:** store an **append-only delta log + periodic snapshots**
(`DeltaChannel` shape) with **`durability: "sync"`** whenever turns trigger side
effects or cost real money, pause at **explicit tool boundaries** unless you
genuinely need mid-function pauses (where `interrupt()` requires `@task`
memoization and deterministic control flow), pair multi-worker queues with
**monotonic `lease_epoch` fencing + transactional outboxes + source-fingerprint
checks**, and buffer mid-flight user messages to drain right after
`tool_result` blocks (`steer`) or atomically at `end_turn` (`queue-safe`).

## Persistence shapes & durability modes

Measured across a 100–200 turn deterministic benchmark and live `claude-haiku-5-5`
crash-and-resume desk runs (`10a`, `n = 2`/arm live):

| option | use it when | avoid it when | measured (`10a`) |
|---|---|---|---|
| **`jsonl-replay`** (append-only delta lines) | Runs are under ~100–200 turns and you want the simplest, dependency-free O(N) log. | Sessions reach thousands of turns where cold-parsing every line from turn 1 adds startup latency. | `56.2 KB` (100t) / `113.3 KB` (200t, `2.0×`), `0.532 ms` cold resume at 200t; live crash lost `0.0` turns (`$0.00077`). |
| **`full-snapshots`** (full state per step) | Runs are short (<20 turns) or need random-access time-travel to every step without replay. | Multi-dozen or 100+ turn transcripts where O(N²) I/O and disk growth compound. | **`2,654.1 KB`** (100t, `47.2×` jsonl) / **`10,567.8 KB`** (200t, `93.3×` jsonl, `3.98×` growth), `0.274 ms` cold resume at 200t. |
| **`delta-periodic`** (delta log + snapshot every `K` steps) | Long-running threads that want linear write volume *and* bounded cold-resume latency. | Very short runs where snapshot pointers add needless file/table bookkeeping. | `211.5 KB` (100t) / **`689.2 KB`** (200t, `15.3×` smaller than snapshots), `0.301 ms` cold resume at 200t; live crash lost `0.0` turns (`$0.00077`). |
| **`durability: "sync"` vs. `"async"` vs. `"exit"`** | `"sync"` when losing completed turns or tool work is unacceptable; `"async"` when DB write latency is high and losing 1–3 in-flight turns on hard crash is acceptable; `"exit"` for disposable or offline benchmarks. | `"exit"` on multi-step production runs; `"async"` around un-keyed external side effects. | Crash@50 lost **`0`** (`sync`, `226.3 ms` fg wait), **`3`** (`async`, `7.9 ms` fg wait — `29×` lower stall), **`50`** (`exit`, `3.2 ms`). Live crash on `exit` re-ran turn 1 (`+23%` tokens, `$0.00094` vs. `$0.00077`). |

## Pausing & resuming for humans

Measured on offline replay probes and live `claude-haiku-5-5` `$45` billing
credit approvals (`10b`, `n = 2`/arm):

| mechanism | use it when | avoid it when | measured (`10b`, `n = 2`/arm live) |
|---|---|---|---|
| **Explicit `tool-boundary` hook** | Pauses happen right before gated write tools (`issue_credit`, `refund`, `deploy`). | A single non-LLM code step needs multiple dynamic mid-function human prompts. | **seen in 2 of 2** live, **`1.0`** pre-pause audit effect, `1.0` credit, zero line-1 re-execution (`$0.00087`). |
| **Mid-node `interrupt()` without `@task`** | Pre-pause code is 100% pure computation with zero side effects or external calls. | Any audit log, DB write, API call, or LLM call precedes `interrupt()`. | **seen in 2 of 2** live, **`2.0`** audit effects (ran twice because resume re-executes the node from line 1). |
| **Mid-node `interrupt()` + `task(name, fn)`** | Imperative workflow functions need mid-node pauses with memoized pre-pause steps. | Branches before `interrupt()` depend on wall-clock time, TTLs, or mutable external state. | **seen in 2 of 2** live, **`1.0`** audit effect when deterministic; non-deterministic branch probe missed cache (`2×` effect) and misrouted `resumeValues[0]`. |

## Leases, outboxes & source-drift checks

Measured on `node:sqlite` `DatabaseSync` + `.run.json` fault injection and live
`claude-haiku-5-5` runs (`10c`, `n = 2`/arm):

| mechanism | use it when | avoid it when | measured (`10c`, `n = 2`/arm live) |
|---|---|---|---|
| **Single-writer SQLite + `arm-before-admit`** (`pi-durable-cloudflare`) | Each session maps naturally to one actor/Durable Object and you want internal intent+effect in one transaction. | You need cross-session SQL analytics or multi-worker pull queues without per-actor affinity. | `arm-before-admit` recovered `1/1` turn (`0` stranded) and deduped retries; `admit-before-arm` stranded `1` turn on crash. |
| **SQL queue + monotonic `lease_epoch` fencing** (`absurd`) | A pool of stateless workers pulls long-running tasks that may stall past lease TTL. | External side effects lack `${taskId}:${step}` idempotency keys (brief memory overlap before the zombie's next DB write still exists). | **seen in 2 of 2** live (`$0.00040`): Worker 2 reused step-1 checkpoint; `AB002` (`absurd`'s error for a checkpoint from an already-failed run) fenced `2/2` late zombie Worker 1 completions (`0` stale overwrites vs. `1` unfenced). |
| **Transactional `outbox` + webhook `claim_id`** (`open-swe`) | Inbound webhooks trigger runs and runs emit outbound Slack/email/webhook events. | Single-process CLI runs with no inbound events or outbound notifications. | **seen in 2 of 2** live: deduped duplicate webhooks and delivered `1.0` digest (`0` duplicates vs. `2` duplicates on unatomic dual-write). |
| **Code-owned `.run.json` + SHA-256 source fingerprint** (`openwiki`) | Runs pause across minutes/hours while underlying tickets or repo files can change, or an external host agent drives the queue via lifecycle tools. | Source data is immutable for the life of the run. | **seen in 2 of 2** fresh-state accuracy (`T-0011=closed`) with SHA-256 invalidation (`11.0` calls, `$0.00193`) vs. **seen in 0 of 2** (`T-0011=open`) without it (`10.0` calls, `$0.00162`). |

## Mid-run steering & control planes

Measured on async fake-model race probes and live `claude-haiku-5-5` mid-flight
redirects (`Acme Corp` → `Corvid Labs`, `10d`, `n = 2`/arm):

| option | use it when | avoid it when | measured (`10d`, `n = 2`/arm live) |
|---|---|---|---|
| **Naive shared-array `messages.push`** | Never while a turn or tool call is in flight. | Always — inserting `user` between `assistant(tool_use)` and `user(tool_result)` breaks wire adjacency. | **Invalid wire (`400`)** on turn 1 when follow-up arrived mid-tool. |
| **`steer`** (drain right after `tool_result`s + atomic exit drain) | Follow-ups redirect, narrow, or cancel in-flight work. | Interrupting mid-task would leave multi-step writes half-finished (`06d`). | **seen in 2 of 2** pivoted to Corvid Labs, **`0.0`** wasted Acme `get_ticket` calls, `3.0` turns, **`$0.00071`**, `6.6s`, `0` stranded, signed thinking preserved. |
| **`queue-safe`** (hold until `end_turn` + atomic drain-before-exit) | Follow-ups are sequential next requests and the current task should finish cleanly first. | The user is trying to abort an expensive wrong-direction search right now. | **seen in 2 of 2** finished Acme (`4.0` `get_ticket`s) then answered Corvid, `5.0` turns, `$0.00147` (`2.07×`), `11.5s`, **`0` stranded** (vs. `1` stranded in `queue-racy`). |
| **`control.ndjson` + lock (`noodle`) vs. SQLite Mailbox (`orca`)** | `control.ndjson` when you want zero-DB `cat`-inspectable logs + PID adoption; SQLite Mailbox when multiple producers/panes need transactional dedupe and `pane_id` completion authority. | `control.ndjson` if adopted CLI subprocesses rely on closed stdin pipes (`adoptedStdinSteerable = false`); SQLite Mailbox if schema migrations outweigh multi-producer needs. | Both delivered `2` unique commands and replayed `0` after restart; `orca` blocked rogue `paneId` settlement (`PaneAuthorityError`). |

## If cost doesn't matter

Use `delta-periodic` (`K = 20–50`) with `durability: "sync"`, gate approvals at
explicit `tool-boundary` checkpoints, back multi-worker runs with `lease_epoch`
fencing + a transactional `outbox` + SHA-256 source-fingerprint checks on
resume, and expose both a **Steer** button (interrupt at next `tool_result`) and
a **Queue** button (hold until `end_turn` with atomic drain-before-exit).

## Rules either way

- **Never push user messages directly into a live `messages` array.** Always
  buffer arrivals and drain either right after all `tool_result` blocks in the
  `user` message (`steer`) or atomically inside the `end_turn` exit check
  (`queue-safe`) so `tool_use` → `tool_result` adjacency, prompt-cache prefixes,
  and signed thinking blocks stay intact (`10d`).
- **Close the loop-exit race window,** the race `open-swe` checks in its TLA+
  spec, `SteerRace.tla`. Re-check the inbox *after* the closing `end_turn`
  model call returns before marking the run finished; otherwise messages sent
  during the final generation sit unread (`10d`).
- **Arm wakeup alarms before admitting work.** An early alarm that wakes on
  nothing is harmless; committing a `'placed'` turn before arming the alarm
  strands the turn if the process dies in between (`10c`).
- **Fence every multi-worker checkpoint and completion by `lease_epoch`.** Lease
  TTLs expire while slow LLM calls are still running; rejecting stale epochs
  (`AB002`) stops zombie workers from overwriting fresh results (`10c`), while
  `${taskId}:${step}` keys still protect external APIs (`06d`).
- **Hash mutable world inputs in long-paused checkpoints.** When underlying
  tickets or files change while a run is parked, resuming blindly ships stale
  pre-pause facts (seen in 0 of 2 without hash vs. 2 of 2 with hash in `10c`).

## Evidence

- [10 · Durability & async runs](../../lessons/10-durability/README.md) `[strength: mechanism + cost: preliminary + behavior: preliminary · deterministic + n=2/arm live (42 traces) · 1 session · claude-haiku-5-5]`:
  `a` (persistence shapes & durability modes, 100–200 turn deterministic
  benchmark + 12 live traces), `b` (`tool-boundary` vs. `interrupt()` +
  `task()`, deterministic replay + 12 live traces), `c` (SQLite DO alarms,
  `AB002` lease fencing, transactional outbox + `claim_id`, `.run.json` SHA-256
  drift invalidation, deterministic probes + 12 live traces), and `d` (`steer`
  vs. `queue-safe`, `SteerRace.tla`, `noodle` vs. `orca` control planes,
  deterministic probes + 6 live traces). Offline suite in
  `lessons/10-durability/durability.test.ts`.
- [`q-053` durability `10b` + `10d` screen](../../scripts/sweeps/runs/q-053.durability-10b-10d.md) `[strength: behavior: screened + cost · n=5/scenario (30 runs, 10/arm pooled) · 1 session · claude-haiku-5-5]`:
  `tool-boundary-and-steer` passed **`10/10` (`100.0%`, `$0.0008`/run, `5.3s`)**
  and `memo-and-queue-safe` passed **`10/10` (`100.0%`, `$0.0012`/run, `7.7s`)**
  vs. `baseline-unprotected` at **`0/10` (`0.0%`)** (`5/5` duplicate pre-interrupt
  audits on `10b-pause-resume`, `5/5` failed redirects on `10d-steering`;
  `+100.0 pp, p < 0.0001`). `tool-boundary-and-steer` matched `memo-and-queue-safe`
  at `-32%` API cost and `0.69×` wall time (`$0.0279` total).
- [`q-056` durability `10b` + `10d` confirmation (`spain`)](../../scripts/sweeps/runs/q-056.durability-confirm.md) `[strength: behavior: confirmed + cost · n=10/scenario (60 runs, 20/arm pooled) · 1 fresh sweep on spain · claude-haiku-5-5]`:
  confirmed `q-053` at `n = 10` (`$0.0559` total): `tool-boundary-and-steer`
  passed **`20/20` (`100.0%`, `$0.0008`/run, `3.6s`)** and `memo-and-queue-safe`
  passed **`20/20` (`100.0%`, `$0.0012`/run, `5.0s`)** vs. `baseline-unprotected`
  at **`0/20` (`0.0%`)** (`+100.0 pp, p < 0.0001`), with
  `tool-boundary-and-steer` saving `33%` API cost and `28%` wall time vs.
  `memo-and-queue-safe`.

**Revisit when:** sessions pass 1,000+ turns or carry multi-megabyte tool
outputs (where SQLite WAL vs. JSONL byte-offset compaction diverges), multiple
concurrent workers contend over network Postgres rather than local SQLite, or
mid-stream `AbortController` token cancellation is compared against waiting for
the in-flight `tool_result` boundary on slow reasoning models.
