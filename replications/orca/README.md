# orca: a SQLite mailbox where only the owning pane may settle a dispatch

A re-creation of the Dispatch and Mailbox part of orca's coordinator. Messages
are deduplicated by id, and only the pane that owns a dispatch may drain its
mail or settle it. Lesson 10 built it (`28f3876`) to compare against
[noodle's control file](../noodle/README.md) as a durable way to deliver
mid-run steering. It lived in `lessons/10-durability/runtime.ts` until walls
step 4a moved it here (the last lesson commit that held it is `9063c8e`).

| file | what it is |
|---|---|
| `mailbox.ts` | `OrcaDispatchMailbox`, the re-creation |
| `probe.ts` | orca's row of lesson 10d's transport table |
| `orca.test.ts` | offline tests: the row, and a wrong pane refused on drain and settle |

```bash
./run replications/orca/probe.ts
```

## Upstream

[stablyai/orca](https://github.com/stablyai/orca) at
`4821bdf72556e22c8765a2266445f26b46a39952` (`4821bdf7`, 2026-11-30), as read
first-hand on 2026-11-30 in [notes/orca-harness.md](../../notes/orca-harness.md).
The differences below come from those notes, not from a fresh diff against
upstream.

## Claim

[orca](../../docs/sources.md#stablyai-orca): a SQLite Dispatch and Mailbox
with strict pane-identity completion authority keeps a stale retry or the
wrong pane from settling an active dispatch, across crashes and restarts
("payload knowledge alone grants no authority", per the notes).

## Differences

- **Schema:** upstream is a Run / Task DAG / Dispatch / Mailbox engine across
  52 migrations (`create-core-tables-sql.ts`, `create-graph-tables-sql.ts`).
  Here there are two tables, `dispatches` and `mailbox`, with no runs, tasks,
  DAG, circuit breaker (`dispatch-circuit-breaker.ts`), nesting cap
  (`nested-worker-depth.ts`) or remote servers.
- **Authority:** upstream refuses completion from any pane but the
  dispatch's own (`lifecycle-reconciliation.ts`). Here `settleDispatch` and
  `drainMail` both check `pane_id`. The `PaneAuthorityError` name is this
  replication's.
- **Dedupe:** here `mailbox.msg_id` is `UNIQUE`, and a repeat send is an
  `INSERT OR IGNORE`. The notes record idempotent `mutation_receipts` and
  `structured_mail_sends` upstream, but not how mail is keyed, so the
  `msg_id` key is guessed.
- **States:** upstream separates `Settled`, `Ended` and `Destroyed`. Here a
  dispatch only goes from `active` to `settled`.
- **Delivery:** upstream workers get mail through injected CLI preambles
  (`worker_done`, `ask`, `check`). Here `drainMail` returns the undelivered
  rows and marks them delivered in one transaction.

## What it found

Lesson 10d's transport table, orca's row (deterministic, one run, first on
2026-12-01). The probe gives the same row after the move to this folder
(2026-12-02).

| transport | unique delivered | replayed after restart | rogue/stale guard |
|---|---:|---:|---|
| orca (SQLite Dispatch/Mailbox + pane ID) | 2 | 0 | blocked wrong paneId settlement |

Noodle's control file delivered the same 2 and replayed 0. The two differ in
how: noodle needs no database, dedupes when it drains and adopts live workers
after a restart, while orca dedupes when a message is inserted, inside SQLite,
and checks which pane may settle a dispatch.
