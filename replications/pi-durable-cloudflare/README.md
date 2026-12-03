# pi-durable-cloudflare: a single-writer session that arms its alarm before admitting work

A re-creation of the crash-ordering part of pi-durable-cloudflare's Durable
Object `Session`. It covers the one alarm slot, `requestId` receipts and
task-scoped intents, all in one SQLite database per session. Lesson 10 built it
(`28f3876`) to test what happens when a process dies between committing a turn
and arming the alarm that would wake it. It lived in
`lessons/10-durability/runtime.ts` until walls step 4a moved it here (the last
lesson commit that held it is `9063c8e`).

| file | what it is |
|---|---|
| `session.ts` | `SingleWriterDurableSession`, the re-creation, and the `SimulatedCrashError` its probe throws |
| `probe.ts` | rows 1a and 1b of lesson 10c's fault-injection matrix |
| `pi-durable-cloudflare.test.ts` | offline tests: the two rows, and a reused `requestId` with a different payload |

```bash
./run replications/pi-durable-cloudflare/probe.ts
```

## Upstream

[earendil-works/pi-durable-cloudflare](https://github.com/earendil-works/pi-durable-cloudflare)
at `b68bf924c6668c92a2da3413b4261ed8b8276f32` (`b68bf92`, 2026-11-10), as read
first-hand on 2026-11-30 in
[notes/pi-durable-cloudflare-harness.md](../../notes/pi-durable-cloudflare-harness.md).
The differences below come from those notes, not from a fresh diff against
upstream.

## Claim

[pi-durable-cloudflare](../../docs/sources.md#earendil-works-pi-durable-cloudflare):
arm the alarm before admitting work, because "an early alarm is harmless; a
missing one strands the turn" (`src/session.ts:478-479`), and commit internal
intents in the same SQLite transaction as their effect, so a crash can't split
them.

## Differences

- **Runtime:** upstream is a Cloudflare Durable Object on DO SQLite
  (`src/session.ts`, `openDurableObjectSqliteStorage`), evicted and woken by
  the platform. Here it's `node:sqlite` on a local file. A crash is a thrown
  `SimulatedCrashError`, and a restart is opening the same file again.
- **Alarm:** upstream multiplexes durable sleeps (`wake.at`) and a 60 s
  heartbeat onto Cloudflare's single alarm (`#arm(wake)`), serializes alarm
  writes (`#alarmWrites`), and the platform fires it (`src/session.ts`). Here
  an `alarm_slot` row stands in for the alarm, there are no sleeps, only the
  heartbeat, and the caller fires it by calling `runAlarm`.
- **Order:** upstream only arms first (`src/session.ts`, `#arm` before
  admitting). The `order: "admit-before-arm"` switch is this replication's, to
  give the probe its counterfactual.
- **Receipts:** upstream keeps `ConversationCommandReceipts` for
  `conversation.create`, `conversation.fork` and `prompt.submit`, fed by a
  client `CommandOutbox` (`src/session.ts`, `src/client/command-outbox.ts`).
  Here one `command_receipts` table covers prompts only, and the probe replays
  requests by hand instead of through a client outbox. The payload hash (the
  first 16 hex characters of SHA-256) is guessed.
- **Intents:** upstream persists `ScheduleIntent` documents inside
  `api.commit(tx)`, keyed by `api.taskId` (`src/tools.ts`), and delivers
  schedules in three durable phases with DST-aware calendar math
  (`src/schedule.ts`). Here a `schedule_intents` row with a run count stands
  for the intent, and nothing is delivered.
- **Turns:** upstream runs a model turn through its harness, and its recovery
  test expects an interrupted turn to end `"unanswered"`
  (`test/recovery.test.ts`). Here `runAlarm` calls a runner the caller passes,
  and a recovered turn ends `done`.
- **Left out:** hibernating WebSockets and Chord delta streaming, the search
  subagent (`src/search.ts`), and the demo's missing auth.

## What it found

Lesson 10c's offline matrix, rows 1a and 1b (deterministic, one run, first on
2026-12-01). The probe gives the same rows after the move to this folder
(2026-12-02).

| mechanism | fault injected | stranded / stale | dup effects | fenced / deduped | outcome |
|---|---|---:|---:|---:|---|
| `1a. SQLite DO (admit-before-arm)` | crash after commit before alarm | 1 | 0 | 0 | turn stranded (no alarm armed) |
| `1b. SQLite DO (arm-before-admit)` | crash + client retry + intent replay | 0 | 0 | 2 | alarm recovered 1 turn, 0 stranded |
