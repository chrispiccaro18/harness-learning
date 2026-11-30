# Antigravity CLI (`agy`): Observed Harness Patterns

*Recorded 2026-11-29 from live tool declarations, system prompt rules, skill files, and sandbox failure transcripts while running inside Antigravity CLI.*

---

## Part I: Patterns that map to existing syllabus lessons (`01`–`09`)

### 1. Two-tier command execution: sandbox-first with in-band elevation (`06a`, `06e`)

Where Lesson `06e` ([`lessons/06-control/sandbox.ts`](../lessons/06-control/sandbox.ts)) runs every `bash` command inside a `bubblewrap` (`bwrap`) sandbox over a throwaway copy of `/desk`, a coding CLI has to operate on the user's real repository while still gating mutations to git history, credentials, and the network.

Antigravity splits `run_command` into two execution modes controlled by a parameter on the tool call itself (`BypassSandbox: boolean`):

| Mode | Workspace files | `.git/` | `~/.config` (e.g. `gh` auth) | Network | Gate behavior (`before`-hook) |
|---|---|---|---|---|---|
| **Standard Sandbox (`BypassSandbox: false`, default)** | Read-write | **Read-only** | Hidden | Disabled | Auto-runs without prompting |
| **Unsandboxed (`BypassSandbox: true`)** | Read-write | Read-write | Visible | Enabled | Checked against settings / prefix allow-list, or prompts user |

- **Why mounting `.git/` read-only inside the workspace is notable:** Read-only git inspection (`git status`, `git diff`, `git log`, `git branch`) and normal file edits/tests (`npm test`, `npm run check`) run at full speed inside the sandbox with zero approval prompts. Any command that mutates git refs or history (`git checkout -b`, `git commit`) hits the kernel's read-only mount (`fatal: cannot lock ref ... Read-only file system`), providing a deterministic OS boundary (Thread 4) instead of trying to parse `git` flags in a string gate (`06a`).

### 2. The 3-part elevation loop (`04a` + `06f` + `04b`/`06b`)

Instead of giving the agent two separate tools or letting the model guess upfront when to bypass the sandbox, the harness coordinates elevation across three places:

1. **Tool schema (`04a`)**: `run_command` exposes `BypassSandbox: boolean` ("Set to true to run outside the sandbox (requires elevated user permission for auth exchange, network, or port binding)").
2. **System prompt policy (`06f` prose paired with the gate)**:
   - *Try Sandboxed First*: Attempt every command with `BypassSandbox: false` first—even if earlier commands required `BypassSandbox: true`—because the user may have whitelisted paths or network access out-of-band.
   - *Minimize What Runs Unsandboxed*: If a command chain (`a && b`) mixes a sandboxed prep step with an unsandboxed step, split the chain rather than elevating the whole sequence.
   - *Tool Summary Consistency*: When retrying with `BypassSandbox: true`, keep `toolSummary` identical to the failed sandboxed attempt so the audit trail shows one logical operation.
3. **`after`-hook error enrichment (`04b` & `06b`)**:
   - When a sandboxed command exits non-zero and the harness detects a sandbox boundary failure (`Read-only file system`, DNS/network failure, missing auth config), the harness's `after` step injects a recovery hint into the tool result before the model reads it:
     ```text
     Command exited with code 128.

     There were sandbox errors that may or may not be related to the failure. If you think the failure is because of running in the sandbox, you can run the command again with `BypassSandbox` set to true to request explicit user permission.
     ```
   - Just like `04b`'s helpful tool errors and `06a`'s `--gate explained`, the error message itself tells the model which argument to change on the next turn.
- **Tradeoff observed in practice:** Zero false-positive permission prompts when a sandbox has been configured with the needed access, at the cost of a **two-turn tax** (one guaranteed failed sandbox call + one `BypassSandbox: true` retry) whenever hitting an un-whitelisted boundary.

### 3. Co-designing prompt rules with a prefix-matching `before`-hook (`06a`, `06f`)

Lesson `06a` showed that gating arbitrary `bash` command strings with regexes or prefix lists is fragile: compound commands, subshells, variables, and wrapper binaries (`env`, `timeout`, `xargs`) either bypass a naive check or force the gate to reject/prompt on every call.

Antigravity handles this on the `BypassSandbox: true` path by pairing its prefix-matching approval store with a **prompt rule that constrains the shell syntax the model writes**:

- **The gate's mechanism**: When a user approves a command with "Always allow", the gate generalizes the rule by prefix-matching the **binary and subcommand** (e.g. approving `git push ...` auto-approves future `git push ...` calls). If a command uses shell constructs that could hide arbitrary execution (`$(...)`, backticks, `$VAR`, `env`, `sudo`, `timeout`, `xargs`, `eval`, `&`, brace expansion `{a,b}`), the gate disables prefix generalization and falls back to exact-string matching (requiring a fresh prompt).
- **The prompt partner (*"Prefer Auto-Approvable Command Shapes"*)**: Because the model wouldn't otherwise know why `env GH_PAGER=cat gh pr create ...` triggers a prompt while `gh pr create ...` auto-approves, the system prompt explicitly teaches the model the gate's parser rules—another instance of `06f`'s finding that **gates work best when paired with prose from the same rule list** (and Thread 4's *"make a constraint visible"*).

