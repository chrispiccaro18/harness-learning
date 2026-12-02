# Inside the Google Antigravity CLI (`agy`) Harness

*Recorded 2026-11-29 from live telemetry in this session's `transcript.jsonl` and `steps/` files (137 steps, 55 LLM calls, 4.06M input tokens), the active system prompt and 15 built-in tool schemas, and Antigravity's bundled reference docs (`agy-customizations`, `run-workflow`, `conversations`, `antigravity-guide`).*

---

## Tradeoffs Summary (Through the Lens of Harness Lab)

| Design Choice in Antigravity | What It Buys | What It Costs / Open Tension | Related Lesson |
|---|---|---|---|
| **Rich built-in prompt + 15 tools (`11.5K` cold tokens)** | Deep out-of-the-box capabilities (sandbox, workflows, artifacts, skills) without user wiring. | ~11× larger baseline prefix than minimal harnesses (`pi` <1K); hurts short single-turn tasks. | `05`, `07` |
| **Read-only `.git/` in default sandbox + `Try Sandboxed First`** | Deterministic kernel boundary on git history/network; zero prompts for reads/tests or pre-whitelisted setups. | Guaranteed **two-turn tax** on un-whitelisted `.git`/network actions (~2.2K uncached tokens + 1–4s per failed attempt). | `04b`, `06a`, `06e` |
| **Mid-transcript model hot-swap + `<USER_SETTINGS_CHANGE>`** | Graceful quota/capacity failover and mid-task model tier switching without losing thread state. | **100% cache cold-miss** (`104K` uncached tokens at Step 119); potential habit/format mismatch across models. | `05b`, `08` |
| **Rules overflow demotion (`20K` token budget -> path pointers)** | Prevents runaway `AGENTS.md` bloat from starving conversation context while keeping rules discoverable. | Demoted rules become soft/opt-in (the model has to decide to `read_file` them). | `05`, `06b`, `06c` |
| **Bilateral `LINT.IfChange`/`ThenChange` in built-in skills** | Catches skill-vs-code drift deterministically in CI for zero tokens. | Requires strict repo-level lint tooling; doesn't cover external/dynamic docs. | `06c`, Phase 3 |
| **Python `run_workflow` for fan-out/fan-in** | Moves deterministic orchestration out of the LLM loop (Thread 2); enforces typed JSON schemas via `finish`. | Requires Python 3.8+ on host; non-interactive (cannot prompt user mid-workflow). | `09`, Thread 2 |
| **User-only slash commands (`/compact`, `/learn`) recommended by agent** | Avoids unprompted context/memory drift (`05e`) while keeping power features discoverable. | Requires human attention; cannot self-compact during unattended runs. | `05d`, `05e`, `06a` |
| **Synchronous shell-command `hooks.json` with `overwrite` notice** | Language-agnostic extensibility; transparent arg rewriting prevents silent failures (`04e`). | Subprocess latency blocks the loop on every matched step; no async or model-judge hook types yet. | `06a`, `06b` |

---

## 1. High-Level Architecture

Antigravity is not a single `while (stop_reason === "tool_use")` loop; it is a **local Language Server control plane** hosting an event-driven agent executor, an OS-level command sandbox, a 6-point synchronous hook pipeline, a customization/budget assembler, and a dual-log persistence layer.

