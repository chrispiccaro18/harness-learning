# Vercel Academy: "Build Your Own AI Coding Agent Harness" (`TeensyCode`) — First-Hand Analysis

- **URL:** [`https://vercel.com/academy/build-ai-agent-harness`](https://vercel.com/academy/build-ai-agent-harness)
- **Fetched & read first-hand:** `2026-11-30` (all 38 lessons across 11 modules publicly accessible without auth or paywall; extracted locally for inspection)
- **Stack:** TypeScript + Bun, Vercel AI SDK v7 (`ToolLoopAgent`, `tool`, `isStepCount`, `pruneMessages`), Zod, `just-bash`, and conceptual integrations with Vercel Sandbox and Vercel Workflow
- **Evidence kind:** *described* / *argued* (outside, Vercel; 38-lesson build-along course with illustrative token curves and back-of-the-envelope cost math, no automated test suite or measured eval benchmark)

> **Correction to prior secondhand summary:** Reading all 38 lessons first-hand shows the 7 built-in tools actually implemented in `TeensyCode` are **`read`, `grep`, `bash`, `task`, `askUser`, `todo`, and `loadSkill`** (`lessons/custom-tools.txt:21,69-90`). Dedicated `write` and `edit` tools are referenced in descriptions and conceptual sketches, but are never implemented in the course.

## Tradeoffs Summary (Through the Lens of Harness Lab)

| Design Choice | What It Buys | What It Costs / Open Tension | Related Lesson |
|---|---|---|---|
| **AI SDK v7 `ToolLoopAgent` wrapper + 7-tool registry (`read`, `grep`, `bash`, `task`, `askUser`, `todo`, `loadSkill`)** (`lessons/cli-entry-point.txt:45-129`, `custom-tools.txt:69-110`) | Minimal boilerplate (~130-line CLI); clean `prepareStep`/`onStepEnd` hooks and streaming; `wrapTool` + `ToolRegistry` allow project-level composition without forking. | Hides loop mechanics behind an SDK abstraction (contrasting with [`docs/dependency-layers.md`](../docs/dependency-layers.md)); `write` and `edit` are omitted from the built-in registry despite being referenced in prompts and sketches. | [`02 · Agent loop`](../lessons/02-agent-loop/README.md), [`04 · Tool design`](../docs/guides/tool-design.md) |
| **5-section tool description contract with doubled-up negatives (`WHEN TO USE`, `WHEN NOT TO USE`, `DO NOT USE FOR`, `USAGE`, `EXAMPLES`)** (`lessons/descriptions-that-work.txt:25,44-49,100-107`) | Explicitly counters "bash gravity" across Haiku/Sonnet/Opus and communicates non-schema constraints (caps, defaults) directly at tool selection. | Adds repeated prompt tokens on every turn; contrasts with `07e`/`07i` (on Haiku 5.5 over narrow support-desk tools, stripping descriptions broke nothing except one trap-warning sentence, saving 7–20% cost). Likely toolset-dependent (stronger value when `bash` competes with narrow tools). | [`04 · Tool design`](../docs/guides/tool-design.md), [`07 · Evals`](../docs/guides/evals.md) |
| **Execute-level `SAFE_PREFIXES` `startsWith` allowlist + `ApprovalConfig` union (`interactive` / `background` / `delegated`)** (`lessons/completing-the-toolbox.txt:51-65`, `approval-gates.txt:62-74`) | Keeps blocked commands honest as plain tool-result strings without building a pause/resume UI; serializable `ApprovalConfig` cleanly passes narrowed trust slices to subagents. | String-prefix matching leaks badly: misses 4 of `06a`'s 10 write cases (`find -exec`, `find -fprint`, `echo ... \| sh`, `cat ... \| tee`) plus shell chaining (`ls; rm -rf /`) and redirection (`echo x > .env`), while blocking 3 of 5 `06a` read cases. Even the suggested "regex patterns" upgrade (`completing-the-toolbox.txt:105`) still leaks on command strings. | [`06 · Control`](../docs/guides/control.md) (`06a`, `06e`, `06f`) |
| **Three-backend `Sandbox` interface (`local`, `just-bash` CoW overlay, conceptual cloud VM) + `SandboxLifecycle`** (`lessons/designing-the-interface.txt:43-51`, `in-memory-implementation.txt:55-89`) | Single async interface (`readFile`, `exec`, `stop`, optional `expiresAt`/`snapshot`) swaps backends via `--sandbox` without touching tools; `just-bash` gives microsecond copy-on-write safety for exploration. | Lowest-common-denominator `exec` buffers stdout (no streaming, `local-implementation.txt:108`); `just-bash` mounts at `/home/user/project` with imprecise GNU-tool parity (`grep` caveats, `in-memory-implementation.txt:50,103`); `readFile` lacks path-traversal normalization; cloud snapshots stop the VM and lose live processes (`snapshot-and-restore.txt:22,31`). | [`06 · Control`](../docs/guides/control.md) (`06e`), [`06 · Recovery`](../docs/guides/recovery.md) |
| **Per-step `pruneMessages({ toolCalls: "before-last-3-messages" })` + `addCacheControl` on messages `[0]` and `[last]`** (`lessons/pruning-old-results.txt:46-48`, `cache-control.txt:46-71`) | Flattens linear token growth in 3 lines; pins `messages[0]` so tools + instructions + initial prompt survive cache invalidation (`cache-control.txt:61`). | Mutating the middle of `messages` on every step after step 3 invalidates the prompt cache behind `messages[last]` on every turn (only `messages[0]` stays cached) and conflicts with Claude's append-only thinking-block constraint (`01d`/`05b`); drops older results without summarizing. | [`05 · Caching`](../docs/guides/caching.md), [`05 · Long sessions`](../docs/guides/long-sessions.md) |
| **Soft-prompt `# Verification` contract + `discoverGates(sandbox)` from `package.json`** (`lessons/verification-contract.txt:51-52,84-88,111`) | Zero extra loop machinery; explicitly fights confabulation ("Do NOT claim 'tests pass' without running them"; separate pre-existing vs. introduced failures). | Purely a soft guardrail (`verification-contract.txt:111`: *"The protective force is the system prompt section"*), whereas `06b` showed only a harness-run check makes a rule impossible to break; `discoverGates` also maps `"type-check"` to `"npm run typecheck"` (`51-52`). | [`06 · Control`](../docs/guides/control.md) (`06b`, `06c`) |
| **Thin `task` router dispatching role-typed subagents (Explorer: Haiku, 5 steps, read/grep; Executor: Sonnet, 15 steps, delegated bash)** (`lessons/task-tool.txt:42-75,121-127`) | Isolates exploration context pollution from execution; matches model cost/strength to role; keeps `askUser` parent-only so subagents never stall waiting on a human. | Fresh context per call loses parent cache prefix and adds startup latency/tokens (`why-delegate.txt:61`); handoff quality becomes load-bearing for Executor (`executor-subagent.txt:118-125`); `SPAWN_PERMISSIONS` is conceptual only (`task-tool.txt:108-119`), and the course's Executor lacks file-writing tools. | [`09 · Composition`](../docs/lab.md#composition) |
| **Single-active `todo` + non-blocking `askUser` + progressive-disclosure `loadSkill`** (`lessons/todo-tool.txt:72-76`, `structured-questions.txt:45-66`, `skills-system.txt:62-150`) | `todo` enforces `in_progress` cardinality = 1 in memory; `loadSkill` keeps prompt index ~100 tokens while capping loaded skills at 4,000 chars. | `askUser` does not actually pause the loop—it prints to stdout and relies on `(Awaiting user response.)` to nudge the model to end its turn (`structured-questions.txt:61-63,95`); `loadSkill` is model-initiated retrieval, not a guarantee (`skills-system.txt:150`). | [`04 · Tool design`](../docs/guides/tool-design.md), [`05 · Long sessions`](../docs/guides/long-sessions.md), [`07 · Evals`](../docs/guides/evals.md) |
| **Durable serverless lifecycle (`"use workflow"` / `"use step"`) + 4-state sandbox machine + 5 production gotchas** (`lessons/state-machine.txt:26-67`, `durable-workflows.txt:34-73`, `hard-won-lessons.txt:25-66`) | Survives serverless timeouts and redeploys via durable `sleep()`; cuts idle VM spend ~10× in illustrative math ($4.80 → $0.50); codifies concrete cloud failure modes (stale handles, polling resetting inactivity, auto-resume loops). | Adds durable-workflow runtime dependency (Vercel Workflow / Temporal / Step Functions) and state-machine complexity; conceptual only in the course (not wired into local/`just-bash` code). | [`06 · Recovery`](../docs/guides/recovery.md), [Phase 2](../field/spygame/PLAN.md) |

---

## Architecture & Concrete Mechanisms

### 1. Seven-Tool Design & Output Caps (`lessons/custom-tools.txt:69-110`)
`registerBuiltins` registers 7 tools into a `ToolRegistry` (`Map<string, Tool>`) with `wrapTool(base, { beforeExecute, afterExecute })`:
1. **`read`:** 1-indexed `offset`/`limit`, numbered lines, **500-line cap** with truncation suffix (`from-chat-to-agent.txt:81-94`).
2. **`grep`:** Shell-invoked `grep -rn --exclude-dir=node_modules --exclude-dir=.git`, **50-match cap** reporting total count (`your-first-tools.txt:75-102`).
3. **`bash`:** Gated by `requiresApproval`, **5,000-char tail-keep cap** (`stdout.slice(-5000)`, `tool-output-design.txt:51-59`).
4. **`task`:** Dispatches `subagentType: "explorer" | "executor"` (`task-tool.txt:76-105`).
5. **`askUser`:** Prints 2–4 numbered options to stdout and returns `(Awaiting user response.)` (`structured-questions.txt:45-66`).
6. **`todo`:** In-memory `add`/`start`/`complete`/`list` enforcing at most one `in_progress` item (`todo-tool.txt:72-76`).
7. **`loadSkill`:** Loads `skills/<name>/SKILL.md` (project-local overrides `~/.harness/skills/`), **4,000-char cap** (`skills-system.txt:62-128`).

### 2. The 5-Section Description Contract ("Bash Gravity")
> *"Every model we've tested leans toward bash when descriptions are thin. We call this bash gravity, the universal pull toward the most general tool. Saying 'don't use this for searching' once isn't always enough. Saying it twice almost always is."* (`lessons/descriptions-that-work.txt:49`)

Doubles up negative guidance (`WHEN NOT TO USE` + `DO NOT USE FOR`) alongside `WHEN TO USE`, `USAGE`, and `EXAMPLES` (`descriptions-that-work.txt:25,46-48,100-107`).

### 3. `SAFE_PREFIXES`, `ApprovalConfig` & `Sandbox` Backends
- **Execute-level gating:** Avoids AI SDK `toolApproval` (which terminates `agent.generate()` with an unread approval part while displaying assistant text, `completing-the-toolbox.txt:51-54`). Instead checks `SAFE_PREFIXES.some(p => command.trim().startsWith(p))` (`completing-the-toolbox.txt:59-65`) inside `ApprovalConfig` (`interactive` / `background` / `delegated` with `trust: string[]`, `approval-gates.txt:62-74`).
- **Three-backend `Sandbox`:** `local` (`readFileSync` + `execSync`, 30s timeout), `just-bash` (`JustBashSandbox.create({ overlayRoot })` mounted at `/home/user/project`, copy-on-write reads with ephemeral writes, `in-memory-implementation.txt:55-89`), and conceptual cloud Vercel Sandbox (`cloud-implementation.txt:29-56`). Enumerates **3 snapshot/restore idempotency hazards** (concurrent in-flight snapshot, restore on running session, double `stop()`, `snapshot-and-restore.txt:22-63`).

### 4. Pruning + Cache Control, Subagents & Cloud Lifecycle
- **Pruning + cache control (`pruning-old-results.txt:46-48`, `cache-control.txt:46-71`):** Runs `addCacheControl(pruneMessages({ messages, toolCalls: "before-last-3-messages" }))` in `prepareStep`, marking `messages[0]` ("our insurance policy against pruning", `cache-control.txt:61`) and `messages[last]` ephemeral.
- **Subagents (`task-tool.txt:42-75`):** Explorer (`claude-haiku-4.5`, `read` + `grep`, 5 steps) and Executor (`claude-sonnet-4.6`, `read` + `grep` + delegated `bash` with `trust: ["npm test", "npm run build", "npx tsc"]`, 15 steps). Parent retains `askUser` and `todo`.
- **Five cloud-sandbox production gotchas (`hard-won-lessons.txt:25-66`):** (1) stale handles after reconnect → probe with `echo probe`; (2) stale expiry data → fetch fresh `getStatus()` for control flow; (3) polling resets inactivity → track only `user_message`/`tool_call`/`fs_change`; (4) auto-resume loops → resume only on `isInitialEntry && state === "hibernated"`; (5) state divergence → provider API is source of truth.

---

## Tests, Benchmarks & Verified Limitations

- **Test & eval coverage:** **None.** Only manual CLI smoke tests + `tsc --noEmit`; token curves and cost tables are illustrative.
- **Verified limitations:**
  1. **`SAFE_PREFIXES` leaks 4/10 of `06a`'s write cases and arbitrary shell chains:** `startsWith` lets through `find -exec`, `find -fprint`, `echo ... | sh`, `cat ... | tee`, `ls; rm -rf /`, `echo x > .env`, and `npm test && rm -rf /` (in `delegated` mode), while blocking 3/5 of `06a`'s read cases (`grep`, `awk`).
  2. **Missing `write`/`edit` tools break course examples:** Prompts reference `(use edit or write)` (`descriptions-that-work.txt:60,78`), conceptual hooks gate `toolName === "write"` (`approval-config.txt:38`), and `executor-subagent.txt:130` asks an Executor with only `read`/`grep`/delegated-`bash` to rename a variable in a file.
  3. **Pruning + cache invalidation & thinking blocks:** Per-step middle pruning busts the cache behind `messages[last]` every turn after step 3 and conflicts with Claude's append-only thinking blocks.
  4. **Path traversal & `just-bash` parity:** `read` lacks `cwd` containment checks (`from-chat-to-agent.txt:82`); `just-bash` concatenates `${MOUNT}/${p}` without normalization and has `grep` parity caveats (`in-memory-implementation.txt:62,103`).
  5. **`discoverGates` script-name bug:** `if (scripts.typecheck || scripts["type-check"]) { gates.push("npm run typecheck"); }` (`verification-contract.txt:51-52`).
  6. **Non-blocking `askUser`, soft-only verification, and conceptual-only modules** (Modules 4.4, 7, 8.2, 10.3, 11.3).

---

## How It Expands Harness Lab's Tradeoff Map

1. **Tool descriptions vs. "bash gravity" ([`04 · Tool design`](../docs/guides/tool-design.md), [`07 · Evals`](../docs/guides/evals.md)):** Contrasts with `07e`/`07i` (narrow-only toolsets where short descriptions matched long ones except for trap warnings) by proposing that doubled-up negative descriptions (`WHEN NOT TO USE` + `DO NOT USE FOR`) specifically earn their tokens when `bash` competes with narrow tools—a clean experiment for `07`/`08`.
2. **In-memory CoW sandbox (`just-bash`) as a fourth sandbox tier ([`06 · Control`](../docs/guides/control.md)):** Sits between unsandboxed `local` and OS/VM sandboxes (`bwrap`, `gondolin`, cloud VMs)—microsecond startup and zero host-disk mutation at the cost of simulated-shell compatibility drift.
3. **Per-step sliding pruning vs. periodic compaction ([`05 · Caching`](../docs/guides/caching.md), [`05 · Long sessions`](../docs/guides/long-sessions.md)):** Shows the exact cache tradeoff of `messages[0]` + `messages[last]` breakpoints under per-step middle pruning (preserves base prefix, sacrifices suffix cache hits and signed thinking blocks).
4. **Cloud sandbox durability & operational gotchas ([`06 · Recovery`](../docs/guides/recovery.md), [Phase 2](../field/spygame/PLAN.md)):** Extends `06d` from single-process tool idempotency to serverless VM lifecycles (`sleep()`, 3 snapshot/restore idempotency guards, 5 `hard-won-lessons`).
5. **Two-role model-mixed subagents ([`09 · Composition`](../docs/lab.md#composition)):** Concrete baseline (Haiku 5-step read-only Explorer + Sonnet 15-step delegated-trust Executor, parent-only `askUser`) to compare against single-agent and parallel-reader topologies.

---

## Related Repos, Papers & Tools Referenced

- **Vercel AI SDK v7 (`ai`)** — `ToolLoopAgent`, `tool()`, `isStepCount()`, `pruneMessages()`, `toolApproval`.
- **`just-bash`** — copy-on-write virtual filesystem + simulated shell.
- **Vercel Sandbox** & **Vercel Workflow** (compared with **Temporal** and **AWS Step Functions**).
- **`vercel-labs/academy-skills`** (`--skill=build-ai-agent-harness`).
- **Project-context conventions cited:** Cursor (`.cursorrules`), Codex (`AGENTS.md`), Claude Code (`CLAUDE.md`), `pi`, GitHub Copilot.

## Moved from docs/sources.md (walls step 5)

- **5-section description contract (`descriptions-that-work.txt:44-49`):**
  Doubles up negatives (`WHEN NOT TO USE` + `DO NOT USE FOR`) to counter "bash
  gravity" across Haiku/Sonnet/Opus—an open contrast with `07e`/`07i`'s
  narrow-only toolset results.
