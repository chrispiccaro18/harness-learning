# `cline/cline`: First-Hand Harness Analysis

- **Repository:** [`cline/cline`](https://github.com/cline/cline) (Apache-2.0, TypeScript Bun monorepo: `@cline/shared`, `@cline/llms`, `@cline/agents`, `@cline/core`)
- **Pinned commit:** `d92f9393acec3f7f6d8b2bdf59f2c7e1d23ccb87` (`d92f939`, committed `2026-11-28`)
- **Read first-hand:** `2026-11-30` (`AgentRuntime` loop, native tool streaming, dual Zod schemas, model-routed editing, Plan/Act/Yolo presets, command guard, hooks, two-tier compaction, in-repo git ref checkpoints, `spawn_agent` / `AgentTeamsRuntime`, Vercel AI SDK provider routing, VCR cassettes, and eval pyramid)
- **Evidence kind:** *described* (outside, Cline; primary-source TypeScript code, tests, VCR fixtures, and eval architecture read directly; no live API runs executed)

## Tradeoffs Summary (Through the Lens of Harness Lab)

| Design Choice | What It Buys | What It Costs / Open Tension | Related Lesson |
|---|---|---|---|
| **Native JSON tool calling only (XML parser removed)** (`sdk/packages/agents/src/agent-runtime.ts:1824-1960`) | Eliminates custom XML streaming parsers (`parseAssistantMessage` is gone) and aligns with provider-native tool IDs, parallel batches, and reasoning blocks. | Requires defensive JSON-stream reassembly (`mergeToolInputText`) and wide lenient Zod unions at runtime to absorb cross-provider schema drift. | [`04 · Schemas`](../docs/guides/schemas.md), [`04 · Tool design`](../docs/guides/tool-design.md) |
| **Clean advertised JSON Schema vs. lenient runtime parse union** (`sdk/packages/core/src/extensions/tools/schemas.ts:21-106,204-215`) | Keeps the schema sent to the model small and clear while silently coercing common mistakes (`file_path`/`filePath` aliases, stringified line numbers, `null` → `undefined`) without burning a retry turn. | Broadens accepted input surface and hides schema-compliance regressions unless logged; doubles schema maintenance per tool. | [`04 · Schemas`](../docs/guides/schemas.md) |
| **Model-routed edit tool (`editor` vs. `apply_patch`)** (`model-tool-routing.ts:60-75`, `editor.ts:162-267`, `apply-patch-parser.ts:7-83`) | Matches edit grammar to model training distribution: unified `editor` (`create`/`str_replace`/`insert_line`) for Claude/default vs. `apply_patch` for `openai-native`/`codex`/`gpt` in Act mode. | Doubles edit-executor and parser maintenance; substring routing (`["codex", "gpt"]`) can misroute newly named models or proxies. | [`04 · Tool design`](../docs/guides/tool-design.md), [`08 · Providers`](../docs/guides/providers.md) |
| **Adjacent parallel / sequential tool batching** (`agent-runtime.ts:2370-2408`) | Runs contiguous `"parallel"` tools via `Promise.all` while keeping strict ordering barriers around `"sequential"` mutating tools. | Every tool must declare `executionMode` accurately; misclassified tools either serialize reads unnecessarily or race on shared state. | [`06 · Control`](../docs/guides/control.md), [`04 · Tool design`](../docs/guides/tool-design.md) |
| **Plan mode via tool preset + shell blacklist hook** (`presets.ts:20-128`, `command-guard.ts:1-180`) | Keeps `run_commands` available for read-only investigation in Plan mode without an OS sandbox while disabling `editor`/`apply_patch`. | Explicitly non-airtight (`command-guard.ts:14-17`): cannot catch `python -c "open(..., 'w')"` or quoted `bash -c` mutations. | [`06 · Control`](../docs/guides/control.md) |
| **Demoting `.clineignore` to an opt-in `PreToolUse` shell hook** (`sdk/examples/hooks/README.md:75`) | Keeps `@cline/core` small and unifies policy enforcement through hooks. | No longer enforced by default out of the box; migrating users must manually install `PreToolUse_ClineignoreGuard.sh`. | [`06 · Control`](../docs/guides/control.md) |
| **Two-tier compaction (`agentic` LLM summary → deterministic `basic` fallback)** (`compaction.ts:500-563`, `agentic-compaction.ts:52-140`, `basic-compaction.ts:59-140`) | Preserves semantic continuity proactively (`agentic`) while guaranteeing overflow recovery never depends on another LLM call (`basic`). | Two compaction code paths to maintain; char-based token estimates need `previousRequestInputTokens` flooring (capped at 4×). | [`05 · Long sessions`](../docs/guides/long-sessions.md), [`05 · Memory`](../docs/guides/memory.md) |
| **Two-stage `max-tokens` recovery (1× compaction retry + up to 3× conciseness nudges)** (`agent-runtime.ts:72-75,938-959,1442-1610`) | Rescues both context-squeezed local servers (`llama.cpp`/`ollama`/`LM Studio` capping generation at remaining context) and verbose responses without aborting. | Adds latency and extra turns on genuinely stuck outputs; requires careful transcript preservation if compaction fails. | [`06 · Recovery`](../docs/guides/recovery.md), [`05 · Long sessions`](../docs/guides/long-sessions.md) |
| **In-repo private git refs + persistent `GIT_INDEX_FILE` checkpoints (no shadow git repo)** (`checkpoint-hooks.ts:29-49,249-310`, `checkpoint-restore.ts:42-130`) | Avoids duplicating `.git` object stores; persistent scratch index lets git's stat cache skip re-hashing unchanged untracked files; restore uses transactional `refs/cline/restore-transactions/*`. | Mutates private refs inside the user's actual `.git` directory and requires a git worktree; destructive restore runs `git reset --hard` + `git clean -fd`. | [`06 · Recovery`](../docs/guides/recovery.md) |
| **Vercel AI SDK (`ai`) + provider-specific cache/reasoning routing** (`sdk/packages/llms/src/providers/ai-sdk.ts:1-88`, `anthropic-compatible.ts:60-140`, `bedrock-cache-point.ts:9-80`) | Unifies ~12 vendors behind one `AgentModel` stream and isolates provider quirks (Bedrock `cachePoint`, OpenAI-compatible multipart cache workaround, MiniMax thinking middleware). | Leaks wire-format hacks into routing tables (e.g., appending `" "` text block for OpenAI-compatible proxies) and couples upgrades to `@ai-sdk/*` internals. | [`08 · Providers`](../docs/guides/providers.md), [`05 · Caching`](../docs/guides/caching.md) |
| **Dual multi-agent primitives: `spawn_agent` + `AgentTeamsRuntime`** (`spawn-agent-tool.ts:117-140`, `multi-agent.ts:41-140`) | Offers both lightweight parallel subagents and full stateful teams (mailbox, mission log, tasks, outcomes, dirty-set delta persistence). | High orchestration complexity (`multi-agent.ts` is 2,156 lines) and stateful lifecycle management. | [`09 · Composition`](../docs/guides/composition.md) |
| **Scripted `AgentModel` + Provider VCR cassettes + 3-layer eval pyramid** (`agent-runtime.test.ts:30-59`, `provider-vcr/README.md:1-31`, `evals/ARCHITECTURE.md`) | Fast deterministic unit tests (5,134-line loop suite), real wire-format regression tests offline, and `pass@k`/`pass^k` evals. | Layer 2 smoke tests are currently partially disabled mid-migration to the new SDK CLI (`evals/ARCHITECTURE.md:3`). | [`03 · Fake model`](../lessons/03-fake-model/README.md), [`07 · Evals`](../docs/guides/evals.md) |

---

## Architecture & Concrete Mechanisms

### 1. Monorepo SDK Rewrite & Core `AgentRuntime` Loop
- **Architectural rewrite:** At `d92f939`, the classic VS Code `src/core/task/` monolith is gone. All hosts (`apps/cli`, `apps/cline-hub`, `apps/vscode`, `apps/examples/desktop-app`) share `@cline/shared`, `@cline/llms`, `@cline/agents`, and `@cline/core` (`sdk/packages/README.md:10-16`). Legacy `task_progress` / focus-chain say-types are explicitly retired (`apps/vscode/src/sdk/legacy-state-reader.ts:196`).
- **Stateless loop (`sdk/packages/agents/src/agent-runtime.ts:543-1106`):** Bounded by `maxIterations`, wraps calls in exponential-backoff provider retries (`PROVIDER_ERROR_MAX_RETRIES = 3`, `1s..15s`, `:87-91`) and overflow recovery (`:1378-1423`). Mid-stream user steering cancels only provider generation via `AbortSignal.any([runSignal, steerController.signal])` (`:1798-1804`):
  > `"Steering cancels provider generation, while request preparation keeps the run-level signal so compaction and hooks can finish consistently."`
- **Two-stage `max-tokens` recovery:** When `finishReason === "max-tokens"` with zero tool calls, `retryTruncatedTurnWithCompaction()` forces one compaction + retry (`:1442-1610`), explicitly citing local servers (`:1471-1474`):
  > `"local OpenAI-compatible servers (llama.cpp, ollama, LM Studio) cap generation at whatever context remains, regardless of the requested output budget."`
  If still truncated, `recoverFromIncompleteMaxTokensTurn()` injects up to `MAX_TOKENS_RECOVERY_LIMIT = 3` conciseness nudges (`:72-75, 938-959`).
- **Adjacent parallel/sequential batching (`agent-runtime.ts:2370-2408`):**
  > `"Only adjacent parallel calls overlap. An ordinary sequential tool must wait for the group before it, and finish before the next group."`
  Provider-executed tool activities are stored in `message.metadata.modelToolActivities` rather than `content` so replay never creates dangling `tool_use` blocks (`:890-896, 1894-1916`).

### 2. Batched Tools, Dual Schemas & Model-Routed Editing
- **Batched core tools & output caps (`output-limits.ts:20-52`):** `read_files`, `search_codebase`, `run_commands`, and `fetch_web_content` accept arrays of operations, capped at `48_000` chars (`2_000` lines / `2_000` chars per line for reads).
- **Clean advertised vs. lenient parse union (`schemas.ts:21-106, 204-215`):** Advertises minimal schemas while parsing with `LooseReadFileRequestSchema` (`file_path`/`filePath` → `path`), `z.coerce.number()` for stringified line numbers, and `null` → `undefined` preprocessing for `old_text`.
- **Model-routed editing (`model-tool-routing.ts:60-75`):** Routes `openai-native` / `codex` / `gpt` models to `apply_patch` (`*** Begin Patch` grammar with Unicode punctuation normalization, `apply-patch-parser.ts:7-83`) and Claude/default models to `editor` (`create`/`str_replace`/`insert_line`, EOL-preserving replacer, 200-line capped diff, `editor.ts:77-267`).

### 3. Plan Mode, Approvals, Safety & Hooks
- **Plan vs. Act vs. Yolo (`presets.ts:20-160`, `command-guard.ts:1-180`):** Plan mode removes `editor`/`apply_patch`, keeps `run_commands`, and attaches `planModeCommandGuard` (masking quotes/heredocs/comments and blocking mutating commands/subcommands/redirections).
- **Loop & mistake guards:** `LoopDetectionTracker` (`loop-detection.ts:50-116`) fires soft warning at `3` identical consecutive canonicalized tool calls and hard escalation at `5`; `MistakeTracker` (`mistake-tracker.ts:39-120`) tracks consecutive API/tool failures.
- **Hooks & `.clineignore`:** Subprocess hooks (`hook-file-hooks.ts:87-116`) support `appendContext`, policy overrides, `skip`, or run abort. `.clineignore` is no longer built into `@cline/core`, replaced by an opt-in `PreToolUse_ClineignoreGuard.sh` hook (`sdk/examples/hooks/README.md:75`).

### 4. Compaction, Checkpoints, Prompt Caching & Multi-Agent
- **Two-tier compaction (`compaction-shared.ts:15-37`, `compaction.ts:500-563`):** Triggers at `0.9` of `128_000` default input budget (calibrated with `previousRequestInputTokens` floored at 4× cap), preserving `20_000` recent tokens and giving summarizers `8_192` max output tokens so reasoning models don't starve summary text. On `overflowRecovery: true`, bypasses LLM `agentic` compaction and runs deterministic structural `basic` compaction (`basic-compaction.ts:59-140`).
- **In-repo git checkpoints (`checkpoint-hooks.ts:29-49, 249-310`, `checkpoint-restore.ts:42-130`):** Writes private refs `refs/cline/checkpoints/{sessionId}/{runCount}` using a per-session persistent `GIT_INDEX_FILE` (`0700`, 14-day idle reaper) for untracked-file stat caching. Restores wrap `git reset --hard` + `git clean -fd` inside a `refs/cline/restore-transactions/{uuid}` stash transaction.
- **Prompt caching across providers (`anthropic-compatible.ts:60-140`, `bedrock-cache-point.ts:9-80`):** Appends `{ type: "text", text: " " }` on non-Anthropic OpenAI-compatible proxies so multipart `cache_control` isn't collapsed, while Bedrock uses `providerOptions.bedrock.cachePoint = { type: "default" }`.
- **Multi-agent (`spawn-agent-tool.ts:117-140`, `multi-agent.ts:41-140`):** `spawn_agent` runs parallel child `AgentRuntime`s; `AgentTeamsRuntime` adds stateful members, mailbox, mission log, tasks, outcomes, and `TeamDirtySet` delta persistence.

---

## Test Coverage & Verified Sharp Corners

- **Test & eval pyramid:** 5,134-line `agent-runtime.test.ts` with `ScriptedModel`, offline `provider-vcr/` HTTP/stream cassettes (normalizing dynamic IDs/encrypted reasoning), and 3-layer `evals/` (`pass@k`/`pass^k` + Harbor `cline-bench`).
- **Verified sharp corners:**
  1. **Streaming JSON delta overwrite hazard (`agent-runtime.ts:2949-2958`):** `mergeToolInputText` returns `incoming` whenever `trimmed.startsWith("{") || trimmed.startsWith("[")`—intended for cumulative-snapshot providers, it silently overwrites accumulated tool args if an incremental delta chunk inside a JSON string starts with `{` or `[`.
  2. **`restrictToCwd: true` bypasses absolute paths (`editor.ts:28-65`):** `resolveFilePath()` returns early on `isAbsoluteInput` even though `EditFileInputSchema` instructs the model to pass `"The absolute path"` (`schemas.ts:203`).
  3. **Bypassable Plan-mode shell guard (`command-guard.ts:14-17`):** Explicitly documented as best-effort (misses `python -c "open(..., 'w')"` and quoted `bash -c`).
  4. **Full-history snapshot cloning (`agent-runtime.ts:1952-1960`):** `snapshot()` copies the whole conversation on every event, forcing `tool-call-delta` to throttle to `1_000` ms.
  5. **Stale migration artifacts:** `apps/vscode/src/core/README.md:9` still references the deleted `task/` directory, and Layer 2 smoke tests are partially disabled mid-migration (`evals/ARCHITECTURE.md:3`).

---

## How It Expands the Tradeoff Map

- **Model-routed edit grammar vs. single edit tool:** Aligns edit syntax to model pretraining (`editor` vs. `apply_patch`) at the cost of dual executors and heuristic model-ID routing.
- **Strict advertised schema + lenient parse union vs. strict-only validation:** Avoids wasted retry turns on minor schema drift while hiding compliance regressions unless instrumented.
- **In-repo private git refs + persistent `GIT_INDEX_FILE` vs. shadow git repos:** Cuts disk duplication and untracked-file re-hashing while touching the user's `.git/refs/cline/*`.
- **Compaction-first `max-tokens` recovery + deterministic overflow fallback:** Decouples proactive LLM summarization from guaranteed-progress overflow recovery and directly addresses context-capped local servers.

## Moved from docs/sources.md (walls step 5)

- **Two-stage `max-tokens` recovery & deterministic overflow fallback:** Forces 1× compaction retry on zero-tool-call `max-tokens` (explicitly targeting context-capped `llama.cpp`/`ollama`/`LM Studio` servers, `agent-runtime.ts:1471-1474`) before up to 3 conciseness nudges; `overflowRecovery: true` bypasses LLM `agentic` compaction for deterministic structural `basic` compaction (`compaction.ts:500-563`).