```mermaid
flowchart TD
    UI["UI Surface (CLI / IDE / App)"] <-->|"Connect HTTP+JSON + CSRF"| LS["Local Language Server (ConversationService)"]
    LS --> Inbox["Reactive Event Inbox (User input, Task exits, Timers, Subagent msgs)"]
    Inbox --> Assembler["Context Assembler (Rules <= 20K tok + Skill Index + Append-Only Trajectory)"]
    Assembler --> PreInv["PreInvocation Hooks (injectSteps / terminate)"]
    PreInv --> LLM["Model Backend (Prefix KV Cache + Tool Calling)"]
    LLM --> PostInv["PostInvocation Hooks (injectSteps / force_continue)"]
    LLM -->|"tool_calls"| PreTool["PreToolUse Hooks (allow / deny / ask / force_ask / overwrite)"]
    PreTool --> Router["Tool Router (15 Built-ins + MCP Stdio/HTTP)"]
    Router --> Sandbox["Two-Tier Command Sandbox (Default RO .git / Host Bypass)"]
    Router --> Workflows["Composition Engine (Subagents / Python run_workflow / Swarm)"]
    Sandbox --> PostTool["PostToolUse + Output Shaper (Middle-Truncate + Spill File)"]
    Workflows --> PostTool
    PostTool --> Logs["Dual Persistence (transcript.jsonl + transcript_full.jsonl + steps/)"]
    Logs --> Inbox
    PostInv -->|"No tool calls"| StopHook["Stop Hooks (continuationActive check -> continue or halt)"]
    StopHook -->|"continue"| Inbox
    StopHook -->|"stop"| UI
```

### Separation of Layers
Compared to Harness Lab's [dependency layers](../docs/dependency-layers.md), Antigravity splits the stack across four boundaries:
- **Product Surface (`antigravity-cli/`, `antigravity/`, `antigravity-ide/`)**: Owns rendering, slash commands, approval UI, and where product-specific state directories live.
- **Language Server (`ConversationService`)**: Owns the trajectory store, MCP server processes, hook execution, background task lifecycle, and exposes a local HTTP+JSON API (`ANTIGRAVITY_LS_ADDRESS` + `ANTIGRAVITY_CSRF_TOKEN`) so scripts and plugins can manage conversations programmatically.
- **Executor & Tool Surface**: Owns the 15 built-in tools, the terminal sandbox, step truncation, and reactive wakeup.
- **Model Layer**: Swappable mid-conversation by tier (`flash_lite`, `flash`, `pro`) or exact model ID (`gemini-4-neon-high`, `gemini-4-argon-medium`).

---

## 2. Context Assembly, Budgets, and Progressive Disclosure

Before the first user message is even answered, the harness assembles a structured system prompt plus 15 tool declarations. In this session, **Step 1 started at `11,464` input tokens** (compared to minimal coding harnesses like `pi` at `<1,000` tokens).

### What sits in the always-loaded prefix
1. **System behavioral blocks**: `<identity>`, `<terminal_sandbox>`, `<artifacts>`, `<conversation_transcript>`, `<guidelines>`, `<communication_style>`, `<slash_commands>`, `<messaging>`, `<subagents>`, `<skills>`.
2. **15 built-in tool JSON schemas** (plus any active MCP tools).
3. **Always-on `<user_rules>`**: In this repo, `AGENTS.md` (which includes `@[CLAUDE.md](CLAUDE.md)`) is expanded and inlined verbatim.

### Hierarchical Discovery, Precedence, and Token-Budget Demotion
From `agy-customizations/docs/rules.md` and `SKILL.md`:
- **Discovery walk**: Starting from `cwd`, the harness walks upward to the `.git` root looking for `GEMINI.md`, `AGENTS.md`, and `.agents/` (also accepting `.agent/`, `_agents/`, `_agent/`).
- **Precedence (highest to lowest)**:
  1. Workspace project (hierarchical walk up to repo root)
  2. Workspace declared JSON configs (`skills.json`, `plugins.json`)
  3. Global discovery (`~/.gemini/config/`)
  4. Built-in customizations (mounted explicitly by name, not filesystem-discovered)
  5. Global declared JSON configs
