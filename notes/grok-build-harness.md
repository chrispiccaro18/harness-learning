# `xai-org/grok-build`: First-Hand Harness Analysis

- **Repository:** [`xai-org/grok-build`](https://github.com/xai-org/grok-build) (Apache-2.0, Rust edition 2024, 107 workspace crates, 3,612 `.rs` files; synced from SpaceXAI monorepo rev `559751fdcec02d413e4c57c8832ab275e4f44980`)
- **Pinned commit:** `2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8` (`2bdd1d6`, committed `2026-09-29`)
- **Read first-hand:** `2026-11-30` (ACP single-leader daemon, `SessionActor` / `SamplerActor`, `StructuredOutput` fallback, server doom-loop recovery, `LengthSalvage`, `Laziness` stop-detector, 5 tool namespaces incl. `hashline`, BM25 MCP `search_tool`/`use_tool`, `nono` Landlock/Seatbelt + seccomp + hold-and-ask egress proxy, 95%/5% prefire two-pass compaction, Legacy + v2 Dream memory, CoW worktrees, Rhai workflows, 15-event hooks, and zero-API mock/PTY test stack)
- **Evidence kind:** *described* (outside, xAI; primary-source Rust code, benchmarks, and 40k+ test annotations read directly; no live API runs executed)

## Tradeoffs Summary (Through the Lens of Harness Lab)

| Design Choice | What It Buys | What It Costs / Open Tension | Related Lesson |
|---|---|---|---|
| **Single-leader Unix-socket daemon speaking ACP (`agent-client-protocol`)** (`xai-grok-shell/src/leader/mod.rs:1-33`) | One `MvpAgent` process shares sessions/state across TUI (`xai-grok-pager`), IDE extensions, and headless CLI without duplicating session locks or MCP servers. | Extra IPC hop, request-ID namespacing, and leader-lock lifecycle complexity compared to an in-process loop. | [`09 · Composition`](../docs/guides/composition.md) |
| **Multi-backend sampler actor (`responses`, `chat_completions`, `messages`) + `StructuredOutput` synthetic tool fallback** (`xai-grok-sampler/src/actor/mod.rs:1-28`, `turn.rs:14-18`) | Runs against xAI/OpenAI Responses, Chat Completions, and Anthropic Messages APIs; preserves schema-constrained output on backends without native constraints via a 3-retry synthetic tool. | Backend-specific stream transforms, prompt-cache key vs. `x-grok-conv-id` vs. `cache_control` translation, and lossy conversation projections. | [`08 · Providers`](../docs/guides/providers.md), [`04 · Schemas`](../docs/guides/schemas.md) |
| **Five pluggable tool namespaces (`grok_build`, `grok_build_concise`, `grok_build_hashline`, `codex`, `opencode`) + BM25 MCP `search_tool`/`use_tool`** (`implementations/mod.rs:1-35`, `grok_build_hashline/scheme.rs:1-56`, `search_tool/mod.rs:1-120`) | Empirical A/B testing of edit/read formats (exact string vs. 3 hashline anchor schemes vs. `apply_patch`); keeps top-level tool schema list small and cache-stable as MCP servers change via FNV-1a delta reminders. | Large maintenance surface across 5 toolsets; `use_tool` indirection adds a model turn and requires special-case UI streaming & native-tool corrective errors. | [`04 · Tool design`](../docs/guides/tool-design.md), [`05 · Caching`](../docs/guides/caching.md) |
| **Defense-in-depth confinement: process-level `nono` (Landlock/Seatbelt) + per-spawn seccomp + hold-and-ask egress proxy** (`xai-grok-sandbox/src/lib.rs:8-139`, `xai-grok-egress-proxy/src/lib.rs:1-140`) | Kernel-enforced FS/hook-write denial and SSRF-safe egress proxy that *parks* (`Decision::Ask`) live HTTP/CONNECT requests for interactive user approval instead of failing commands. | OS-specific degraded paths, startup-only process confinement, and hold-budget / timeout tuning (`max_held`, `hold_timeout`). | [`06 · Control`](../docs/guides/control.md) |
| **Whole-session full-replace compaction + 95%/5% prefire two-pass compaction** (`xai-grok-compaction/src/code_compaction/compact.rs:1-98`, `session/two_pass.rs:1-100`) | Avoids blocking on full-history prefill at compaction time by summarizing ~95% in background (`NOTE₁`) and only blocking on the ~5% tail (`NOTE₂`), while snapping splits to tool-call/result boundaries. | Full-replace drops raw middle turns and invalidates the KV cache prefix; relies on an input-shrinking ladder (`verbatim → fitted → lossy`) if the compaction call itself overflows. | [`05 · Long sessions`](../docs/guides/long-sessions.md), [`05 · Caching`](../docs/guides/caching.md) |
| **Dual cross-session memory: Legacy hybrid search (FTS5 + `sqlite-vec` + decay + MMR) vs. isolated v2 (topics + observation inbox + Dream consolidation + 16 KiB manifest)** (`xai-grok-memory/src/search.rs:1-15`, `v2.rs:1-100`) | Separates deterministic lexical/vector retrieval from background LLM consolidation ("Dream") and bounded `MEMORY.md` manifests with two-tier titled + slug-tail rendering. | Two completely isolated pipelines on disk; v2 refuses network filesystems (`UnsupportedNetworkFilesystem`) and ephemeral temp-dir workspaces. | [`05 · Memory`](../docs/guides/memory.md) |
| **Server-reported doom-loop abort/replay + bounded `LengthSalvage` + LLM `Laziness` stop-detector** (`doom_loop.rs:15-16,64-83`, `doom_loop_recovery.rs:1-32`, `length_salvage.rs:6-34`, `laziness.rs:125-152`) | Automatically recovers from repetition loops (mid-stream abort + capped failed-turn replay), `max_tokens` cutoffs (2–5 auto-continues), and premature stops in Goal mode. | Replay must veto any turn with tool calls to avoid orphaned reasoning items; laziness classifier adds an extra LLM call and latency when stopping. | [`06 · Recovery`](../docs/guides/recovery.md), [`06 · Control`](../docs/guides/control.md) |
| **Embedded Rhai workflow engine (`xai-workflow`) + Goal mode multi-role orchestration** (`xai-workflow/src/lib.rs:10-47`, `goal_orchestrator.rs`) | Deterministic, statically validated, journaled multi-agent workflows (`deep_research.rhai`) with hard agent/parallelism budgets (`MAX_AGENT_BUDGET = 1024`, `MAX_HOST_CALLS = 10_000`). | Authors must learn Rhai's quirks (reserved keywords, expression depth limits); adds a second orchestration layer alongside ad-hoc subagent spawning. | [`09 · Composition`](../docs/guides/composition.md) |
| **Zero-API mock stack (`MockInferenceServer` + `GrokStdioClient` + `PtyHarness` with `alacritty_terminal`)** (`xai-grok-test-support/src/lib.rs:8-29`, `xai-grok-pager-pty-harness/src/lib.rs:1-63`) | End-to-end deterministic testing of all 3 wire protocols, leader IPC, OTLP telemetry, managed policy, and actual TUI screen frames without live API calls (40,120 `#[...test]` annotations). | High harness engineering investment (PTY frame-timing parser, mock OTLP/managed-config servers) to keep CI hermetic. | [`03 · Fake model`](../lessons/03-fake-model/README.md), [`07 · Evals`](../docs/guides/evals.md) |

---

## Architecture & Concrete Mechanisms

### 1. Leader-Follower ACP Daemon, Actors & Loop Recovery
- **Single-leader ACP daemon (`xai-grok-shell/src/leader/mod.rs:1-33`):**
  > `"single-leader-per-machine architecture where one leader process manages the agent state while multiple clients (TUI, IDE extensions, headless) communicate via Unix domain sockets"`
  Speaks JSON-RPC Agent Client Protocol (`agent-client-protocol = "0.10.4"`, `Cargo.toml:123`) over `~/.grok/leader.sock`. Each session runs as a `SessionActor` (`acp_session.rs:3-8`), backed by a `SamplerActor` (`xai-grok-sampler/src/actor/mod.rs:1-28`) across `responses`, `chat_completions`, and `messages`.
- **Loop recovery planes:**
  - `StructuredOutput` (`turn.rs:14-18`): synthetic tool intercepted in the loop (up to 3 retries) for schema-constrained answers on backends without native output constraints.
  - **Doom-loop recovery (`doom_loop.rs:15-16, 64-83`, `doom_loop_recovery.rs:1-32`):** Intercepts raw `DOOM_LOOP_CHECK_EVENT_TYPE` SSE frames, aborts mid-stream, and replays the failed turn capped at `8 KiB` reasoning + `4 KiB` text with `RECOVERY_REMINDER` — vetoing replay on any turn with tool calls:
    > `"Responses reasoning items are bound to the function calls that follow them. Replaying a turn without its calls would send an orphaned reasoning item the API rejects."`
  - **Length-salvage (`length_salvage.rs:6-34`):** Auto-continues `Length`-truncated outputs (`DEFAULT_LENGTH_CONTINUE_BUDGET = 2`, `CURSOR_LENGTH_CONTINUE_BUDGET = 5`).
  - **Laziness stop-detector (`laziness.rs:125-152`):** Secondary classifier nudging on `stalled_*` (`confidence >= 0.7`), gated to active Goal mode.

### 2. Five Tool Namespaces, Hashline Anchors & Dynamic MCP Discovery
- **Five tool namespaces (`xai-grok-tools/src/implementations/mod.rs:1-35`):** `grok_build` (exact `search_replace`), `grok_build_concise`, `grok_build_hashline` (3 pluggable `AnchorScheme`s in `scheme.rs:1-56`: `ContentOnly`, `ChunkFingerprint`, `CheckpointChain` with bounded shifted-anchor recovery), plus ported `codex` (`apply_patch`) and `opencode` toolsets (`THIRD_PARTY_NOTICES.md:16-43`).
- **Dynamic MCP discovery (`search_tool/mod.rs:1-120`, `use_tool/mod.rs:15-56`):** Indexes MCP tools with BM25, tracks server changes via FNV-1a `ServerFingerprint`s to emit delta `<system-reminder>`s instead of mutating the system prompt, and dispatches via `InnerDispatch` to avoid outer `ToolBridge` deadlocks.
- **Cross-vendor skills & durable scheduler:** Walks `.grok/skills/`, `.claude/skills/`, `.cursor/skills/` (stripping vendor default skills, `skills/discovery.rs:15-120`). `SchedulerActor` (`scheduler/actor.rs:31-35`) runs up to 50 UUIDv7-versioned recurring tasks with an occurrence journal.

### 3. Confinement, Hold-and-Ask Egress Proxy & Secret Sanitizer
- **Permission engine & OS sandbox:** `xai-grok-permission-rules/src/policy.rs:22-96` evaluates pre-compiled globs (`Reject > AskRuleMatch > AskFailClosed`) with bash command splitting and signed enterprise `managed_policy`. `xai-grok-sandbox/src/lib.rs:8-139` applies `nono` (Landlock/Seatbelt) at startup + per-spawn Linux seccomp network filters + direct hook-write denial + violation-to-grant proposals.
- **Hold-and-ask egress proxy (`xai-grok-egress-proxy/src/lib.rs:1-140`):** Local HTTP/CONNECT proxy with per-call URL userinfo credentials, public-IP-only DNS connector (SSRF defense), and a `Semaphore`-bounded hold queue that parks `Decision::Ask` connections live until approved/denied.
- **Secret sanitizer (`xai-grok-secrets/src/sanitizer.rs:5-80`):** Scrubs API keys, PEM blocks, Bearer/JWTs, and sensitive URL query params into `[REDACTED_SECRET]`.

### 4. Prefire Two-Pass Compaction, Caching, Dual Memory & Workflows
- **Prefire two-pass compaction (`session/two_pass.rs:1-100`, `code_compaction/compact.rs:1-98`):** Pass 1 summarizes `95%` of history in the background into `NOTE₁` (`60,000` char cap); Pass 2 blocks only on the `5%` tail + `NOTE₁`, snapping splits so `tool_calls` are never separated from `ToolResult`s (`snap_split_idx_to_tool_boundaries`), with a `verbatim → fitted → lossy` overflow ladder.
- **Prompt caching (`side_call.rs:43-128`, `client.rs:71`):** Auxiliary calls (`btw`, `recap`, `title_refresh`) replay the parent conversation under `prompt_cache_key` (or `x-grok-conv-id`) to preserve prefix hits.
- **Dual memory (`xai-grok-memory`):** Legacy (`search.rs:1-15`) combines FTS5 BM25 + `sqlite-vec` KNN + exponential temporal decay + MMR diversity. v2 (`v2.rs:1-100`) uses an observation inbox + SQLite WAL leases + background Dream consolidation + `16 KiB` / `512`-entry `MEMORY.md` manifest.
- **Worktrees, Rhai workflows, Hooks & Crash-Safe Storage:** `xai-fast-worktree` isolates subagents with CoW/Btrfs/overlayfs worktree pools; `xai-workflow` runs statically validated, journaled Rhai scripts (`MAX_AGENT_BUDGET = 1,024`, `MAX_HOST_CALLS = 10,000`); `xai-grok-hooks` spans 15 lifecycle events (command + HTTP, with Cursor aliases and `MAX_STOP_HOOK_CONTINUATIONS_PER_TURN = 8`); session storage uses atomic temp-file + `fsync` / `F_FULLFSYNC` (`storage/mod.rs:30-118`).

---

## Test Coverage & Verified Sharp Corners

- **Zero-API mock & PTY stack:** 40,120 `#[...test]` annotations, 13 benchmark suites, `MockInferenceServer` (all 3 wire protocols), `GrokStdioClient`, `MockOtelServer`, `PtyHarness` (`portable-pty` + `alacritty_terminal` sync-frame timing), and in-crate `grok_build_hashline/benchmark.rs`.
- **Verified sharp corners:**
  1. **Mid-session policy updates are a no-op (`xai-grok-agent/src/agent.rs:180-183`):** Empty `update_policies_from_definition` with an explicit `TODO`.
  2. **Empty `old_string` overwrites non-empty files by default (`search_replace/mod.rs:103-107`):** `empty_old_string_does_not_override` defaults to `false`.
  3. **Unicode confusable fallback off by default (`search_replace/mod.rs:108-112`):** `unicode_normalized_fallback: false`.
  4. **Memory-v2 hard-disabled on network FS & temp dirs (`v2.rs:64-67`, `spawn.rs:904`):** Returns `UnsupportedNetworkFilesystem` / disables for ephemeral temp-dir workspaces.
  5. **Subagent resume silently ignores model overrides (`xai-grok-subagent-resolution/src/lib.rs:7`).**
  6. **Session-end `Stop` hook blocks silently demoted (`stop_gate.rs:68-92, 118-122`):** Capped at 5s and converted from `Blocked` to `Success`.

---

## How It Expands the Tradeoff Map

- **Prefire 95%/5% two-pass compaction vs. single-pass compaction:** Trades an extra summarization call and split-boundary management for drastically lower blocking tail latency.
- **Hold-and-ask egress proxy vs. all-or-nothing network isolation:** Parks live HTTP/CONNECT calls for interactive approval without killing the in-flight shell command.
- **Multi-scheme hashline anchors (`ContentOnly` / `ChunkFingerprint` / `CheckpointChain`) vs. exact `search_replace`:** Decouples edit-format tradeoffs inside one harness so read amplification and staleness can be benchmarked head-to-head.
- **Embedded Rhai workflows vs. freeform subagent loops:** Offers statically validated, journaled, budget-capped multi-agent scripts between hard-coded pipelines and unconstrained LLM delegation.