### 4. Middle-truncation + spill-to-disk on large tool results (`04d`, `05d`)

When `find . -maxdepth 3` produced 72,587 bytes of output, the harness's `after`-hook avoided dumping 72 KB into the conversation window (`04d`) without losing data:
1. Saved the full 72 KB output to `<appDataDir>/brain/<conversation-id>/.system_generated/steps/3/output.txt` and prepended a `file:///` link to the tool result.
2. Kept the **head and tail** of the output and truncated the middle (`<truncated 62699 of 72587 bytes from the middle of the output>`).

CLI commands almost always print context at the top and error summaries/exit codes at the bottom, while the middle is repetitive list output. Spilling the full text to an immutable step file lets the agent `read_file` or `grep` the middle on demand.

### 5. Append-only environment updates inside user turns (`01d`, `05b`)

As the wall clock advances or the user changes settings mid-session (`Model Selection: None → Gemini 4 Neon (High) → Gemini 4 Argon (Medium)`), the harness never mutates the top-level `system` prompt. Instead, it appends XML blocks (`<ADDITIONAL_METADATA>`, `<USER_SETTINGS_CHANGE>`) to the newest `user` message.
- Matches `01d` (append-only transcript) and `05b` (prompt-cache prefix stability): mutating `system` mid-conversation invalidates the prompt cache across the whole session (and breaks signed thinking blocks on Claude).

### 6. Three-tier progressive disclosure for skills (`05`, `07`)

Instead of stuffing all skill instructions into `system` or mutating the `tools` list mid-session, skills are loaded through normal `read_file` calls across three tiers:
1. **Tier 1 (Always in `system`, ~400 tokens)**: 1-line index per skill (`name`, exact path to `SKILL.md`, trigger description).
2. **Tier 2 (`SKILL.md`, ~65 lines)**: A router file (e.g. `antigravity_guide/SKILL.md`) mapping sub-topics to `references/*.md`.
3. **Tier 3 (`references/*.md` or live `.md` docs URLs)**: Read on demand for the specific sub-topic.

This is a concrete implementation of OpenAI's "~100-line map" claim in [`docs/sources.md`](../docs/sources.md) and Phase 2's tiered memory in [`docs/syllabus.md`](../docs/syllabus.md).

### 7. Dual transcripts: compact index vs. full payload (`01`, `07`)

In `<appDataDir>/brain/<conversation-id>/.system_generated/logs/`, the harness records two parallel JSONL files with matching line numbers:
- `transcript.jsonl`: compact lines where large fields are truncated and marked with `truncated_fields`.
- `transcript_full.jsonl`: the complete un-truncated records.

An agent or subagent inspecting history scans `transcript.jsonl` first and only reads the specific line number from `transcript_full.jsonl` when `truncated_fields` is present.

### 8. Reactive wakeup instead of polling loops, plus 3 composition primitives (`02`, `09`)