- **Deduplication**: Rules are deduplicated by resolved file path so an inherited rule is never injected twice in one turn.
- **Hard caps + graceful degradation (instead of silent dropping)**:
  - **Per-file cap**: `24,000` bytes (after expanding `@[label](path)` includes), truncated on line boundaries.
  - **Aggregate rules budget**: `20,000` tokens (`defaultRulesBudget`), kept separate from the budget for skills, workflows, subagents, and MCP tools.
  - **Demotion on overflow**: If always-on rules exceed `20,000` tokens, over-budget rules are **demoted from full inline text to file-path pointers** so the model can still `read_file` them on demand. Built-in plugin rules are exempt and always inlined.

### Three-Tier Progressive Disclosure for Skills
Skills never mutate the `tools` list and are never inlined upfront:
1. **Tier 1 (System prompt index, ~400 tokens)**: Name, absolute path to `SKILL.md`, and a 1–2 sentence trigger description.
2. **Tier 2 (`SKILL.md` router)**: Loaded via `read_file` only when triggered; acts as a ~65–110 line map (e.g. `agy-customizations/SKILL.md` links to 5 subdocs in `./docs/`).
3. **Tier 3 (`docs/*.md`, `references/*.md`, or live `.md` URLs)**: Loaded on demand for the exact sub-topic.

This is a live implementation of OpenAI's "~100-line map" claim in [`docs/sources.md`](../docs/sources.md) and Phase 2's tiered memory in [`field/spygame/PLAN.md`](../field/spygame/PLAN.md).

### Append-Only Environment Deltas
To avoid mutating the top-level `system` prompt (which would break prefix caching on every turn, `01d` & `05b`), dynamic state changes are appended inside the newest `USER_INPUT` step as XML tags:
- `<ADDITIONAL_METADATA>`: Wall-clock timestamp on every user message.
- `<USER_SETTINGS_CHANGE>`: Emitted when the user switches models mid-conversation, informing the newly active model without altering earlier history.

---

## 3. Empirical Prompt Caching Analysis (Live Telemetry)

Reading this conversation's own `transcript.jsonl` across **55 `PLANNER_RESPONSE` calls** reveals how the harness and model backend behave on prompt caching:

| Metric | Measured Value (Steps 0–132) |
|---|---|
| Total steps recorded | `133` (`15` `USER_INPUT`, `55` `PLANNER_RESPONSE`, `63` `GENERIC` tool steps) |
| Total input tokens processed | `4,064,489` |
| Cache-read input tokens | `3,628,547` (**89.3% cache hit ratio**) |
| Uncached input tokens | `435,942` (**10.7%**) |
| Total output tokens | `36,345` |
| Uncached tokens from just 5 cold-cache events | `259,281` (**59.5% of all uncached input**) |

### The 5 Cold-Cache Events (`cache_read_tokens = 0`)

| Step | Idle Gap | Model | Total Context | Uncached `in` | Cause |
|---:|---:|---|---:|---:|---|
| 1 | 0s | `gemini-4-neon-high` | 11,464 | 11,464 | Cold session start (system + 15 tools + `CLAUDE.md`) |
| 14 | 144s | `gemini-4-argon-medium` | 34,119 | 34,119 | **Mid-session model switch** (`neon-high` → `argon-medium`) |
| 23 | 1,858s (31m) | `gemini-4-argon-medium` | 48,449 | 48,449 | **Server KV-cache TTL expiration** |
| 51 | 25,619s (7.1h) | `gemini-4-argon-medium` | 61,191 | 61,191 | **Server KV-cache TTL expiration** |
| 119 | 118s (2m) | `gemini-4-neon-high` | 104,058 | 104,058 | **Mid-session model switch** (`argon-medium` → `neon-high`) |

