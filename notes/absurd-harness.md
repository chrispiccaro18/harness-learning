# `earendil-works/absurd`: First-Hand Harness Analysis

- **Repository:** [`earendil-works/absurd`](https://github.com/earendil-works/absurd) (Apache-2.0; PL/pgSQL + TypeScript, Python, Go SDKs + Go/SolidJS `habitat` UI + `absurdctl` CLI)
- **Pinned commit:** `eb362734b02e51a167a3cb0b5b306424f74406b2` (`eb36273`, committed `2026-11-08`, `docs(habitat): warn about missing built-in authentication`)
- **Read first-hand:** `2026-11-30` (`sql/absurd.sql`, `sdks/typescript/src/index.ts`, `sdks/typescript/examples/agent-loop/agent-loop.ts`, `docs/patterns/pi-ai-agent.md`, `habitat/internal/server/{server,handlers}.go`, `tests/test_lock_ordering.py`, `docs/{concepts,comparison,storage,tools/habitat,patterns/living-with-code-changes}.md`)
- **Evidence kind:** *described* (outside, Earendil Works / Armin Ronacher; SQL stored procedures, SDKs, `habitat` server, and ~9,237-line test suite inspected directly; no throughput/latency benchmarks in-repo)

## Tradeoffs Summary (Through the Lens of Harness Lab)

| Design Choice | What It Buys | What It Costs / Open Tension | Related Lesson |
|---|---|---|---|
| **Single Postgres SQL schema as the entire engine (`sql/absurd.sql`, 3,158 lines)** | Zero extra infrastructure beyond Postgres (no Temporal Server, broker, or control plane); atomic transactional invariants (`FOR UPDATE SKIP LOCKED`, lock ordering, `ON CONFLICT`); thin SDKs (TS 1,633 lines, Python 2,411 lines, Go ~1,917 lines). | Pull-only workers polling Postgres (`pollInterval` default `0.25s`); Postgres becomes the throughput/storage ceiling; no built-in push triggers, rate limiting, or workflow-level determinism sandbox. | [`06 · Recovery`](../docs/guides/recovery.md), [`dependency-layers.md`](../docs/dependency-layers.md) |
| **Explicit step-checkpoint replay (`ctx.step` / `beginStep`+`completeStep`) over deterministic VM replay** (`sdks/typescript/src/index.ts:390-457`) | Ordinary application code without Temporal-style determinism restrictions; `beginStep`/`completeStep` lets external loops (Pi's `message_end` callback) append checkpoints per message with automatic `#2`, `#3` numbering. | Code *outside* steps re-executes on retry; retries are task-level (not per-step); renaming steps requires manual versioning (`step:v2`); brief overlapping execution is possible on lease expiry, so external side effects still need external idempotency keys (`${ctx.taskID}:...`). | [`06 · Recovery`](../docs/guides/recovery.md), [`09 · Composition`](../docs/syllabus.md#09--composition) |
| **Per-queue 5-table layout (`t_`, `r_`, `c_`, `e_`, `w_`) + optional weekly UUIDv7 partitioning + `i_` side table** (`sql/absurd.sql:222-312`) | Workload isolation per queue; simple unpartitioned default (`fillfactor=70`) plus policy-driven `pg_cron` weekly partition provisioning and empty-partition `DETACH CONCURRENTLY` + drop. | Queue names capped at 57 UTF-8 bytes; weekly `<YWW>` tags roll over every 10 years; `DETACH CONCURRENTLY` requires disabling `_d` default partitions. | [`06 · Recovery`](../docs/guides/recovery.md), [Phase 3](../docs/syllabus.md#phase-3-customer-ops-orchestrator) |
| **Lease-based claims (`claim_task`) with checkpoint-driven extension + `fatalOnLeaseTimeout` fail-stop** (`sql/absurd.sql:915-1078,1468-1553`, `index.ts:1277-1300`) | Automatic lease renewal on checkpoint/`heartbeat()`; `set_task_checkpoint_state` fences stale/cancelled runs (`AB001`/`AB002`) and ignores writes from older attempts; TS workers default to `process.exit(1)` at `2 × claimTimeout` to cap zombie overlap. | Between lease expiry and the stale worker's next DB call (or `2×` fatal timer), two attempts can run concurrently in memory; `claim_task` bounds expired-lease sweeps to `greatest(v_qty, 1)` per poll. | [`06 · Recovery`](../docs/guides/recovery.md) |
| **Immutable first-write-wins events (`e_<queue>`) + race-free `await_event` sentinel locking** (`sql/absurd.sql:1700-1979`) | Eliminates emit-before-await races without a pub/sub broker: `await_event` pre-inserts a `payload IS NULL` sentinel and locks `FOR SHARE` before locking `r_<queue>`, matching `emit_event`'s lock order; payloads cache permanently into `c_<queue>`. | Single-shot per event name (subsequent emits silently ignored—not a stream); `e_<queue>` stays unpartitioned even on partitioned queues and relies on TTL cleanup (`cleanup_events`). | [`06 · Recovery`](../docs/guides/recovery.md), [`09 · Composition`](../docs/syllabus.md#09--composition) |
| **Cross-queue-only `ctx.awaitTaskResult()` + rolling-deploy unknown-task deferral** (`sdks/typescript/src/index.ts:581-585,1315-1341`) | Prevents same-queue parent–child deadlocks at the SDK boundary; unknown task names defer via `schedule_run` with 15–30s deterministic jitter so old workers coexist with new deployments. | Parent–child orchestration requires separate queues and holds a parent worker slot while polling with backoff (`50ms`→`1000ms`) + heartbeats (unlike `awaitEvent`, which suspends and frees the slot). | [`09 · Composition`](../docs/syllabus.md#09--composition) |
| **Direct-to-Postgres Go/SolidJS `habitat` dashboard with no built-in auth** (`habitat/internal/server/server.go:121`, `docs/tools/habitat.md:7-11,93`) | Single-binary operational visibility over queues, tasks, runs, checkpoints, and events. | No authentication; although `docs/tools/habitat.md:93` calls Habitat *"a read-only view"*, `server.go:121` mounts `POST /api/tasks/retry` (`handleRetryTask`), which mutates state and can spawn new tasks (`spawn_new: true`). | [`06 · Control`](../docs/guides/control.md) (`06g`) |

---

## Architecture & Concrete Mechanisms

- **Single-SQL-file engine (`sql/absurd.sql`, 3,158 lines):** Creates per-queue `t_<q>` (tasks), `r_<q>` (runs), `c_<q>` (checkpoints), `e_<q>` (events), `w_<q>` (waits), and `i_<q>` (idempotency side table for partitioned queues). Uses `absurd.portable_uuidv7()` and `absurd.current_time()` (honoring `absurd.fake_now` for deterministic time-travel tests).
- **Lock ordering & stale-run fencing (`sql/absurd.sql:1094-1553,1995-2016`):** `complete_run`, `fail_run`, and `cancel_task` all lock `r_<q>` `FOR UPDATE` *before* `t_<q>` to prevent deadlocks. `set_task_checkpoint_state` raises `AB001` on cancelled tasks and `AB002` on already-failed runs, atomically extends `claim_expires_at`, and rejects overwrites from older attempts.
- **Two agent-loop checkpoint patterns:** Whole-turn checkpoints (`sdks/typescript/examples/agent-loop/agent-loop.ts:31-82`, wrapping `generateText` + tools in one `ctx.step`) vs. per-message decomposed checkpoints (`docs/patterns/pi-ai-agent.md:39-98`, using `beginStep`/`completeStep` inside Pi's `message_end` callback).

---

## Tests, Benchmarks & Verified Limitations

- **Tests:** ~9,237 lines across 20 Python Postgres/CLI test files (including `tests/test_lock_ordering.py` proving deadlock freedom under `deadlock_timeout = '100ms'`) plus 12 TypeScript SDK test files, Python/Go parity tests, and Habitat HTTP handler tests. Zero throughput/latency benchmarks in-repo.
- **Verified limitations:** (1) `habitat` docs claim read-only while `server.go:121` exposes unauthenticated mutating `POST /api/tasks/retry`; (2) brief overlapping execution across lease expiry or step renames requires external idempotency keys (`${ctx.taskID}:...`); (3) same-queue `awaitTaskResult` throws and polling holds a worker slot; (4) `examples/agent-loop/agent-loop.ts:29-30` loops `while (step < 20)` without incrementing `step`.

---

## How It Expands Harness Lab's Tradeoff Map

- **Third durable-execution point beside Temporal and Vercel Workflow ([`06 · Recovery`](../docs/guides/recovery.md)):** Postgres-only, pull-based, no compiler magic and no separate orchestration cluster—operationalizing `06d`'s exact split (checkpoints for cheap replay; external `${ctx.taskID}:...` keys for side-effect guarantees) while adding multi-worker lease fencing (`AB002` + `fatalOnLeaseTimeout`) and durable suspension (`sleepUntil`/`awaitEvent`).
- **Checkpoint granularity tradeoff (`06d`):** Whole-turn checkpoints vs. per-message `beginStep`/`completeStep` checkpoints trade DB round-trips against crash-replay blast radius.

---

## Related Repos, Papers & Tools Referenced

- **Armin Ronacher, [Absurd Workflows](https://lucumr.pocoo.org/2025/11/3/absurd-workflows/)**, **PGMQ**, **Temporal**, **Cadence**, **Inngest**, **DBOS**, **`@mariozechner/pi-agent-core`**, **Vercel AI SDK**, **`pg_cron`**.
