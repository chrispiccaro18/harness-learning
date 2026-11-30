# `stablyai/orca`: First-Hand Harness Analysis

- **Repository:** [`stablyai/orca`](https://github.com/stablyai/orca) (Electron + Node.js desktop/headless `orcad` ADE + Rust `orca-sidecar` + `orca` CLI)
- **Pinned commit:** `4821bdf72556e22c8765a2266445f26b46a39952` (`4821bdf7`, committed `2026-11-30`)
- **Read first-hand:** `2026-11-30` (orchestration SQLite schema & coordinator, worktrees & shared paths, agent hooks & OSC 7501, PTY daemon & socket handover, approvals & Claude permission ladder, bots & ephemeral VMs, bot-orchestration evals)
- **Evidence kind:** *described* (outside; code, architecture docs, `AGENTS.md` invariants) + *measured* (internal socket-handover probes: 0 gaps in ~14,500 probes; opt-in live bot-orchestration eval suite with 95% Wilson CIs, scores not committed in-repo)

## Tradeoffs Summary (Through the Lens of Harness Lab)

| Design Choice | What It Buys | What It Costs / Open Tension | Related Lesson |
|---|---|---|---|
| **One Git worktree per parallel agent** (`orca.yaml` `sharedDirectories` symlinks, `.worktreeinclude` literal copies, optional per-worktree ephemeral VM) (`worktrees.mdx:8-48`, `worktree-shared-directories.ts:51-108`) | Eliminates concurrent filesystem write collisions across 20+ third-party coding CLIs (Claude Code, Codex, Cursor, OpenCode, Pi) without changing their internals; preserves standard Git/PR diff review. | Defers semantic merge conflicts to PR/rebase time (`merge_ready` is unhandled in `coordinator.ts:186-191`); introduces base-branch drift (guarded by a 20-commit stale-base threshold); multiplies disk/dependency overhead when caches aren't shared. | [`09 · Composition`](../docs/syllabus.md#09--composition) |
| **SQLite-backed Run / Task DAG / Dispatch / Mailbox state machine** (52 schema migrations, strict pane-identity completion authority, 3-failure circuit breaker, nesting depth cap = 4) (`create-core-tables-sql.ts`, `dispatch-circuit-breaker.ts:1`, `lifecycle-reconciliation.ts:17-28`) | Durable, auditable multi-agent coordination across crashes, restarts, and federated remote Orca servers; prevents stale retries or wrong panes from settling active Dispatches; separates `Settled`, `Ended`, and `Destroyed` states. | Heavy schema/migration complexity (52 migrations, wire-compat defaults); relies on worker CLIs cooperating with injected CLI preambles (`worker_done`, `ask`, `check`) rather than enforcing completion at the model-loop level. | [`06 · Recovery`](../docs/guides/recovery.md), [`09 · Composition`](../docs/syllabus.md#09--composition) |
| **Out-of-process PTY daemon with atomic socket handover** (`link` → prove dead → `rename`) + optional **Agent Hibernation** (`src/main/daemon/AGENTS.md:8-46`, `hibernation.mdx:15-52`) | Running CLI agents survive UI quits, crashes, and auto-updates via warm reattach (0/14,500 handover gaps); idle finished agents can hibernate after 30m and auto-resume via provider `--resume` flags to reclaim RAM. | Host reboots or daemon crashes still kill live processes (requiring `TerminalWorkerRestartResume` or one-click resume); non-resumable CLIs cannot hibernate; POSIX lacks atomic rename-if-inode-matches. | [`01 · Raw calls`](../lessons/01-raw-calls/README.md), [`06 · Recovery`](../docs/guides/recovery.md) |
| **Dual-channel agent observation** (managed loopback HTTP hooks + OSC 7501 terminal protocol fallback) (`src/main/agent-hooks/README.md:3-27,96-113`) | Works across 20+ heterogeneous CLI agents—even unhooked SSH hosts or hand-launched CLIs—while keeping rich metadata where hooks exist. | Blocking pre-tool plugin hooks (`agent.tool.before`) only actually block on **Claude Code POSIX** (6s budget, fail-open `{}`); Windows `.cmd`, Codex, Cursor, OpenCode, and SSH/WSL agents are observe-only, creating an asymmetric control boundary. | [`06 · Control`](../docs/guides/control.md) (`06a`) |
| **Three-party approval model & wire-ordered permission tracking** (`worker-approval.ts:40-48`, `chat-worker-approval-prompt.ts:67-79`, `claude-full-access-policy.ts:28-148`) | Coordinators default to deny-only; opt-in allow is restricted strictly to `allow_once` (never `allow_always` or positional guesses); `personOnly` prompts always require a human; wire-ordered stdout interception prevents Full Access race conditions. | Complex state synchronization across SDK stdout chunks, permission mode ladders (`default` → `auto` → `bypassPermissions`), and human vs. coordinator races ("first answer wins"). | [`06 · Control`](../docs/guides/control.md) (`06e`, `06f`) |
| **Plain-Markdown bot homes (`SOUL.md`, `MEMORY.md`) + host-relayed MCP credentials** (`src/main/bots/bot-home.ts:99-226`, `src/shared/bot-tools.ts:71-76`) | Human-readable, git-diffable bot identity/memory with atomic writes; remote HTTP MCP secrets stay outside the bot folder behind Orca's host relay so the agent cannot exfiltrate credentials. | Markdown memory requires CLI discipline (`orca bot memory forget`); bot homes currently assume local filesystem (`localBotHomeFilesystem`, SSH/WSL adapter deferred). | [`05 · Long sessions`](../docs/guides/long-sessions.md) (`05e`), [`06 · Control`](../docs/guides/control.md) (`06g`) |

---

## Architecture & Concrete Mechanisms

### 1. Multi-Agent Worktree Isolation & SQLite Orchestration
- **Worktree-per-task isolation (`worktrees.mdx:8-48`, `worktree-shared-directories.ts:51-108`):** Async `git worktree` per task, layered with APFS clone-copy/symlink `sharedDirectories` (gitignored only, probed with concurrency 8) and `.worktreeinclude` literal copies (so each worktree owns its own `.env`), plus optional per-worktree Ephemeral VMs with write-ahead provisioning (`ephemeral-vm/runtime-service.ts:95-131`).
- **Stale-base dispatch guard (`coordinator-stale-base-flag.ts:1-2`, `coordinator-task-dispatch.ts:71-86`):** Refuses dispatch when a worktree is `> 20` commits behind base (`DISPATCH_STALE_THRESHOLD = 20`) *before* creating a Dispatch context so recoverable drift does not burn circuit-breaker budget (overridable via `allow-stale-base: true`).
- **Run / Task DAG / Dispatch / Mailbox (`create-core-tables-sql.ts`, `create-graph-tables-sql.ts`, 52 migrations):** Tracks task dependencies and deadlock convergence (`coordinator-dag-convergence.ts:19-28`), nesting depth cap `4` (`nested-worker-depth.ts:9`), 3-failure circuit breaker (`dispatch-circuit-breaker.ts:1`), strict pane-identity completion authority (`lifecycle-reconciliation.ts:17-28`: *"payload knowledge alone grants no authority"*), federated remote workers (`--on <server>`), and idempotent `mutation_receipts` / `structured_mail_sends`. No automated semantic merge engine (`merge_ready` is a no-op in `coordinator.ts:186-191`).

### 2. Asymmetric Hooks, Three-Party Approvals & Process Durability
- **Dual-channel observation (`src/main/agent-hooks/README.md:96-113`):** Loopback HTTP hooks + OSC 7501 escape-sequence fallback. Only Claude Code on POSIX waits for `agent.tool.before` (6s Orca / 8s script timeout, fail-open `{}`); all other agents (including Windows `.cmd`, Codex, Cursor, OpenCode, SSH/WSL) are observe-only.
- **Three-party approval boundary (`worker-approval.ts:40-48`, `chat-worker-approval-prompt.ts:67-79`):** Worker escalations default to coordinator deny-only; opt-in allow matches strictly `allow_once` / `reject_once` (never standing rules); `personOnly` prompts always require a human. Structured Claude sessions intercept raw stdout chunks for wire-ordered permission tracking (`claude-full-access-policy.ts:28-148`) and pipeline `['default', 'auto', 'bypassPermissions']` (`claude-permission-mode-ladder.ts:101-126`).
- **Out-of-process PTY daemon (`src/main/daemon/AGENTS.md:8-46`):** Atomic `link` → prove incumbent dead → `rename` socket handover measured **0 gaps in ~14,500 probes** (vs. near-constant gaps for `unlink`-then-`link`). Survives UI quits/updates; across reboots/daemon crashes, `TerminalWorkerRestartResume` (`terminal-worker-restart-resume.ts:1-92`) holds the Dispatch up to 120s to rebind the provider session ID.

---

## Tests, Benchmarks & Verified Limitations

- **Test & eval scale:** `2,045` `*.test.ts` files (`94` orchestration, `78` bots), `132` `*.performance.test.ts` files, `24` E2E specs (11 golden journeys), plus opt-in live `bot-orchestration.eval.ts` reporting **95% Wilson CIs**, held-out scenarios, infra-vs-model failure separation, and reply-style/leak telemetry.
- **Verified limitations:**
  1. **Asymmetric tool blocking:** Only Claude Code POSIX blocks on `agent.tool.before` (fail-open); all other agents are observe-only.
  2. **No automatic multi-worktree merge resolution:** `merge_ready` is unhandled in `coordinator.ts:189`.
  3. **Host reboot boundary & non-resumable CLIs:** PTYs die on OS reboot/daemon crash; non-resumable CLIs (Cursor CLI, Copilot, Hermes, Trae) cannot hibernate.
  4. **Local-only bot homes (`bot-home.ts:17`):** SSH/WSL bot-home adapter not yet implemented.
  5. **Chat/Terminal switching copies into a new tab** (`native-chat.mdx:26,39`) rather than toggling in-place, and requires stopping an owning terminal agent first.

---

## How It Expands Harness Lab's Tradeoff Map

1. **Worktree-isolated parallel writers vs. single-writer shared state ([`09 · Composition`](../docs/syllabus.md#09--composition)):** Adds a fourth topology beside single-agent, parallel readers + single writer, and shared-state parallel writers—isolating third-party CLIs per Git worktree (with a 20-commit stale-base guard and SQLite DAG/Dispatch tracking) while deferring semantic merges to Git/PRs.
2. **Two-layer durability ([`06 · Recovery`](../docs/guides/recovery.md)):** Pairs daemon-owned PTYs (zero-replay survival across UI crashes, 0/14,500 socket handover gaps) with SQLite Dispatch/receipt state + provider `--resume` across reboots.
3. **Three-party approval escalation & meta-harness control gap ([`06 · Control`](../docs/guides/control.md)):** Shows how to delegate bounded `allow_once` approval to a coordinator while keeping `personOnly` human-only, and exposes the control-plane tradeoff of wrapping external CLIs (fail-open, asymmetric hook blocking) vs. owning the inner tool loop (`06a`).

---

## Related Repos, Papers & Tools Referenced

- **OSC 7501 (Program Status Protocol)** — terminal-native agent status fallback (`src/main/agent-hooks/README.md:9`).
- **Wrapped CLIs & SDKs:** `@anthropic-ai/claude-agent-sdk`, Claude Code, Codex, OpenCode, Pi, Oh-My-Pi, Cursor CLI, Grok CLI, Antigravity CLI, GitHub Copilot CLI, etc.