- **Finding 1 — Mid-session model hot-swapping carries a 100% cache cold-miss tax.** Switching models at Step 119 (after only 2 minutes of idle time) immediately re-billed all `104,058` tokens uncached. Switching back and forth frequently in a large context window wipes out cache economics.
- **Finding 2 — The `-2,049` token KV-cache step-back floor.**
  - Whenever a turn grew by **more than `2,048` tokens** (e.g., Step 1→4, 4→9, 9→12, 14→19, 19→21, 23→26, 119→124, 124→129), the backend hit the exact previous prefix (`cache_read_tokens = prev_total + 1`).
  - Whenever a turn grew by **fewer than `2,048` tokens** (e.g., short `git` commands or 2-word replies on Steps 28, 33, 35, 37, 41–49, 53, 57–63, 77–98, 105–117), `cache_read_tokens` consistently stepped back by **`-2,049` tokens** (`2,048 + 1`) from `prev_total`, leaving a floor of `~2,187–2,600` uncached input tokens per turn. Because each small tool turn pays that ~2.2K uncached floor, **batching parallel tool calls in one turn** (like 4 `read_file` calls together) dramatically reduces uncached token overhead compared to 4 sequential turns.

---

## 4. The Execution Loop & 6-Point Lifecycle Hook Engine

Antigravity exposes a full lifecycle hook system via `.agents/hooks.json` (and inside plugins at `<plugin>/hooks.json`). Hooks are **synchronous shell subprocesses** (`sh -c`, 30s default timeout) that receive a `camelCase` protojson payload on `stdin` and return a JSON decision on `stdout`.

```mermaid
sequenceDiagram
    participant U as User / Inbox
    participant E as Executor
    participant H as Lifecycle Hooks
    participant M as Model
    participant T as Tool / Sandbox

    Note over E,H: Once per session
    E->>H: SessionStart (injectSteps)
    U->>E: USER_INPUT (or reactive wakeup)
    loop Agent Turn
        E->>H: PreInvocation (injectSteps / terminate)
        E->>M: Request (Prefix + Trajectory)
        M-->>E: PLANNER_RESPONSE (text + tool_calls)
        opt tool_calls present
            loop Each tool_call
                E->>H: PreToolUse (allow / deny / ask / force_ask / overwrite)
                E->>T: Execute tool (with overwritten args if any)
                T-->>E: Raw output -> Truncate + Spill to steps/<idx>/output.txt
                E->>H: PostToolUse (audit / cleanup)
            end
        end
        E->>H: PostInvocation (injectSteps / force_continue / terminate)
    end
    E->>H: Stop (terminationReason, fullyIdle, continuationActive)
    alt decision == "continue"
        H-->>E: Inject reason as systemMessage & re-enter loop
    else allow stop
        E-->>U: Return final response & sleep on inbox
    end
```

### Notable Hook Design Decisions
1. **Four-level `PreToolUse` decisions**: `"allow"`, `"deny"`, `"ask"` (respects saved "Always Allow" cache), and **`"force_ask"`** (ignores cached approvals and forces a fresh human confirmation—addressing over-broad allow-lists).
2. **Transparent argument rewriting (`PreToolUse.overwrite`)**: A `PreToolUse` hook can shallow-merge replacement keys into a tool call's arguments before execution. Because the model still remembers the original arguments it emitted, the harness **automatically prefixes the tool result with a notice naming the keys the hook rewrote**—making the rewrite visible to the model instead of creating a silent constraint (`04e` / Thread 4).
3. **Dual-channel step injection (`metadata.user_markdown`)**: `SessionStart`, `PreInvocation`, and `PostInvocation` can inject `systemMessage`, `userMessage`, or `errorMessage` steps. Setting `metadata.user_markdown` on a `systemMessage` renders rich markdown inline to the human user while sending only the `systemMessage` string (which can be `""`) to the model—allowing hooks to show UI diagnostics with **zero context-window cost**.
4. **Infinite-loop protection on `Stop` hooks (`continuationActive`)**: `Stop` hooks receive the exact `ExecutorTerminationReason` (`NO_TOOL_CALL`, `MAX_INVOCATIONS`, `MAX_FORCED_INVOCATIONS`, `MAX_TOKEN_BUDGET_EXCEEDED`, `ERROR`, `USER_CANCELED`, `TERMINAL_CUSTOM_HOOK`), `fullyIdle` (whether background tasks are finished), and `continuationActive: boolean` (true once a `Stop` hook already forced continuation on the current turn) so a "keep going until CI passes" hook knows not to loop forever.
5. **Known limitations documented by the harness**: Hooks currently support only `type: "command"` (no HTTP or model-judge hooks yet) and run **synchronously**, blocking the loop until exit.