- **Wait-then-background + reactive inbox**: `run_command` and `run_workflow` take `WaitMsBeforeAsync` (500–10,000 ms) and `NotificationTimeoutSeconds`. Short commands return synchronously; long ones background into a task and wake the agent via an event-driven inbox when they finish or time out. The prompt forbids `sleep` polling loops and tells the agent to end its turn while waiting.
- **Three composition primitives + workspace isolation (`"inherit" | "share" | "branch"`)**:
  1. `invoke_subagent`: point-to-point delegation (`research` in a read-only no-network sandbox, `self`, or custom types via `define_subagent`).
  2. `run_workflow`: **orchestration as code (Thread 2)** — the agent writes a Python script using `agent`, `parallel`, `pipeline`, and `phase` primitives to fan out/in across many items without spending an LLM turn per step.
  3. `swarm`: shared public message board with `@mentions`, conversation forking (`fork: "coordinator"`), and `"share"` (git-worktree-style working copy sharing the repository's object store) vs. `"branch"` (isolated clone) workspaces.

---

## Part II: Patterns in Antigravity NOT covered on the syllabus yet

### 1. Mid-conversation model hot-swapping on a live transcript (beyond `08` & `09`)

- **What the syllabus covers:** `08 · Providers` runs the same eval suite across different models (one model per run), and `09 · Composition` pairs a strong orchestrator with a cheaper worker in a separate subagent transcript.
- **What Antigravity does differently:** Both the user UI (`<USER_SETTINGS_CHANGE>`) and `swarm(action: "model")` can **switch a live conversation from one model to another mid-transcript** (e.g. when a model runs out of quota/capacity, or when moving from planning on a frontier model to execution on a faster model), injecting a notification block telling the new model it just took over and to resume unfinished work.
- **New harness questions this raises:**
  - What in a transcript breaks when Model B inherits Model A's history mid-run? (On Anthropic, signed `thinking` blocks and server `compaction` blocks; across providers, tool-call ID conventions and system-message placement.)
  - Does telling the incoming model via an injected tag (`<USER_SETTINGS_CHANGE>`) prevent persona/habit drift, or does the new model still mimic the old model's style from earlier assistant turns in context?

### 2. Bilateral doc-to-code lint contracts (`LINT.IfChange` / `LINT.ThenChange`) (beyond `06c` & Phase 3)

- **What the syllabus covers:** `06c` tested a domain-specific contract check (`emailPromiseProblems`), and Phase 3 proposes an LLM "doc-gardening" agent that periodically reads docs and opens fix-up PRs.
- **What Antigravity's built-in skills do:** Inside `antigravity_guide/SKILL.md`, the markdown sitemap is wrapped in deterministic source-control lint directives:
  ```markdown
  <!-- LINT.IfChange(sitemap) -->
  ...
  <!-- LINT.ThenChange(//depot/google3/third_party/gemini_coder/agent_ui_toolkit/dev/appVariant/externalCustomLinks.ts:custom_links) -->
  ```
- **Why it matters (Thread 2 & 4):** Instead of paying an LLM "doc-gardener" after docs have already drifted, `IfChange`/`ThenChange` makes doc-to-code coupling a **zero-token CI check at commit time**: any PR that changes `externalCustomLinks.ts` without updating `SKILL.md` (or vice versa) fails lint immediately.

### 3. Pre-execution disambiguation as a structured tool (`ask_question`) (beyond `06a`)

- **What the syllabus covers:** Human-in-the-loop only appears as **approval gates** on dangerous tool calls (`06a`) or **post-hoc corrections** logged for review (Phase 3).
- **What Antigravity adds:** A dedicated `ask_question` tool for clarifying ambiguous requirements *before* writing code, with opinionated schema and prompt rules:
  - Multiple-choice `options` where the model must put its recommended choice first, prefixed with `"(Recommended)"`.
  - The model is forbidden from adding numbers or an `"Other"` option because the UI renders both automatically.
  - A prompt rule forbidding the tool for trivial yes/no questions (*"ask those in plain text"*).
- **New harness question:** How do you calibrate an agent's **ask-vs-act threshold** so it doesn't either guess silently on underspecified tasks or annoy the user with unnecessary questionnaires?

### 4. Piggybacked zero-turn progress telemetry (`update_steps`)

- **What the syllabus covers:** Phase 2 mentions Manus's `todo.md` as a context-management device (rewriting a plan file so goals stay near the end of the context window).
- **What Antigravity adds:** `update_steps` renders a live checklist in the UI, governed by a specific cost/latency rule:
  - *"Call it in parallel with the first tool call of a step, so it adds no extra turn: once at the start (first step `in_progress`), then each time you move on (mark the finished step `done` and the next one `in_progress` in the same call)."*
  - Skip it entirely for 1–2 step tasks or open-ended exploration where steps aren't known yet.
- **Why it matters:** A naive plan/status tool adds an extra model round-trip every time the agent updates its progress. Requiring the model to batch `update_steps` alongside the first real tool call of each step makes UI progress tracking **free in turns and latency**.

### 5. Native timers with early-cancel conditions and anti-spike cron jitter (`schedule`)

- **What the syllabus covers:** Request-driven runs (`01`–`09`) and long single-game sessions (Phase 2).
- **What Antigravity adds:** A first-class `schedule` tool with two production reliability features:
  1. **Conditional watchdog timers (`TimerCondition`)**: A one-shot timer (`DurationSeconds`) can set `TimerCondition: "<sender-id>"` or `"any"`. If the subagent or background task replies before the deadline, **the harness automatically cancels the timer** and wakes the agent with the reply; if it stalls, the timer fires as a high-priority wakeup notification (used by `swarm_monitor`).
  2. **Jitter-by-default cron (`ExactTiming: false`)**: Recurring cron jobs jitter their firing times by default to prevent synchronized load spikes across standing agents (`IsDaemon: true`), only firing on the exact wall-clock second when `ExactTiming: true` is explicitly requested.

### 6. Inverse control: teaching the agent to recommend user-only slash commands (`<slash_commands>`)

- **What the syllabus covers:** Either the model calls a tool (`02`), or the harness runs a step automatically (`06`).
- **What Antigravity adds:** Several high-impact harness actions (`/compact` to compress context, `/plan` or `/grill-me` to enter planning mode, `/goal` for thorough overnight runs, `/learn` to persist a correction into a durable rule) **cannot be invoked by the agent**. Instead, the system prompt gives the agent a trigger table so it can *recommend* the right slash command in prose when it detects the situation (e.g. a long conversation or a user correction).
- **Why it's an interesting middle ground:** Giving an agent a direct tool to compact its own context or rewrite its own persistent `CLAUDE.md` rules risks unprompted state drift (`05e` saw the memory tool write unrequested progress notes in `2 of 3` runs). Making `/compact` and `/learn` user-triggered commands that the agent can only *suggest* keeps the human in charge of irreversible context/rule mutations without requiring the human to memorize every command.
