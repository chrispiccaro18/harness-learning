# Inside `earendil-works/pi` and the Earendil Harness Ecosystem

*Read first-hand on 2026-11-30 from [`earendil-works/pi`](https://github.com/earendil-works/pi) at commit `b64d80094` (2026-11-30, 124.9k stars, MIT) and the [`earendil-works`](https://github.com/orgs/earendil-works/repositories) organization.*

---

## Tradeoffs Summary (Through the Lens of Harness Lab)

| Design Choice in `pi` | What It Buys | What It Costs / Open Tension | Related Lesson |
|---|---|---|---|
| **4-tool default (`read`, `bash`, `edit`, `write`) + minimal prompt; everything else in extensions/packages** | Tiny baseline prefix (~20-line core prompt + snippets), fast onboarding, no opinionated bloat you have to fight. | Users/teams must install or build extensions for plan mode, subagents, gates, or review workflows (`examples/extensions/`). | `04c`, `05`, `07` |
| **Zero built-in permission prompts ("YOLO mode"); delegate isolation to OS/VM boundaries (Gondolin, Docker, OpenShell)** | Eliminates approval fatigue and fragile `bash` string gates (`06a`); keeps the agent loop clean. | Unsafe on a bare host with credentials; tool-only VM delegation (Gondolin) still exposes host env vars unless scrubbed and leaves host-side extension tools un-isolated. | `06a`, `06e`, `06g` |
| **Diff-based `SystemMessage.sections` + `toolsAdded`/`toolsRemoved` deltas** | Mid-session prompt or tool changes append a delta `SystemMessage` instead of rewriting the initial prefix, preserving prompt caches and signed thinking blocks. | Adds replay complexity (`declareToolChanges`, `diffSystemPromptSections`) across `pi-ai` and `pi-agent-core`. | `01d`, `05b` |
| **Unified multi-provider layer (`pi-ai`) with cross-model `transformMessages()`** | One harness works across Anthropic, OpenAI, Google, Bedrock, OpenRouter, Ollama, and local `llama.cpp`, even switching models mid-thread. | Must maintain brittle provider-quirk translation (OpenAI 450-char tool IDs vs. Anthropic 64-char regex, dropping cross-model thinking blocks, splitting images out of Anthropic error results, Claude strict-tool grammar caps). | `08`, [dependency layers](../docs/dependency-layers.md) |
| **MCP via background connect + `codemode` (`deferred` exposure)** | Solves the 2025 MCP token-bloat complaint: connecting MCP servers never mutates or bloats the system prefix; scripts discover tools with BM25 `searchTools()`. | Extra cognitive/runtime indirection (QuickJS / `djs` sandbox); scripts cannot prompt the user or nest other `codemode` calls. | `04c`, `05b`, `07` |
| **Tree-structured append-only JSONL sessions + non-destructive compaction** | Branching (`/tree`), rewinding, and branch summarization live in one append-only file; compaction never destroys raw history. | Context reconstruction must walk the active branch, track `firstKeptEntryId`, handle split user-message spans, and account for `context_edit` omissions. | `01d`, `05d`, `06d` |
| **Virtual models (`route(request, ctx)`) + economic `CacheWarmer`** | Separates user selection from per-request dispatch (e.g. plan on a frontier model, execute on a cheaper one) and keeps hot caches alive with 1-token refreshes only when expected savings beat warm cost. | Switching physical models mid-thread still pays a 100% cache cold-miss; cache warming spends real tokens if the user walks away before the safety window ends. | `05b`, `08` |
| **Separate durable runtime (`@earendil-works/pi-durable` on `@earendil-works/chord`)** | Atomic commits of transcript entries + typed JSON docs + checkpointed tasks (`pi.generation`, `pi.tool`) that survive crashes across SQLite, JSONL, or Cloudflare Durable Objects. | Much heavier architecture than the CLI's JSONL loop; still experimental with changing APIs. | `06d`, `09` |

---

## 1. November 2025 Blog Post vs. Late-2026 Code Reality

The existing entry in [`docs/sources.md`](../docs/sources.md#mario-zechner-pi) summarizes Mario Zechner's November 30, 2025 post (*"What I learned building an opinionated and minimal coding agent"*). Reading the actual repo a year later (`b64d80094`) shows a sharp split between **what stayed minimal in the default CLI** and **what expanded into a full 12-package harness platform**:

- **Still true in the default CLI (`pi-coding-agent`):**
  - Default tool set is still 4 tools (`read`, `bash`, `edit`, `write`), with `grep`, `find`, `ls`, and `powershell` available as optional built-ins (`packages/coding-agent/src/core/tools/index.ts`).
  - Default core system prompt is still compact (~20 lines plus tool snippets and dynamic guidelines in `packages/coding-agent/src/core/system-prompt.ts`).
  - Still **no built-in permission prompt system**, **no built-in plan mode**, **no built-in subagents**, and **no built-in to-dos** — all of those are shipped as reference extensions in `packages/coding-agent/examples/extensions/` (`permission-gate.ts`, `plan-mode/`, `subagent/`, `todo.ts`, `handoff.ts`, `git-checkpoint.ts`).
- **Major additions since the 2025 post:**
  - **MCP is now built-in** (`packages/mcp`, `docs/mcp.md`), supporting stdio, streamable HTTP (rejecting legacy SSE), OAuth, and the stateless `2026-07-28` MCP revision—made cache-safe by exposing MCP tools through **`codemode`** by default instead of dumping 21+ schemas into the prompt.
  - **`codemode` (`packages/codemode`, `docs/codemode.md`)**: Sandboxed JS execution (QuickJS, transitioning to `earendil-works/djs`) that calls tools, searches deferred tools via BM25, persists branch-scoped JSON via `store()`/`load()`, and calls **non-LLM classifier and image models** (`models.classify()`, `models.generateImages()`).
  - **Virtual models (`docs/virtual-models.md`)**: Per-request model routing extensions with branch-scoped state.
  - **Proactive cache warming (`cache-warmer.ts`)**: Economic 1-token keep-alive pings before cache TTL expiry.
  - **Durable execution (`packages/durable`, `packages/chord`, `packages/env`)**: Atomic storage-backed agent runtime for crash recovery and remote SSH environments.
  - **First-party evals (`packages/evals`) & fake model provider (`packages/ai/src/providers/faux.ts`)**.

---

## 2. Monorepo Architecture (12 Packages)

```mermaid
flowchart TD
    AI["@earendil-works/pi-ai (Unified LLM API + 25+ Providers + Faux + Transform)"]
    Schema["@earendil-works/pi-schema (Zero-eval JSON Schema Compiler)"]
    Tel["@earendil-works/pi-telemetry (Vendor-Neutral Spans & Metrics)"]
    MCP["@earendil-works/pi-mcp (Stdio & Streamable HTTP MCP Client)"]
    Code["@earendil-works/pi-codemode (Sandboxed JS Tool & Classifier Runner)"]
    Agent["@earendil-works/pi-agent-core (Agent Loop + Steering/Follow-up Queues)"]
    TUI["@earendil-works/pi-tui (Differential Terminal UI)"]
    CLI["@earendil-works/pi-coding-agent (CLI + Tree Sessions + Compaction + Extensions)"]
    Chord["@earendil-works/chord (Cross-Process Atomic Document/Object Runtime)"]
    Env["@earendil-works/pi-env (SSH ExecutionEnv Daemon)"]
    Durable["@earendil-works/pi-durable (Checkpointed Tasks + Atomic Transcript Runtime)"]
    Evals["@earendil-works/pi-evals (vitest-evals Harness + Isolated Sandboxes)"]

    AI --> Agent
    Schema --> AI
    Tel --> AI
    Tel --> Durable
    Agent --> CLI
    TUI --> CLI
    MCP --> CLI
    Code --> CLI
    AI --> Durable
    Chord --> Durable
    Env --> Durable
    Code --> Durable
    CLI --> Evals
```

---

## 3. Eight Harness Mechanisms Worth Studying in `pi`'s Code

### 1. Cache-Preserving System Prompt Diffs & Tool Loadout Deltas
- **Files:** `packages/coding-agent/src/core/system-prompt.ts`, `packages/agent/src/agent-loop.ts`
- Instead of building one opaque string for the top-level `system` prompt and mutating it when tools or context change, `buildSystemPromptSections()` constructs an ordered keyed map (`preamble`, `tools`, `rules`, `docs`, `project_context`, `skills`, `cwd`).
- When extensions or tool loadouts change mid-session, `diffSystemPromptSections()` and `declareToolChanges()` compute the exact delta (`SystemMessage.sections` patches and `toolsAdded`/`toolsRemoved`) and append a mid-conversation `SystemMessage`. Replaying the transcript always reproduces the exact active prompt and tool set without invalidating earlier cache prefixes.

### 2. Multi-Provider Reality Check (`transform-messages.ts` & `strict-tool-limits.ts`)
Directly relevant to Lesson `08 · Providers` and our repo's decision in [`kit/README.md`](../kit/README.md) not to guess at a provider-agnostic layer early. Reading `packages/ai/src/api/` reveals the exact edge cases a unified provider layer has to absorb:
- **Tool call ID mismatches (`transform-messages.ts:86-95`)**: OpenAI Responses API emits IDs `450+` chars long containing `|`; Anthropic requires `^[a-zA-Z0-9_-]+$` up to 64 chars. `transformMessages()` rewrites IDs consistently across `toolCall` and `toolResult`.
- **Cross-model thinking blocks (`transform-messages.ts:128-138`)**: Thinking blocks from a different `(provider, api, model)` are **dropped** because signatures/encrypted reasoning are model-bound, and converting readable thinking to plain text makes the incoming model treat it as visible assistant prose. On the *same* model, redacted/signed blocks with empty text (OpenAI encrypted reasoning) are preserved for replay.
- **Images in error tool results (`transform-messages.ts:26-40`)**: Anthropic and Claude on Bedrock reject images inside `is_error: true` tool results; Pi splits them out into a text placeholder plus a captioned image block appended after all tool results in the same user message.
- **Claude strict-tool grammar caps (`strict-tool-limits.ts:3-24`)**: Observed limits on Anthropic/Bedrock: **20 strict tools** and **16 optional or union-typed parameters across all strict tools** (`"The compiled grammar is too large"`). Once a session hits this error, Pi remembers `sessionsOverStrictToolLimits` for the rest of the session so later turns send `strict: "prefer"` tools non-strict immediately—avoiding both repeated rejections and cache-busting flips back to strict.

### 3. Virtual Models & Cache-Aware Routing (`docs/virtual-models.md`, `jev-router.ts`)
- Pi cleanly separates **selected model** (what the user picks, e.g. `router/auto:high`, stored in `model_change`) from **dispatched physical model** (recorded per assistant message).
- A virtual model's `route(request, ctx)` runs before every request with `reason: "user" | "continuation" | "retry" | "direct"`, `previous`, `failed`, and branch-scoped `state`.
- Its own docs formalize the exact cache rule we observed in Antigravity: keep `previous` on `continuation` and `failed` on `retry` so prompt caches and thinking signatures survive; switch physical models deliberately (e.g. `examples/extensions/jev-router.ts` uses a classifier model to plan and make the first edit on a strong model, then switches *once* to a cheaper model, accepting one explicit cache miss).

### 4. Economic Prompt-Cache Warming (`cache-warmer.ts`)
- Re-sends the exact last request with a **1-token output cap** before the provider's cache TTL expires.
- Rather than warming blindly, `evaluateCacheWarming()` weighs `warmCost`, `missCost`, and `continuationProbability` against `CACHE_WARMING_MINIMUM_EXPECTED_SAVINGS`, bounded by fixed safety windows (`CACHE_WARMING_MAX_AGE_MS`, `CACHE_WARMING_MAX_IDLE_AGE_MS`) that warm pings never extend, and exposes a `cache_warming_decision` hook so extensions can override it.

### 5. Tree Sessions, Split-Span Compaction & Branch Summarization (`docs/compaction.md`)
- Every JSONL entry carries `id` and `parentId`, forming a tree in one file. Rewinding or `/tree` navigation creates a new branch without losing prior history, and leaving a branch can append a `BranchSummaryEntry` at the target node.
- Compaction appends a `CompactionEntry` (`summary`, `firstKeptEntryId`, `tokensBefore`, `details: { readFiles, modifiedFiles }`) instead of mutating history, disables prompt-cache writes on one-off summary calls, never cuts at a `toolResult`, and handles **split user-message spans** (when a single tool-heavy turn exceeds `keepRecentTokens = 20k`) by generating and merging a history summary + turn-prefix summary.
- When a `stopReason: "length"` cuts off a response containing tool calls (`agent-loop.ts:273-279`), Pi refuses to execute any potentially truncated tool call and emits synthetic failed tool results instead.

### 6. `codemode` + Non-LLM Models (`docs/codemode.md`, `packages/codemode`)
- Instead of exposing 40+ MCP schemas to the LLM (`07` tool-count eval), `codemode` gives the model one raw-JS execution tool (QuickJS now, migrating to `earendil-works/djs` in Rust/Wasm) with `tools.<name>()`, BM25 `searchTools()`, `describeTool()`, and branch-scoped `store()`/`load()` persistence.
- Unique twist: `codemode` also exposes **non-LLM models** (`models.classify()` for typed choice/score/bool classifiers returning probabilities/confidence, and `models.generateImages()`), allowing a single script to fan out `Promise.all()` classification over hundreds of items and return only the filtered result to the chat LLM.

### 7. Practical Tool Engineering (`truncate.ts`, `file-mutation-queue.ts`, `Operations` DI)
- **Dual-limit line-safe truncation (`truncate.ts`)**: `2,000` lines or `50 KB` (whichever hits first), head-truncated for `read` and tail-truncated for `bash` (with full output spilled to a temp path). Inside `codemode`, `bash` gets a much larger `1 MiB` head+tail window so scripts can filter output before the model sees it.
- **Per-file serialization (`file-mutation-queue.ts`)**: Resolves `realpath` and serializes mutations targeting the same file while allowing edits to *different* files to run in parallel (`02c` / `06`).
- **Pluggable `Operations` backends**: Every built-in tool (`read`, `write`, `edit`, `bash`, `grep`, `find`, `ls`) takes an `Operations` adapter (`createLocalBashOperations`, etc.), which is how extensions like `gondolin` or `ssh` redirect built-in tools into a micro-VM or remote host without rewriting the tools.

### 8. Testing, Evals, and Supply-Chain Hardening
- **Built-in `faux` provider (`packages/ai/src/providers/faux.ts`)**: First-class scripted/fake streaming model provider (`fauxAssistantMessage`, `fauxToolCall`, `fauxThinking`) matching Harness Lab's Lesson `03` fake-model pattern.
- **Eval harness (`packages/evals`)**: Built on `vitest-evals` (`0.15.0`) with isolated `HOME`/`PI_CODING_AGENT_DIR` environments, optional UID/GID sandbox isolation, and session-snapshot artifacts.
- **Supply-chain discipline (`README.md`)**: Exact direct dependency pins (`save-exact=true`), `min-release-age=2`, `--ignore-scripts` everywhere, pre-commit lockfile guard (`PI_ALLOW_LOCKFILE_CHANGE=1`), and an allowlist for dependency lifecycle scripts.

---

## 4. Other `earendil-works` Repositories Worth Checking Out

Out of the 25 repos in [`earendil-works`](https://github.com/orgs/earendil-works/repositories?type=all), nine directly intersect Harness Lab's lessons:

| Repo | Lang / Stars | What it is | Harness Lab relevance |
|---|---:|---|---|
| **[`gondolin`](https://github.com/earendil-works/gondolin)** | Rust & TS · 2.5k | Local Linux micro-VM (`libkrun`/QEMU) agent sandbox with programmable JS HTTP/FS hooks and **host-side secret substitution** (guest gets a placeholder token; host proxy injects the real `GITHUB_TOKEN` only for `allowedHosts`). | **`06e · Sandbox` & `06g · Untrusted input`** — directly breaks the credential-exfiltration leg of Willison's lethal trifecta while allowing network access. |
| **[`absurd`](https://github.com/earendil-works/absurd)** | Python / SQL · 2.6k | Minimal Postgres-only durable execution engine (single `absurd.sql` file): step-function replay, scheduling, retries, and [comparison docs](https://earendil-works.github.io/absurd/comparison/) against Temporal, Inngest, DBOS, and PGMQ. | **`06d · Recovery`** — durable execution vs. hand-rolled journals & intent keys. |
| **[`pi-durable-cloudflare`](https://github.com/earendil-works/pi-durable-cloudflare)** | TS · 153 | Reference app running `@earendil-works/pi-durable` on Cloudflare Durable Objects (multi-browser shared chat, forks, reconnect recovery, scheduled follow-ups, search subagent, live task Activity inspector). | **`06d · Recovery` & `09 · Composition`** — concrete durable harness with background tasks & schedules. |
| **[`psh`](https://github.com/earendil-works/psh)** | Rust / Wasm · 25 | Portable GNU bash 5.3-compatible shell built *specifically for coding agents*: 49 utilities in-process, synchronous stepped engine (for `pi-env`), **parser + command classifier (`--classify`: read-only, mutating, network)**, compiles to Wasm (`701/701` on agent-shaped cases). | **`04c · One vs. many`, `06a · Bash gates`, `06e · Sandbox`** — a real AST-based bash classifier + embedded shell instead of regex string gates or fake shells! |
| **[`djs`](https://github.com/earendil-works/djs)** & **[`dquickts`](https://github.com/earendil-works/dquickts)** | `no_std` Rust / C · 376 | Single-arena, deterministic JS/TS VM (419 KB brotli Wasm, 39,325/39,365 test262) that can **suspend between any two instructions, snapshot its entire heap while waiting on async tools, and resume in another process**. Replaces QuickJS in `pi`'s codemode. | **`06d · Recovery` & `07 · Code mode`** — durable crash-safe code-mode execution. |
| **[`pi-review`](https://github.com/earendil-works/pi-review)** | TS · 596 | `/review` and `/end-review` extension supporting uncommitted, branch, commit, PR, and folder reviews with `REVIEW_GUIDELINES.md`, separating agent-fixable findings from human callouts. | **`07 · Who checks the work` & `09 · Composition`** — structured reviewer workflow. |
| **[`pi-review-loop`](https://github.com/earendil-works/pi-review-loop)** | TS · 175 | Persistent native diff-review window with session-backed checkpoints (`Since review` vs `vs HEAD`) that injects inline comments into the editor without auto-sending. | **Human-in-the-loop review UX** — incremental checkpoints instead of re-reviewing the whole PR. |
| **[`pi-claude-code`](https://github.com/earendil-works/pi-claude-code)** | TS · 463 | Provider extension routing `pi` requests through `claude -p` while Pi keeps history, compaction, and tool execution (plus notes on Anthropic's May 2026 subscription/SDK billing policy). | **`08 · Providers`** — wrapping one harness's CLI as a thin transport provider for another harness. |
| **[`pi-chat`](https://github.com/earendil-works/pi-chat)** | TS · 444 | Slack/chat automation and workflow integration built on Pi. | **Phase 3 (`customer-ops`)** — multi-user chat-driven harness. |

*(Other repos in `earendil-works` are primarily UI/tooling rather than core harness mechanics: `elanor` design system, `pi-voice`, `pi-tutorial`, `pi-demo`, `explainer`, `inkling`, `clipboard`, `ray`, `website`.)*

---

## 5. External Repositories & Tools Referenced by `pi` and Its Siblings

Worth adding to our reading queue based on direct references inside `pi`'s README, docs, and `package.json`:

1. **[`OpenClaw/OpenClaw`](https://github.com/OpenClaw/OpenClaw)** — Cited in `pi`'s README as a major production application built on the Pi TypeScript SDK.
2. **[`badlogic/pi-share-hf`](https://github.com/badlogic/pi-share-hf)** & **[`badlogicgames/pi-mono` on Hugging Face](https://huggingface.co/datasets/badlogicgames/pi-mono)** — Mario Zechner's tool and public dataset of real-world OSS coding-agent sessions (directly useful for `07 · Traces & evals` error analysis on real trajectories).
3. **[`vitest-evals`](https://www.npmjs.com/package/vitest-evals)** (`@vitest-evals/core`) — The eval runner powering `packages/evals` in `pi`; worth comparing with our hand-written `node:test` eval setup in `07 · Evals`.
4. **[`docker/sbx-kits-contrib`](https://github.com/docker/sbx-kits-contrib/tree/main/pi) (Docker Sandboxes `sbx`)** & **[NVIDIA OpenShell](https://docs.nvidia.com/openshell/about/overview)** — Cited in `docs/containerization.md` alongside Gondolin as credential-substituting proxy sandboxes where real provider keys stay on the host (`06e`, `06g`).
5. **[`badlogic/pi-skills`](https://github.com/badlogic/pi-skills)** & **[`anthropics/skills`](https://github.com/anthropics/skills)** — Reference `SKILL.md` skill libraries referenced by `pi`'s skills docs.
6. **[Oils (`oils-for-unix/oils`)](https://github.com/oils-for-unix/oils)** & **[Brush (`reubeno/brush`)](https://github.com/reubeno/brush)** — Referenced by `psh` as the bash-compatibility spec and conformance test suites (`L1 Oils spec`, `L2 brush cases`).