---

## 5. Two-Tier Terminal Sandbox & Approval Co-Design (`06a`, `06e`, `06f`)

Where Lesson `06e` ([`lessons/06-control/sandbox.ts`](../lessons/06-control/sandbox.ts)) runs every `bash` command inside a `bubblewrap` (`bwrap`) sandbox over a throwaway copy of `/desk`, a coding CLI operates on the user's real repository while gating mutations to git history, credentials, and the network. `run_command` implements a two-tier execution model controlled by a single schema boolean (`BypassSandbox`):

| Dimension | Standard Sandbox (`BypassSandbox: false`, default) | Unsandboxed (`BypassSandbox: true`) |
|---|---|---|
| Workspace files | Read-write | Read-write |
| `.git/` directory | **Read-only** (`git status`/`diff`/`log` work; `commit`/`checkout` fail with `EROFS`) | Read-write |
| Brain & scratch dirs | Read-write (`~/.gemini/antigravity-cli/brain/<id>/`) | Read-write |
| `~/.config` & host creds | Hidden (`gh` reports unauthenticated) | Visible |
| Network & port binding | Disabled (`Could not resolve host`) | Enabled |
| Approval gate | Auto-runs with zero prompts | Prefix allow-list (`binary + subcommand`) or user prompt |

### Three Coordinated Layers Make Elevation Work (`04a` + `06f` + `04b`/`06b`)
1. **Schema (`BypassSandbox: boolean`)**: Exposes the escape hatch directly on the tool.
2. **System prompt policy**: Enforces *Try Sandboxed First* (never assume a sandbox will fail in case the user whitelisted paths/network), *Minimize What Runs Unsandboxed* (split `a && b` chains so only the step needing host access is elevated), and *Tool Summary Consistency* (keep `toolSummary` identical across retries).
3. **`after`-hook failure hint**: When a sandboxed command fails against a sandbox boundary, the harness injects:
   ```text
   There were sandbox errors that may or may not be related to the failure. If you think the failure is because of running in the sandbox, you can run the command again with `BypassSandbox` set to true to request explicit user permission.
   ```

### Co-Designing Shell Syntax with the Prefix Matcher
When a user clicks "Always Allow" on an elevated command, Antigravity generalizes the approval by **prefix-matching the binary and subcommand** (e.g. `git push ...`, `gh pr ...`). Because shell constructs like `$(...)`, backticks, `$VAR`, `env`, `sudo`, `timeout`, `xargs`, `eval`, `&`, and `{a,b}` could smuggle arbitrary execution past a prefix check, the gate **disables prefix generalization** whenever they appear and falls back to exact-string matching. To stop the model from accidentally breaking auto-approval, `<terminal_sandbox>` Rule 5 explicitly teaches the model the gate's parser constraints (*"Prefer Auto-Approvable Command Shapes"*)—another instance of `06f`'s finding that gates work best when paired with prose from the same rule list.

**Measured cost in this session:** Because `.git/` and network are blocked by default, every `git commit`, `git push`, and `gh pr create` paid a **two-turn tax** (1 failed sandbox call + 1 elevated retry), adding ~1–4s of wall time and ~2.2–2.5K uncached tokens per failed attempt.

---

## 6. Tool Surface, Output Shaping, and Dual Persistence (`01`, `04d`, `05d`, `07`)

### The 15 Built-in Tools (Grouped by Harness Role)

