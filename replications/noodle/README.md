# noodle: a file-backed control plane for steering running workers

A re-creation of noodle's control file. Commands are appended to
`control.ndjson` under a lock, an ack log serves as the replay cursor, and a PID
record lets a restarted orchestrator adopt a worker that's still alive. Lesson
10 built it (`28f3876`) to compare against [orca's mailbox](../orca/README.md)
as a durable way to deliver mid-run steering. It lived in
`lessons/10-durability/runtime.ts` until walls step 4a moved it here (the last
lesson commit that held it is `9063c8e`).

| file | what it is |
|---|---|
| `control-plane.ts` | `NoodleFileControlPlane`, the re-creation |
| `probe.ts` | noodle's row of lesson 10d's transport table |
| `noodle.test.ts` | offline tests: the row, and deterministic ids that dedupe a retry |

```bash
./run replications/noodle/probe.ts
```

## Upstream

[poteto/noodle](https://github.com/poteto/noodle) at
`82d2921c52370f23f29086de81ccfb600939c037` (`82d2921`, 2026-03-19), as read
first-hand on 2026-11-30 in [notes/noodle-harness.md](../../notes/noodle-harness.md).
The differences below come from those notes, not from a fresh diff against
upstream.

## Claim

[noodle](../../docs/sources.md#poteto-noodle): an append-only control file with
deterministic command ids and an ack cursor gives idempotent replay of
external commands across a restart, with no database. Workers adopted after a
restart can't be steered over stdin.

## Differences

- **Lock:** upstream appends under `flock` (`loop/control.go`). Here an
  `O_EXCL` lock file is created and removed around each append. Unlike
  `flock`, it outlives a process that dies while holding it.
- **Ids:** upstream gives a command without an id a deterministic SHA-256 id
  (`loop/control.go`). Here it's the first 16 hex characters of the SHA-256 of
  `mode:text`. The input and the truncation are guessed.
- **Cursor:** upstream dedupes against `processedIDs`, loaded from
  `control-ack.ndjson`, plus a separate `last-applied-seq` (`loop/control.go`).
  Here the cursor is the highest `seq` in the ack log, and a command's `seq`
  is its line number in `control.ndjson`.
- **Commands:** here only `steer` and `queue` with a text, lesson 10d's
  vocabulary rather than noodle's own control verbs.
- **Adoption:** upstream scans `.noodle/sessions/*/process.json` on restart,
  adopts live PIDs, reconciles stale stages and classifies failures
  (`loop/reconcile.go`, `runtime/process_recover.go`,
  `internal/failure/taxonomy.go`). Here there is one `process.json` and a
  `kill(pid, 0)` liveness check. An adopted worker is always reported
  unsteerable over stdin, as upstream's `NoopController` makes it
  (`dispatcher/command.go`).
- **Left out:** the scheduler (`mise.json`, `orders-next.json`), worktrees,
  and provider CLI dispatch.

## What it found

Lesson 10d's transport table, noodle's row (deterministic, one run, first on
2026-12-01). The probe gives the same row after the move to this folder
(2026-12-02), apart from the live PID.

| transport | unique delivered | replayed after restart | rogue/stale guard |
|---|---:|---:|---|
| noodle (control.ndjson + lock + PID) | 2 | 0 | PID adopted (stdin=false) |

Orca's mailbox delivered the same 2 and replayed 0. The two differ in how:
noodle needs no database, dedupes when it drains and adopts live workers after
a restart, while orca dedupes when a message is inserted, inside SQLite, and
checks which pane may settle a dispatch.
