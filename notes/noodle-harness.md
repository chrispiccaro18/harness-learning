# `poteto/noodle`: First-Hand Harness Analysis

- **Repository:** [`poteto/noodle`](https://github.com/poteto/noodle) (Go 1.25: 198 production `.go` files, 125 `*_test.go` files + embedded React/TS UI + `.agents/skills/` + `.agents/hooks/`)
- **Pinned commit:** `82d2921c52370f23f29086de81ccfb600939c037` (`82d2921`, committed `2026-03-19`, `feat(skills): Add make-interfaces-feel-better skill`)
- **Read first-hand:** `2026-11-30` (`loop/`, `internal/{mode,dispatch,reducer,orderx,failure,integration}/`, `worktree/`, `mise/`, `skill/`, `adapter/`, `dispatcher/`, `runtime/`, `parse/`, `monitor/`, `.agents/{hooks,skills}/`, `brain/architecture.md`, `docs/`)
- **Evidence kind:** *described* (outside, Lauren Tan / `@poteto`; full Go runtime, skills, hooks, docs, and offline unit/integration/benchmark tests inspected; no live LLM runs executed)

## Tradeoffs Summary (Through the Lens of Harness Lab)

| Design Choice | What It Buys | What It Costs / Open Tension | Related Lesson |
|---|---|---|---|
| **LLM scheduler + deterministic Go stage advancement** (`loop/loop_cycle_pipeline.go`, `internal/dispatch/dispatch.go`, `.agents/skills/schedule/SKILL.md`) | Plain-English `schedule:` frontmatter lets an LLM sequence work, choose models/runtimes per stage, and decide failure recovery; Go mechanically advances `execute → quality → reflect` with zero LLM calls between stages. | Every scheduling cycle costs a full LLM session; malformed `orders-next.json` requires a repair cycle (`loop/loop_cycle_pipeline.go:328-363`); deterministic state machine + legacy `orders.json` dual-write creates V1/V2 sync complexity. | [`09 · Composition`](../docs/lab.md#composition) |
| **File-based control & state API (`.noodle/mise.json`, `orders-next.json` → `orders.json`, `control.ndjson` + `flock`)** (`mise/builder.go`, `loop/control.go:77-197`) | Zero SDK/RPC surface for agents; trivially inspectable (`cat`); atomic staging (`orders-next.json` promoted by Go) prevents agents from corrupting live state; `control.ndjson` + `processedIDs` gives idempotent replay. | Schema drift between prose skill instructions and Go validators; file-watch races require belt-and-suspenders fallbacks (`ensureSkillFresh`, `last-applied-seq`, 5-minute empty-schedule cooldown). | [`04 · Tool design`](../docs/guides/tool-design.md), [`06 · Recovery`](../docs/guides/recovery.md) |
| **Bypass CLI approvals; gate at worktree + merge** (`dispatcher/command.go:25,50`, `worktree/enforcement.go`, `loop/cook_completion.go:134-142`) | Eliminates per-tool approval fatigue (`--permission-mode bypassPermissions`, `--dangerously-bypass-approvals-and-sandbox`); enforces branch isolation structurally (`ValidateLinkedCheckout`) and reviews whole-stage diffs in `supervised` mode before merging to `main`. | Unsandboxed host commands inside a cook (network, external writes, host filesystem outside worktree) are not blocked unless running on remote `sprites` VMs (still WIP) or external sandboxes; Claude `PreToolUse` worktree hook (`worktree/hook.go`) does not apply to Codex. | [`06 · Control`](../docs/guides/control.md) (`06e`, `06f`) |
| **Mode dial (`auto` / `supervised` / `manual`) + monotonic `ModeEpoch`** (`internal/mode/mode.go`, `internal/mode/gate.go`) | Clean conceptual trust dial over a single loop without changing skills or agents; `ModeEpoch` design aims to invalidate stale in-flight effects when mode tightens. | At commit `82d2921`, only `CanAutoMerge` is wired in `loop/` (`loop/cook_completion.go:135`); `CanSchedule`, `CanDispatch`, and `ValidateEpoch` are implemented and unit-tested in `internal/mode/` but **not called** by the loop. | [`06 · Control`](../docs/guides/control.md) (`06f`) |
| **Bare-wikilink `brain/index.md` + `reflect`/`meditate`/`ruminate` skill loop** (`.agents/hooks/inject-brain.sh`, `auto-index-brain.sh`, `docs/cookbook/self-learning.md`) | Deterministic `PostToolUse` hook keeps `brain/index.md` drift-free with zero LLM-generated prose descriptions; `reflect` checks for structural enforcement before writing notes; `meditate` prunes stale notes and distills principles on a slower cadence. | Always-injected `brain/index.md` grows linearly with file count; `reflect`/`meditate` still rely on soft skill compliance and cost extra sessions; `meditate` delegates auditing to subagents without code-level evals verifying that skill edits helped. | [`05 · Context`](../docs/guides/long-sessions.md), [`06 · Control`](../docs/guides/control.md), [Phase 3](../field/customer-ops/PLAN.md) |
| **Provider CLI subprocesses + NDJSON sidecar (`stamp`/`parse`) + PID adoption** (`dispatcher/command.go`, `parse/registry.go`, `runtime/process_recover.go`) | Reuses full provider CLIs (`claude`, `codex`) without reimplementing provider SDK loops; normalizes NDJSON logs into canonical events; loop crashes lose zero running work via PID adoption (`process.json`). | Adopted sessions lose stdin pipes (`NoopController()`) and cannot be steered; provider CLI flag/protocol drift requires workarounds (`controlresponse`/`control_response` filtering in `parse/registry.go:106-109`). | [`06 · Recovery`](../docs/guides/recovery.md), [`08 · Providers`](../docs/lab.md#providers) |

---

## Architecture & Concrete Mechanisms

### 1. Skill-Based Orchestrator: LLM Judgment vs. Deterministic Go Mechanics
> "Go handles everything deterministic: the main loop, file watching, session spawning, worktree management, health monitoring. LLMs handle everything that requires judgment: deciding what to work on next, doing the actual coding work, reviewing quality." (`brain/architecture.md:19`)

- **Skills as the sole extension point (`skill/frontmatter.go:10-19`):** A `SKILL.md` becomes a schedulable task type by declaring `schedule:` in YAML frontmatter (`Frontmatter.IsTaskType()`).
- **Context assembly (`mise/builder.go:40-124`):** Gathers backlog items (via shell adapter `adapter/runner.go:55`), active session summaries, tickets, concurrency capacity, recent history, routing defaults, and `task_types` into `.noodle/mise.json`. Change detection zeroes `GeneratedAt` (`110-116`) so `mise.json` is rewritten only on substantive change.
- **Atomic staging & promotion (`loop/loop_cycle_pipeline.go:35-85,328-363`):** The `schedule` skill writes `.noodle/orders-next.json`; Go validates and merges it into `orders.json`, then deletes `orders-next.json`. Empty schedules trigger a 5-minute cooldown (`58-60`); invalid snapshots are archived as `orders.json.bad.<ns>` and trigger a repair schedule order with the exact error (`328-363`).
- **Deterministic stage advancement & worktree merge queue (`internal/dispatch/dispatch.go`, `worktree/enforcement.go`, `loop/merger.go`):** Go advances stages mechanically (`execute → quality → reflect`) with no LLM between stages. Stage failures are never auto-retried—they mark the order `failed` (`dispatch.go:239-262`) and forward to the scheduler. `worktree.ValidateLinkedCheckout` (`enforcement.go:14-42`) forbids primary checkouts; completed mergeable stages enter a single-worker FIFO `MergeQueue` (`merger.go:17-66`, backpressure limit `128`) that acquires a PID merge lock, rebases onto `main`, merges, cleans up the worktree, and reinstalls deps (`worktree/commands_merge.go:16-99`).

### 2. Execution Modes (`auto`, `supervised`, `manual`) & Control Boundaries
- **Mode dial (`config/parse.go:17`, `internal/mode/gate.go:12-58`):** Default is `supervised`. `ModeGate` defines `CanSchedule`, `CanDispatch`, and `CanAutoMerge`.
- **Review parking (`loop/cook_completion.go:134-142`, `loop/control_review.go`):** When `canMerge && !canAutoMerge`, the cook parks in `pendingReview` for human `merge`, `reject`, or `request-changes` commands.
- **Idempotent control plane (`loop/control.go:77-197`):** External commands append JSON lines to `.noodle/control.ndjson` under `flock`, assigned deterministic SHA-256 IDs if omitted, deduplicated against `processedIDs` (`control-ack.ndjson` + `last-applied-seq`).
- **`PreToolUse` worktree guardrail (`worktree/hook.go:57-135`):** For Claude Code, blocks raw `git worktree ...`, `cd .worktrees/...`, and write-like commands when `COOK=1` inside the primary checkout.

### 3. Persistent Memory (`brain/`), CLI Subprocesses & Crash Recovery
- **Bare-wikilink vault (`brain/`):** `.agents/hooks/inject-brain.sh:4-10` injects `brain/index.md` on `SessionStart`; `.agents/hooks/auto-index-brain.sh:3-4` rebuilds it as bare wikilinks with zero LLM prose on `PostToolUse`. Three-timescale learning loop (`reflect` → `meditate` → `ruminate`) routes learnings through structural enforcement first (`.agents/skills/reflect/SKILL.md:37`).
- **Subprocess CLIs (`dispatcher/command.go:20-58,119-131`):** Drives `claude -p --output-format stream-json --permission-mode bypassPermissions` (with bidirectional `claudeController` steering) and `codex exec --dangerously-bypass-approvals-and-sandbox --json` (`NoopController`). `parse.Registry` (`parse/registry.go:19-112`) normalizes both NDJSON streams.
- **Crash recovery (`loop/reconcile.go:20-149`, `runtime/process_recover.go:27-80`):** On restart, scans `.noodle/sessions/*/process.json`, checks PID liveness, adopts live PIDs, reconciles stale `active` stages, and classifies failures via `internal/failure/taxonomy.go` (`FailureOwner`, `FailureScope`, `FailureRecoverability`, fail-closed `hard` for unknown classes).

---

## Tests, Benchmarks & Verified Limitations

- **Test & fake coverage:** 125 `*_test.go` files across 198 production `.go` files, including zero-API fakes (`loop/mock_runtime_test.go:12-112`), 50-order deterministic reducer replay & crash-window tests (`internal/integration/resilience_test.go:23-120`), and cycle microbenchmarks at 10–1,000 orders (`loop/bench_test.go:17-90`).
- **Verified doc-vs-code gaps & bugs (at `82d2921`):**
  1. **`manual` mode doesn't gate scheduling or dispatch in `loop/`:** `loop/` and `internal/dispatch/` only call `ModeGate.CanAutoMerge` (`loop/cook_completion.go:135`); `CanSchedule` and `CanDispatch` are unit-tested in `internal/mode/` but never called by the loop.
  2. **`ModeEpoch` (`ValidateEpoch` / `StampEffect`) is unwired:** Incremented in `internal/reducer/reducer.go:360,395` but never validated outside `internal/mode/mode_test.go`.
  3. **Parallel stage `group`s are schema/doc-only:** `dispatch.PlanDispatches` (`internal/dispatch/dispatch.go:62,98,285-292`) selects only `firstPendingStage(order)` and `activeCooksByOrder` is keyed by `orderID` (`loop/loop.go:97`), capping each order to one active cook.
  4. **Stuck-session detection is disabled:** `monitor/derive.go:112` and `monitor/monitor.go:75` both hardcode `Stuck: false` (only the 80% context-window warning is active).
  5. **Dirty-worktree rebase conflict bug (`worktree/commands_merge.go:67-76`):** When `stashed == true`, runs `git rebase --abort` at line 69 *before* `hasMergeConflicts(wtPath)` at line 72, clearing conflict state so it returns a generic error instead of `&MergeConflictError`.
  6. **Adopted sessions cannot be steered (`NoopController`), `sprites` is WIP (`.agents/skills/schedule/SKILL.md:83`), and bypassed CLI approvals leave non-git side effects unconstrained on local `process` runtime.**

---

## How It Expands Harness Lab's Tradeoff Map

1. **Hybrid LLM-scheduler + deterministic stage pipeline ([`09 · Composition`](../docs/lab.md#composition)):** Middle point between a fixed code DAG and a persistent LLM orchestrator—use an LLM for async planning (`mise.json` → `orders-next.json`) and failure recovery, while deterministic Go advances happy-path stages (`execute → quality → reflect`) and enforces merge locks with zero LLM turns between stages.
2. **Coarse-grained post-stage worktree merge gates vs. per-tool approvals ([`06 · Control`](../docs/guides/control.md)):** Disables per-call CLI approvals inside isolated git worktrees and moves human review to a single per-stage merge gate (`supervised` mode)—fitting reversible git-scoped coding tasks, while leaving non-git side effects unguarded unless paired with an OS/VM sandbox (`06e`).
3. **Deterministic bare-wikilink index + multi-timescale gardening ([`05 · Long sessions`](../docs/guides/long-sessions.md), [Phase 3](../field/customer-ops/PLAN.md)):** Keeps the `SessionStart` index strictly mechanical (`auto-index-brain.sh`, zero LLM prose), filters session learnings through structural enforcement first (`reflect`), and runs periodic pruning (`meditate`).
4. **Crash-safe external-process orchestration ([`06 · Recovery`](../docs/guides/recovery.md)):** Extends `06d`'s in-process effect journal to out-of-process CLI workers (PID adoption, `flock` + content-hashed `control.ndjson`), while illustrating how partial V1→V2 migrations leave tested primitives (`CanSchedule`, `ValidateEpoch`) unwired at integration seams.

---

## Related Repos, Papers & Tools Referenced

- **[`poteto/brainmaxxing`](brainmaxxing-harness.md)** — optional self-learning skill pack (`reflect`, `meditate`, `ruminate`).
- **[`anthropics/skills`](https://github.com/anthropics/skills)** (`skill-creator`) — vendored under `skills/skill-creator/`.
- **Sprites (`github.com/superfly/sprites-go`)**, **Claude Code & Codex CLIs**, and **Obsidian**.

## Moved from docs/sources.md (walls step 5)

- **Read with care (verified doc-vs-code gaps at `82d2921`):** `manual` mode's
  `CanSchedule`/`CanDispatch` and `ModeEpoch` (`ValidateEpoch`) are unit-tested
  in `internal/mode/` but never called by `loop/`; parallel stage `group`s are
  schema/doc-only (`PlanDispatches` runs at most one cook per order);
  `monitor/derive.go:112` hardcodes `Stuck: false`; dirty-worktree rebase failure
  runs `git rebase --abort` before `hasMergeConflicts` (`commands_merge.go:69-72`);
  `sprites` remote VMs are WIP, and bypassed CLI approvals leave non-git side
  effects unguarded on local `process` runtime.