| Category | Tools | Notable Harness Mechanics |
|---|---|---|
| **Workspace I/O** | `read_file`, `write_file`, `edit_file` | `read_file` caps reads at `800 lines` or `46,080 bytes` (supports text, image, PDF, video, audio + `ByteOffset`). `write_file` doubles as the Artifact publisher when `ArtifactMetadata` (`UserFacing`, `RequestFeedback` -> "Proceed" button) is supplied. |
| **Execution & Tasks** | `run_command`, `manage_task` | Synchronous up to `WaitMsBeforeAsync` (500–10,000ms), then auto-backgrounds into a managed task with `NotificationTimeoutSeconds` and `IsDaemon`. |
| **UI & Human Disambiguation** | `update_steps`, `ask_question` | `update_steps` must be called **in parallel with the first tool call of a step** (zero extra turn cost). `ask_question` enforces structured multiple-choice with `"(Recommended)"` first and auto-rendered `"Other"`. |
| **Time & External** | `schedule`, `search_web` | `schedule` supports conditional watchdog timers (`TimerCondition: 'never' \| 'any' \| '<sender-id>'`) that self-cancel on reply, plus jittered cron (`ExactTiming: false` default) and standing daemons (`IsDaemon`). |
| **Multi-Agent Composition** | `define_subagent`, `invoke_subagent`, `send_message`, `manage_subagents`, `run_workflow`, `swarm` | Three distinct orchestration paradigms (Section 7). |

### Output Shaping & Dual-Log Persistence
- **Middle-truncation + spill file (`04d`)**: When Step 3 (`find . -maxdepth 3`) produced `72,587` bytes, the harness wrote all `72,587` bytes to `.system_generated/steps/3/output.txt`, preserved the head and tail in the tool result, and removed `62,699` bytes from the middle with a link to the spill file. CLI output usually places headers at the top and error summaries at the bottom, while the spill file prevents permanent data loss.
- **Parallel compact & full JSONL transcripts** (measured on this session):
  - `transcript.jsonl`: `137` lines, **`246,467` bytes** (`30` `GENERIC` steps truncated with `"truncated_fields": ["content"]`), chunked into 3 files under `chunks/transcript/`.
  - `transcript_full.jsonl`: `137` lines (1:1 line-number parity), **`375,176` bytes**, chunked into 4 files under `chunks/transcript_full/`.
  - Agents inspecting past history read the compact file first and fetch only the exact line number from `transcript_full.jsonl` when `truncated_fields` is present.

---

## 7. Async Runtime, Composition, and Control Plane (`02`, `09`)

Antigravity avoids polling loops completely: long commands, timers, workflows, and subagents all feed an **event-driven inbox**. The model ends its turn (zero tokens burned while idle), and the harness reactively wakes it when an event arrives.

### Three Composition Primitives + Workspace Isolation
All multi-agent primitives support three workspace modes:
- `"inherit"`: Share the parent's working directory (used by readers/verifiers).
- `"share"`: Create a lightweight separate working copy sharing the underlying git object store (worktree-like, for parallel editors).
- `"branch"`: Full isolated clone.

1. **Hierarchical Subagents (`invoke_subagent` / `define_subagent`)**:
   - Built-ins: `research` (locked in a read-only, no-network sandbox), `self` (full parent config), and `image-generator`.
   - Runtime-defined subagents via `define_subagent` with granular capability flags (`EnableWriteTools`, `EnableMCPTools`, `EnableSubagentTools`).
