# `earendil-works/pi-durable-cloudflare`: First-Hand Harness Analysis

- **Repository:** [`earendil-works/pi-durable-cloudflare`](https://github.com/earendil-works/pi-durable-cloudflare) (MIT; TypeScript + Cloudflare Workers / Durable Objects SQLite + React 19 client)
- **Pinned commit:** `b68bf924c6668c92a2da3413b4261ed8b8276f32` (`b68bf92`, committed `2026-11-10`, `chore: update dependencies`)
- **Read first-hand:** `2026-11-30` (`src/{index,chat,session,protocol,schedule,tools,search}.ts`, `src/client/{command-outbox,usePiSession}.ts`, `wrangler.jsonc`, and `test/*.test.ts`)
- **Evidence kind:** *described* (outside, Earendil Works; Worker, Durable Object `Session`, tools, durable tasks, subagent search, client outbox, and 11 Miniflare/Vitest test files inspected directly; no latency/throughput benchmarks)

## Tradeoffs Summary (Through the Lens of Harness Lab)

| Design Choice | What It Buys | What It Costs / Open Tension | Related Lesson |
|---|---|---|---|
| **One Cloudflare Durable Object (`Session`) per session with embedded DO SQLite (`openDurableObjectSqliteStorage`)** (`src/session.ts:154-226`) | Single-writer actor isolation per session with zero-network-hop SQLite, automatic scale-to-zero hibernation, and multiplayer fan-out without Postgres or a worker fleet. | Ties runtime to Cloudflare Durable Objects' single-alarm limit, eviction model, and per-DO bounds; no cross-session global queries; sample has no auth/rate-limiting (`README.md:18,75`). | [`06 · Recovery`](../docs/guides/recovery.md), [`dependency-layers.md`](../docs/dependency-layers.md) |
| **Multiplexed single DO alarm (`#arm(wake)`) with arm-before-admit + 60s active heartbeat** (`src/session.ts:218-264,478-480,653-667`) | Handles both long durable sleeps (`wake.at`) and eviction recovery (`HEARTBEAT_MS = 60_000`) on Cloudflare's single alarm slot; deletes alarm when idle for zero background wakeups. | Up to ~60s recovery latency on mid-generation eviction if no client reconnects; alarm writes must serialize (`#alarmWrites`) and arm *before* admitting work; storage/alarm errors trigger hard `ctx.abort(...)`. | [`06 · Recovery`](../docs/guides/recovery.md) |
| **Hibernating WebSockets + `Conversation.watch()` Chord delta ops (`conversation.view` + `conversation.ops`)** (`src/session.ts:241,552-586`, `usePiSession.ts:71-100`) | Live multiplayer streaming (tokens, tool progress via `pi.live`, inbox, task graph) survives DO hibernation via `serializeAttachment`/`#restoreViews()` and compact `@earendil-works/chord/delta` ops. | Stateful client sync (`ConversationTranscript`, `applyImmutable`, gap-filling); couples client and server to `@earendil-works/chord` + `@earendil-works/pi-durable` rather than plain HTTP/SSE. | [`05 · Long sessions`](../docs/guides/long-sessions.md), [`09 · Composition`](../docs/syllabus.md#09--composition) |
| **End-to-end `requestId` idempotency (client `CommandOutbox` + transactional `ConversationCommandReceipts` + `submission` dedupe)** (`command-outbox.ts:16-57`, `session.ts:62-75,406-493`) | Reconnecting clients safely replay unacknowledged `conversation.create`, `conversation.fork`, and `prompt.submit` commands without duplicating state; mismatched reused `requestId` fails loudly. | Requires `ConversationCommandReceipts` doc family and client outbox; `requestId` keys are never garbage-collected in the sample. | [`06 · Recovery`](../docs/guides/recovery.md) |
| **Explicit tool replay contracts (`replay: "safe"`) + task-scoped intent docs (`ScheduleIntent`) & ownership lookup** (`src/tools.ts:175-255`, `src/search.ts:151-203`) | Collapses the intent-vs-effect crash window to zero for in-DO mutations by persisting `ScheduleIntent` or child-conversation ownership inside the same `api.commit(tx)` keyed by `api.taskId`. | Only covers durable state inside the DO's SQLite transaction; external APIs still need receiver-side keys (`get_weather` is marked `replay: "safe"` with `Math.random()`, making replay non-deterministic). | [`04 · Tool design`](../docs/guides/tool-design.md), [`06 · Recovery`](../docs/guides/recovery.md) |
| **Durable task-owned search subagent (`ownership: { kind: "task", taskId }`) + search-turn corpus exclusion** (`src/search.ts:74-124,151-203`) | Keeps cross-conversation search out of parent context; survives DO eviction via `scanConversations({ ownerTaskId: api.taskId })` + deterministic `requestId: "search-history:${api.taskId}"`; excludes subagent/search turns to prevent self-referential loops. | Extra child conversation + LLM turn(s); linear case-insensitive substring scan across ownerless conversations (paged in separate commits) will degrade on large histories. | [`05 · Context`](../docs/guides/long-sessions.md), [`09 · Composition`](../docs/syllabus.md#09--composition) |
| **Minute-granularity clock section & self-contained scheduled prompts** (`src/chat.ts:30-35`, `src/protocol.ts:25-41`) | Avoids appending a system-prompt delta on every sub-minute turn; recurring schedules inject the next-schedule instruction + `sourceScheduleId` into delivered prompts (guarded by `ScheduleDeliveries`). | Still appends a system-prompt delta across minute boundaries; recurring chains rely on the model calling `schedule` with `sourceScheduleId` (stops silently if the model forgets or a turn fails). | [`05 · Caching`](../docs/guides/caching.md), [`06 · Control`](../docs/guides/control.md) |

---

## Architecture & Concrete Mechanisms

- **Arm-before-admit single-alarm multiplexing (`src/session.ts:478-480,653-667`):**
  > *"Arm before admitting work: `onWake` runs after the commit, so an instance that dies in between is still woken. An early alarm is harmless; a missing one strands the turn."* (`src/session.ts:478-479`)
  `constructor` wraps `#initialize()` in `ctx.blockConcurrencyWhile`, sets a 60s fallback alarm before `Harness.open`, and calls `ctx.abort(...)` on fatal storage/alarm errors.
- **Transactional idempotency & DST scheduling (`src/schedule.ts`, `src/tools.ts:175-255`):** `DeliverScheduledInstruction` runs 3 durable phases (`wait` → `mark` → `deliver`) with `ScheduleDeliveries` recursion blocking, atomic `ScheduleIntent` dedupe, and DST-aware wall-clock calendar math (`nextRecurrenceRunAt`, `src/schedule.ts:99-192`).
- **Crash-idempotent subagent (`src/search.ts:74-124,151-203`):** `searchHistoryTool` (`replay: "safe"`) reuses any existing child conversation matching `ownerTaskId: api.taskId` + deterministic `requestId: "search-history:${api.taskId}"`, and `searchConversations` skips owned subagents and turns invoking `search_history`.

---

## Tests, Benchmarks & Verified Limitations

- **Tests:** 11 Vitest + `@cloudflare/vitest-plugin` (Miniflare/workerd DO SQLite + `evictDurableObject` / `runDurableObjectAlarm`) + `fauxProvider` test files (`test/recovery.test.ts`, `chat.test.ts`, `schedule.test.ts`, `search.test.ts`, `inbox.test.ts`, etc.). Zero benchmarks.
- **Verified limitations:** (1) `test/recovery.test.ts:64-122` verifies eviction resumes an interrupted `"placed"` turn to `"unanswered"` (since `Session` opens with real OpenAI without a mocked key) rather than end-to-end `"done"`; (2) demo-only auth/rate-limiting (`README.md:18,75`); (3) LLM-in-the-loop recurrence breaks silently if the model forgets to call `schedule`; (4) unbounded `ConversationCommandReceipts` and linear `searchConversations` scan; (5) non-deterministic `Math.random()` inside `replay: "safe"` `get_weather`.

---

## How It Expands Harness Lab's Tradeoff Map

- **Per-session Durable Object SQLite vs. shared Postgres pull-workers ([`06 · Recovery`](../docs/guides/recovery.md)):** Contrasts directly with [`absurd`](absurd-harness.md): single-writer DO SQLite collapses internal intent-vs-effect crash windows into one transaction and supports hibernating multiplayer streaming, trading away Postgres global queryability and platform independence.
- **Crash-idempotent subagents & corpus hygiene ([`09 · Composition`](../docs/syllabus.md#09--composition)):** Keying child conversations by `ownerTaskId` + deterministic `requestId` avoids duplicate subagents on crash-replay, while excluding search turns prevents self-referential history pollution.

---

## Related Repos, Papers & Tools Referenced

- **`@earendil-works/pi-durable`**, **`@earendil-works/chord`**, **`@earendil-works/pi-ai`**, **Cloudflare Durable Objects**, **`partysocket`**, **`@cloudflare/vitest-plugin`**, and the [Pi Durable announcement](https://earendil.com/posts/pi-durable/).
