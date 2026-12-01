# `openai/codex`: First-Hand Harness Analysis

- **Repository:** [`openai/codex`](https://github.com/openai/codex) (Apache-2.0, Rust `codex-rs/` 130+ workspace crates + thin TS/Python subprocess SDKs)
- **Pinned commit:** `1ba4c7b4fb7f6e89b702c5bc496b127e2172ad5f` (`1ba4c7b`, committed `2026-12-01`)
- **Read first-hand:** `2026-11-30` (SQ/EQ protocol, turn loop, WebSocket client session, `apply_patch` Lark grammar & fuzzy matcher, unified exec, `RwLock` parallel scheduling, `bwrap`+`seccomp`/Seatbelt/Windows sandboxes, Starlark `execpolicy`, Guardian reviewer, local/remote/speculative compaction, two-phase memory pipeline, MultiAgent V2, hooks, and wire-level test suite)
- **Evidence kind:** *described* (outside, OpenAI; primary-source Rust code, Starlark policies, and integration tests read directly; no live API runs executed)

## Tradeoffs Summary (Through the Lens of Harness Lab)

| Design Choice | What It Buys | What It Costs / Open Tension | Related Lesson |
|---|---|---|---|
| **SQ/EQ async protocol + Rust `app-server` (stdio/WS/UDS) + thin TS/Py subprocess SDKs** (`codex-rs/protocol/src/protocol.rs:1-4`, `app-server/src/transport.rs:33-36`, `sdk/typescript/src/exec.ts:95`) | One canonical Rust core shared by TUI, CLI, IDE/daemon, and SDKs; clean event streaming and out-of-process isolation. | Heavy multi-crate workspace (130+ crates); TS/Py callers pay subprocess + JSONL/RPC boundary overhead instead of in-process hooks. | [`09 · Composition`](../docs/guides/composition.md), [`06 · Control`](../docs/guides/control.md) |
| **Responses API over persistent WebSocket + `x-codex-turn-state` sticky routing + incremental payloads** (`codex-rs/core/src/client.rs:175,186,381-410`) | Lower per-step latency and bandwidth within a turn by sending only incremental items over a reused turn-scoped WebSocket and preserving KV-cache affinity via sticky routing. | Complex invalidation state machine (`NonIncrementalReason`); reusing `ModelClientSession` across turns replays stale sticky-routing tokens and causes backend routing bugs. | [`05 · Caching`](../docs/guides/caching.md), [`08 · Providers`](../docs/guides/providers.md) |
| **Freeform Lark-grammar `apply_patch` + 4-pass fuzzy `seek_sequence`** (`apply_patch_spec.rs:9-28`, `seek_sequence.rs:12-111`) | Eliminates JSON string-escaping errors on patches; tolerates trailing/leading whitespace and Unicode punctuation drift (typographic dashes/quotes). | Provider/model-specific (`syntax: "lark"` custom grammar tool suited to GPT-5+); fuzzy matching can mask subtle whitespace mismatches when context is sparse. | [`04 · Tool design`](../docs/guides/tool-design.md), [`04 · Schemas`](../docs/guides/schemas.md) |
| **Single `Arc<RwLock<()>>` for parallel vs. exclusive tool scheduling** (`codex-rs/core/src/tools/parallel.rs:55-62,344-356`) | Simple, zero-coordinator concurrency: read-safe tools acquire `lock.read().await` concurrently while mutating/serial tools acquire `lock.write().await` as a barrier. | Coarse global barrier (an exclusive tool blocks all concurrent reads); writer starvation or head-of-line blocking under mixed batches. | [`04 · Tool design`](../docs/guides/tool-design.md), [`06 · Control`](../docs/guides/control.md) |
| **Deferred tools + local BM25 `tool_search` + V8 `code_mode`** (`tool_search.rs:14-17,44-54`, `code-mode/src/lib.rs:1-9`) | Keeps initial tool prompt compact when many MCP/plugin tools exist; lets the model discover tools via BM25 or compose multi-tool calls in JS/TS. | Extra discovery round-trip or V8 host lifecycle complexity; `code_mode` currently lacks full critical-path timing capture (`parallel.rs:88`). | [`04 · Tool design`](../docs/guides/tool-design.md), [`09 · Composition`](../docs/guides/composition.md) |
| **OS-level sandboxing (`bwrap`+`seccomp` / Seatbelt / RestrictedToken) + Starlark `execpolicy` + Guardian LLM reviewer** (`sandboxing/src/manager.rs:47-61`, `execpolicy/src/parser.rs:55-86`, `orchestrator.rs:114-420`, `guardian/mod.rs:1-3`) | Defense-in-depth: kernel-enforced FS/network/syscall isolation, programmable Starlark rules with inline `match`/`not_match` tests, and optional LLM risk triage (`GuardianSubagent`) with sandbox-denial escalation retry. | High platform-specific maintenance surface (two-phase `bwrap` → `--apply-seccomp-then-exec`, managed proxy, Windows elevation); Guardian adds latency and its own token budget. | [`06 · Control`](../docs/guides/control.md), [`06 · Recovery`](../docs/guides/recovery.md) |
| **Speculative background remote compaction (`async_compaction`) + local summarization fallback** (`async_compaction.rs:1-3,42-84`, `compact.rs:67-70`, `compact_remote_v2.rs:98-101`) | Hides `/responses/compact` v2 latency by running compaction speculatively once context crosses `async_compaction_threshold_percent`; falls back to local summarization (20k user-msg budget) when remote compaction is unavailable. | Discarded speculative requests still bill completed tokens (`async_compaction.rs:2`); pre-turn compaction runs *before* new context diffs/user input are accounted for (`turn.rs:270-273`). | [`05 · Long sessions`](../docs/guides/long-sessions.md), [`05 · Caching`](../docs/guides/caching.md) |
| **Two-phase background memory pipeline (DB-leased rollout extraction → git-baselined consolidation subagent)** (`codex-rs/memories/README.md:29-120`) | Cross-session learning without blocking interactive turns; secret redaction, usage-weighted retention, and git-diff-scoped consolidation prevent unbounded memory drift. | Requires SQLite state DB + `~/.codex/memories/.git` baseline + extra background model calls; disabled for ephemeral or sub-agent sessions. | [`05 · Memory`](../docs/guides/memory.md), [`05 · Long sessions`](../docs/guides/long-sessions.md) |
| **Local `wiremock` + `StreamingSseServer` + `WebSocketTestServer` + deterministic PTY IDs** (`tests/common/test_codex.rs:86-99`, `responses.rs:41-108`) | 303 integration test suites exercise the real Rust loop, compaction, approvals, hooks, and WebSocket transport deterministically with zero live API calls. | Significant test-harness maintenance (`responses.rs` 1,786 LOC, `test_codex.rs` 1,700 LOC) to keep mock wire events aligned with backend protocol changes. | [`03 · Fake model`](../lessons/03-fake-model/README.md), [`07 · Evals`](../docs/guides/evals.md) |

---

## Architecture & Concrete Mechanisms

### 1. SQ/EQ Session Protocol, Turn Loop & WebSocket Transport
- **SQ/EQ async boundary:** `codex-rs/protocol/src/protocol.rs:1-4` models client–agent communication as an asynchronous Submission Queue / Event Queue:
  > `"Uses a SQ (Submission Queue) / EQ (Event Queue) pattern to asynchronously communicate between user and agent."`
  `codex-rs/app-server/src/transport.rs:33-36` exposes the Rust core over stdio, WebSocket, Unix domain control sockets, and remote control. The TypeScript SDK (`sdk/typescript/src/exec.ts:68-100`) spawns the native Rust binary (`codex exec --experimental-json`).
- **Turn loop & mid-turn steering:** `RegularTask::run_turns` (`codex-rs/core/src/tasks/regular.rs:140-160`) calls `run_turn` (`codex-rs/core/src/session/turn.rs:228`), which drains async hook results from the prior turn (`:265`), runs pre-sampling compaction if enabled (`:274-287`), captures an immutable `StepContext` (`:597`), optionally starts speculative `async_compaction` (`:510-526`), and loops over `run_sampling_request` (`:2123`). User input submitted mid-turn queues in `sess.input_queue` and drains between sampling steps (`:558-572`).
- **Turn-scoped `ModelClientSession`:** `codex-rs/core/src/client.rs:381-410` caches a lazy Responses WebSocket (`responses_websockets=2026-02-06`, `:186`) and `x-codex-turn-state` sticky-routing token (`:175, 400-409`) per turn:
  > `"Create a fresh ModelClientSession for each Codex turn. Reusing it across turns would replay the previous turn's sticky-routing token into the next turn, which violates the client/server contract and can cause routing bugs."`

### 2. Tool Surface, Freeform `apply_patch` & `RwLock` Scheduling
- **Freeform Lark-grammar `apply_patch`:** `create_apply_patch_freeform_tool` (`codex-rs/core/src/tools/handlers/apply_patch_spec.rs:9-28`) registers a non-JSON Responses API grammar tool (`syntax: "lark"`, backed by `assets/tools/apply_patch.lark`):
  > `"The apply_patch tool can be used to edit files. This is a FREEFORM tool, so do not wrap the patch in JSON."`
  `codex-rs/apply-patch/src/seek_sequence.rs:12-111` matches hunk context in 4 passes: exact equality (`:36-40`), `trim_end()` (`:42-53`), `trim()` (`:55-66`), and Unicode punctuation normalization (`:77-108`).
- **Unified Exec:** `codex-rs/core/src/unified_exec/mod.rs:1-25, 69-78` runs interactive PTYs (`exec_command` + `write_stdin`) bounded by `MAX_UNIFIED_EXEC_PROCESSES = 64`, `DEFAULT_MAX_OUTPUT_TOKENS = 10_000`, `UNIFIED_EXEC_OUTPUT_MAX_BYTES = 1 MiB`, and `DEFAULT_MAX_BACKGROUND_TERMINAL_TIMEOUT_MS = 300_000`.
- **Deferred tools & `code_mode`:** `ToolSearchHandler` (`tool_search.rs:14-17, 44-54`) indexes deferred tools with an in-process BM25 index behind a `tokio::sync::watch` channel. `code_mode` (`codex-rs/code-mode/src/lib.rs:1-9`) runs a per-turn JS/TS worker over gRPC for programmatic tool composition.
- **`RwLock` scheduling:** `ToolCallRuntime` (`codex-rs/core/src/tools/parallel.rs:55-62, 344-356`) acquires `parallel_execution.read().await` for parallel-safe tools and `parallel_execution.write().await` as an exclusive barrier for mutating/interactive tools.

### 3. OS Sandboxing, Starlark `execpolicy` & Guardian Reviewer
- **Platform sandboxes (`codex-rs/sandboxing/src/manager.rs:47-61`):** macOS Seatbelt (`.sbpl`), Windows `RestrictedToken`, and Linux **Bubblewrap (`bwrap`)** as the default (`codex-rs/linux-sandbox/src/linux_run_main.rs:62, 90-92`: `"Request legacy Landlock mode. Bubblewrap is the default."`) with two-phase `--apply-seccomp-then-exec` (`:94-100`). Network defaults to `Restricted` (`protocol.rs:1252-1256`) with optional `codex-network-proxy` routing (`linux_run_main.rs:108-120`).
- **Starlark `execpolicy`:** `codex-rs/execpolicy/src/parser.rs:55-86` evaluates extended Starlark (`starlark-rust`) defining `PrefixRule`s and `NetworkRule`s, validating inline `match`/`not_match` test cases at parse time (`:77-79`).
- **Orchestrator & Guardian:** `ToolOrchestrator::run` (`orchestrator.rs:114-420`) runs approval check → sandboxed execution → optional escalation retry on `SandboxErr::Denied`. `ApprovalsReviewer::GuardianSubagent` (`guardian/mod.rs:1-3`, `review_session.rs:1-4`) runs an isolated synchronous LLM risk reviewer with its own budget, deadline, and prompt cache key override (`:77`).

### 4. Compaction, `AGENTS.md`, Memory Pipeline, Multi-Agent & Hooks
- **Three-tier compaction:** Local summarization (`compact.rs:67-70`, `COMPACT_USER_MESSAGE_MAX_TOKENS = 20_000`), Remote Compaction V2 (`compact_remote_v2.rs:98-101`, `RETAINED_MESSAGE_TOKEN_BUDGET = 64_000`), and feature-gated speculative `async_compaction` (`async_compaction.rs:1-3, 42-84`).
- **`AGENTS.md` hierarchy (`agents_md.rs:1-19, 44-80`):** Walks up to `.git`, concatenates `AGENTS.md` / `AGENTS.override.md` root-down joined by `"\n\n--- project-doc ---\n\n"`, skips completely when `active_project.is_untrusted()` (`:67`), and bounds by `project_doc_max_bytes`.
- **Two-phase background memory (`codex-rs/memories/README.md:29-120`):** Phase 1 claims idle rollouts from SQLite with leases, extracts `raw_memory` + `rollout_summary` in parallel, and redacts secrets. Phase 2 computes `phase2_workspace_diff.md` against `~/.codex/memories/.git` (`gix` baseline capped at `10 MiB`, `baseline.rs:21-22`) and spawns an isolated consolidation subagent (no approvals, no network, collab disabled).
- **Multi-Agent V2 & 14-event hooks:** `LocalAgentControl` (`agent/control.rs:98-100`, `multi_agents_v2.rs:28-33`) manages a tree of agents (`spawn_agent`, `wait_agent`, `send_message`, `followup_task`, `interrupt_agent`, `list_agents`) capped by `max_threads` with mailbox delivery and shared rollout budgets. `codex-rs/hooks/src/lib.rs:29-61` exposes 14 sync/async lifecycle events with output spillover.

---

## Test Coverage & Verified Sharp Corners

- **Test harness:** 303 integration suites in `codex-rs/core/tests/suite/` running against local `wiremock::MockServer`, `StreamingSseServer`, and `WebSocketTestServer` (`tests/common/test_codex.rs:86-99`, `responses.rs:41-108`) with deterministic PTY IDs (`unified_exec/mod.rs:59-61`) and `insta` snapshots.
- **Verified sharp corners:**
  1. **Pre-turn compaction under-estimates incoming payload (`turn.rs:270-273`):** Explicit `TODO` noting pre-turn compaction runs *before* context diffs and new user input are recorded, so a large prompt can still overflow on the first call.
  2. **Discarded speculative compaction still bills (`async_compaction.rs:2`):** `"Discarded requests still charge completed usage; session shutdown cancels remaining network work."`
  3. **MultiAgent V2 ignores `agent_max_depth` (`multi_agents_tests.rs:2497`):** Unlike V1, V2 ignores `config.agent_max_depth` and relies solely on `agent_max_threads` and rollout budgets.
  4. **Critical-path timing blind spots (`parallel.rs:88-103`):** `code_mode` and follow-up agent operations invalidate critical-path timing metrics.
  5. **Untrusted repo `AGENTS.md` silent skip (`agents_md.rs:67-69`):** Returns empty without warning when `is_untrusted()`.

---

## How It Expands the Tradeoff Map

- **Freeform grammar tools vs. JSON schemas:** Lark-grammar `apply_patch` trades cross-provider portability for zero JSON-escaping overhead on multi-hunk patches.
- **OS sandbox + escalation retry vs. pre-execution prompting:** Running inside `bwrap`+`seccomp` / Seatbelt first and escalating on `SandboxErr::Denied` cuts approval fatigue at the cost of platform-specific sandbox maintenance and potential partial writes inside writable roots.
- **Speculative remote compaction vs. synchronous local summarization:** Hides foreground tail latency at the cost of paying for discarded background compaction calls.
- **Wire-level local mock servers vs. in-process SDK fakes:** Catches header (`x-codex-turn-state`), WebSocket framing, and retry bugs that in-process mocks miss, at higher test-harness maintenance cost.