2. **Code-Driven Orchestration (`run_workflow`)**:
   - Executes a Python 3.8+ script with top-level `await` and harness primitives: `agent()`, `parallel()` (fail-fast cancellation), `pipeline()`, `phase()`, `log()`, `call_tool()`, and `trajectory()`.
   - **Typed outputs via `finish` tool**: Every workflow `agent(prompt, schema)` *must* call a `finish` tool matching `schema` to return structured Python values; exiting without calling `finish` fails the workflow.
   - **Stateful multi-turn agents**: Calling `a = agent(...)` and `await a(prompt, schema)` preserves the child agent's conversation across turns until `del a`.
   - **Non-interactive tool calls**: `call_tool()` cannot prompt the user; unapproved calls raise `ToolError` with `.denied = True` so the script can distinguish policy blocks from crashes.
   - **Memory eviction visibility**: `await trajectory(...)` returns earlier steps from the parent conversation, explicitly exposing `status == "CLEARED"` and `output == None` for old tool outputs that were evicted from memory (pointing the script to `transcript_full.jsonl` if needed).
3. **Peer Swarms (`swarm`)**:
   - Public message board with `@mentions`, worker states (`waiting`, `working`, `stopped`, `killed`), conversation forking (`fork: "coordinator"`), homogeneous or sharded spawning (`n` / `tasks`), and mid-conversation model switching (`action: "model"`).
   - Permanently declared in the tool list (preserving the cached tool schema prefix), gated by a strict prompt constraint (*never invoke outside `/swarm`*).

### Control Plane API & Plugins
- **`ConversationService` (`conversations` skill)**: Local Connect HTTP+JSON service exposed via `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN` supporting `CreateConversation`, `ListConversations`, `GetConversation`, `UpdateConversation` (title, tags, pin, star, archive, group), and `DeleteConversation`.
- **Plugins & MCP**: Plugins bundle `plugin.json`, `hooks.json`, `mcp_config.json`, `rules/`, and `skills/`, with cross-ecosystem import staging for Gemini CLI (`gemini-extension.json`) and Claude Code (`.claude-plugin/plugin.json`) extensions. User enable/disable overrides live in `config.json` (never inside the plugin folder) so updates don't clobber user preferences. MCP supports **Stdio** and **Streamable HTTP** (2025-03-26 spec), dropping legacy HTTP+SSE.

---

## 8. Patterns in Antigravity Not Yet Covered on the Syllabus

1. **Mid-conversation model hot-swapping on a live transcript (beyond `08` & `09`)**: Switching an active conversation from Model A to Model B mid-thread (`<USER_SETTINGS_CHANGE>` or `swarm.model`) raises questions neither `08` nor `09` currently test: 100% cache cold-miss cost, provider-coupled blocks (signed thinking/compaction), and whether the incoming model mimics the prior model's habits from earlier assistant turns.
2. **Bilateral doc-to-code lint contracts (`LINT.IfChange` / `LINT.ThenChange`) (beyond `06c` & Phase 3)**: Built-in skills wrap markdown sitemaps in `<!-- LINT.IfChange(sitemap) --> ... <!-- LINT.ThenChange(.../externalCustomLinks.ts:custom_links) -->`, catching doc-vs-code drift deterministically at commit time for zero tokens rather than paying an LLM "doc-gardener" after staleness accumulates.
3. **Pre-execution disambiguation as a structured tool (`ask_question`) (beyond `06a`)**: Human-in-the-loop before acting (multiple-choice with `"(Recommended)"` first, auto-rendered `"Other"`, plain text for yes/no)—raising the question of how to calibrate an agent's ask-vs-act threshold.
4. **Piggybacked zero-turn progress telemetry (`update_steps`)**: Requiring the model to batch `update_steps` in parallel with the first real tool call of each step makes UI progress tracking free in round-trips and latency.
5. **Conditional watchdog timers & anti-spike cron jitter (`schedule`)**: `TimerCondition: "<sender-id>"` automatically cancels a watchdog timeout when a subagent/task replies, and `ExactTiming: false` jitters recurring daemon crons by default to prevent thundering herds.
6. **Inverse control via user-only slash commands (`<slash_commands>`)**: High-impact context/rule mutations (`/compact`, `/learn`) are kept out of the agent's tool surface—avoiding `05e`'s unrequested memory-tool drift—while the prompt teaches the agent when to *recommend* them to the user.
