# `poteto/brainmaxxing`: First-Hand Harness Analysis

- **Repository:** [`poteto/brainmaxxing`](https://github.com/poteto/brainmaxxing) ("Stupid simple persistent memory for Claude Code")
- **Pinned commit:** `ec4d8e43dee639d6f5d94aed3ca16af7b298ecfc` (`ec4d8e4`, committed `2026-02-27`, `docs: add plan and review to mermaid diagram`)
- **Read first-hand:** `2026-11-30` (all 35 text files: `README.md`, `CLAUDE.md`, `.claude/settings.json`, `.claude/hooks/*.sh`, all 6 skills + 3 helper scripts under `.agents/skills/`, `brain/index.md`, `brain/principles.md`, and all 16 files under `brain/principles/*.md`)
- **Evidence kind:** *described* (outside, Lauren Tan / `@poteto`; working Claude Code skill/hook/script bundle and starter vault; zero automated tests or empirical measurements)

## Tradeoffs Summary (Through the Lens of Harness Lab)

| Design Choice | What It Buys | What It Costs / Open Tension | Related Lesson |
|---|---|---|---|
| **Human-browsable Obsidian Markdown vault (`brain/`) with `[[wikilinks]]` + bare index injected at `SessionStart`** (`CLAUDE.md:3-8`, `.claude/hooks/inject-brain.sh:4-10`) | Zero database/MCP infrastructure; humans can inspect and edit agent memory directly in Obsidian; startup context pays only for bare links (`brain/index.md`) instead of full note bodies. | Bare wikilinks carry no one-line descriptions (`auto-index-brain.sh:4`), so agents rely on slug quality to decide which files to open; as the vault grows, even a flat index can bloat session start. | [`05 · Long sessions`](../docs/guides/long-sessions.md) (`05e`), [Phase 2](../docs/syllabus.md#phase-2-spygame-player) |
| **Three-cadence learning loop: `/reflect` (session), `/ruminate` (archive), `/meditate` (audit & prune)** (`README.md:7,28-32`) | Separates capture (cheap, frequent) from historical mining (batch parallel subagents) and vault gardening (staleness, orphan, and redundancy cleanup + principle distillation + skill auditing). | Relies on human-triggered slash invocations rather than automatic post-session runs; `/ruminate` spawns 2–10 parallel `opus` agents (`ruminate/SKILL.md:34,38`), which is token-heavy. | [`05 · Long sessions`](../docs/guides/long-sessions.md) (`05e`), [`06 · Control`](../docs/guides/control.md) (`06c`), [Phase 3](../docs/syllabus.md#phase-3-customer-ops-orchestrator) |
| **Deterministic snapshot script (`snapshot.sh`) + read-only Auditor/Reviewer subagents for `/meditate`** (`meditate/SKILL.md:14-39`, `meditate/references/agents.md:3,19`) | Isolates full-vault reads out of the main context window; concatenating all `.md` files into `/tmp/brain-snapshot.md` avoids N per-file tool calls; early-exit gate skips Reviewer if Auditor finds `< 3` actionable items (`meditate/SKILL.md:29`). | Single concatenated snapshot does not scale past one context window; unlike [`claude-memory-bridge`](../docs/sources.md#alexey-fateev-claude-memory-bridge), there is no deterministic code pre-scan for broken wikilinks/orphans/paths and no automatic backup before applying edits. | [`05 · Context`](../docs/guides/long-sessions.md), [`06 · Control`](../docs/guides/control.md), [`09 · Composition`](../docs/syllabus.md#09--composition) |
| **Aggressive pruning bar + direct apply with git-diff human review** (`meditate/SKILL.md:10,50`, `ruminate/SKILL.md:65`) | Fights memory bloat and stale-note context poisoning ("A lean, precise brain outperforms a comprehensive but bloated one", `meditate/SKILL.md:10`); avoids interactive approval fatigue by applying directly and relying on git diff (`never-block-on-the-human.md:11`). | Higher risk of deleting rare-but-critical facts compared to conservative rules ("when in doubt, keep it" in `claude-memory-bridge`); `/ruminate` contradicts `/meditate`'s apply-first flow by gating on user approval before writing (`ruminate/SKILL.md:73`). | [`05 · Long sessions`](../docs/guides/long-sessions.md), [`06 · Control`](../docs/guides/control.md) (`06f`), [Phase 3](../docs/syllabus.md#phase-3-customer-ops-orchestrator) |
| **Routing hierarchy favoring structural enforcement over prose notes** (`reflect/SKILL.md:32-47`, `brain/principles/encode-lessons-in-structure.md:3-18`) | Actively pushes recurring fixes out of `brain/` and `CLAUDE.md` into lint rules, scripts, metadata flags, or runtime checks, and routes skill friction directly into `.agents/skills/<skill>/`. | Enforcement of the routing rule itself is prose; `/meditate` applies brain/skill edits directly without running evals before modifying skills (no regression gate on skill self-edits). | [`06 · Control`](../docs/guides/control.md) (`06b`), [`07 · Evals`](../docs/guides/evals.md), [Phase 3](../docs/syllabus.md#phase-3-customer-ops-orchestrator) |
| **Deterministic `PostToolUse` hook to rebuild `brain/index.md`** (`.claude/settings.json:14-24`, `.claude/hooks/auto-index-brain.sh:1-60`) | Moves index maintenance from soft agent compliance to deterministic shell code; exits fast when on-disk files match indexed wikilinks. | Has three concrete implementation bugs in commit `ec4d8e4` (matcher syntax, `plans/index.md` exclusion, and `principles.md` double-emission), and collides with skills that still instruct manual `brain/index.md` edits. | [`06 · Control`](../docs/guides/control.md) |
| **Fresh-read principle grounding for `/plan` and `/review`** (`plan/SKILL.md:28-32`, `review/SKILL.md:14-18`) | Forces agents to re-read `brain/principles.md` and every linked principle file fresh (`Do NOT use memorized principle content`) before planning or reviewing. | Adds 16+ file reads upfront on every `/plan` or `/review` invocation, trading token/turn overhead for fidelity to current principles. | [`05 · Context`](../docs/guides/long-sessions.md), [`06 · Control`](../docs/guides/control.md) (`06c`) |

---

## Architecture & Concrete Mechanisms

### 1. Vault Structure & Hooks
- **Vault layout (`brain/SKILL.md:24-31,45-62`):** `brain/index.md` (bare wikilink index), `brain/principles.md` + 16 starter principles (`brain/principles/*.md`), `brain/codebase/`, `brain/plans/`. Applies a **Durability Test** (`"Would I include this in a prompt for a different task?"`) to route knowledge across `brain/`, plan docs, skill edits, or todos.
- **Hooks (`.claude/settings.json:1-26`):** `SessionStart` (`startup|resume`) runs `inject-brain.sh` (`cat brain/index.md`); `PostToolUse` (`matcher: "brain/"`) invokes `auto-index-brain.sh` to diff on-disk `.md` files against `[[...]]` links.

### 2. Three-Skill Learning & Gardening Loop
- **`/reflect` (`.agents/skills/reflect/SKILL.md:32-47`):** Runs a structural enforcement check first (*"Before routing a learning to `brain/`, ask: can this be a lint rule, script, metadata flag, or runtime check? If yes, encode it structurally and skip the brain note."*), then routes remaining items to `brain/`, `.agents/skills/`, or todos.
- **`/ruminate` (`.agents/skills/ruminate/SKILL.md`, `scripts/extract-conversations.py`):** Batches `~/.claude/projects/` JSONL logs into 2–10 parallel `opus` subagents via `TeamCreate`, filters aggressively (`"Discard aggressively. It's better to present 3 high-signal findings than 9 that include noise"`, `line 65`), quotes the user's exact words, and writes only user-approved changes (`line 73`).
- **`/meditate` (`.agents/skills/meditate/SKILL.md`, `references/agents.md`, `scripts/snapshot.sh`):** Snapshots `brain/` and `.agents/skills/` into `/tmp/` files, runs a read-only **Auditor** subagent that cross-checks `brain/`, `CLAUDE.md`, and Claude Code's `MEMORY.md` against the live codebase, early-exits if `< 3` actionable items (`line 29`), then runs a read-only **Reviewer** subagent (synthesis, principle distillation requiring `2+` evidence notes, and skill description bloat audit) and applies edits directly (`line 50`).
- **Execution skills (`/plan`, `/review`):** Fresh-read all 16 principles; `/review` adapts to `BIG CHANGE` (50+ lines / 3+ files → parallel `Explore` subagents) vs. `SMALL CHANGE` (main context) and issues `Accept` / `Accept with notes` / `Revise` without editing code.

---

## Tests, Benchmarks & Verified Limitations

- **Zero tests or evaluations:** No unit tests for shell/Python scripts and no recall/pruning measurements.
- **Verified hook & script bugs (commit `ec4d8e4`):**
  1. **`PostToolUse` matcher mismatch (`.claude/settings.json:15`):** `"matcher": "brain/"` matches tool names (e.g., `Write|Edit`) in Claude Code's hook schema, not file path arguments—so `auto-index-brain.sh` won't fire on standard edit tools.
  2. **`auto-index-brain.sh` drops `plans/index.md` and double-emits `principles`:** Line 18 excludes all `index.md` files (`! -name "index.md"`), dropping `[[plans/index]]`; line 45 matches `principles` under `## Principles` and line 54 (`grep -v '/'`) emits `principles` again under `## Other`, breaking the `[ "$disk" = "$indexed" ]` fast-path at line 26.
  3. **`extract-conversations.py` drops tool blocks and short corrections:** Lines 50–52 keep only `type == "text"` (ignoring `tool_use`/`tool_result` errors), line 56 drops messages `<= 10` chars (filtering terse corrections like `"no, stop"` or `"revert"`), and lines 63/65 truncate `[USER]` at 3,000 chars and `[ASSISTANT]` at 800 chars.
- **Internal skill contradictions:** `plan/SKILL.md:150` forbids editing `brain/index.md` manually while `brain/`, `reflect/`, `meditate/`, and `ruminate/` instruct manual edits; `meditate/SKILL.md:59` says *"Merge principles"* while `meditate/references/agents.md:48` says *"Do NOT propose merging principles"*.
- **No backup, write lock, or eval gate** before `/meditate` deletes notes or edits `.agents/skills/`.

---

## How It Expands Harness Lab's Tradeoff Map

1. **Aggressive LLM-audited pruning vs. conservative code-first consolidation ([`05 · Long sessions`](../docs/guides/long-sessions.md), [`06 · Control`](../docs/guides/control.md), [Phase 3](../docs/syllabus.md#phase-3-customer-ops-orchestrator)):** Direct counterpoint to [`claude-memory-bridge`](../docs/sources.md#alexey-fateev-claude-memory-bridge) (10 ms code pre-scan + backup/restore + `"when in doubt, keep it"`). `brainmaxxing`'s Auditor cross-checks three overlapping stores (`brain/`, `CLAUDE.md`, `MEMORY.md`) against live code and prunes aggressively—fighting `06c` stale-note poisoning at the cost of higher false-deletion risk and LLM tokens.
2. **Three-cadence self-improvement taxonomy ([Phase 3](../docs/syllabus.md#phase-3-customer-ops-orchestrator)):** Separates in-session capture (`/reflect`), batch transcript mining (`/ruminate`), and periodic audit/distillation (`/meditate`) with a structural-enforcement-first routing ladder, trading away Phase 3's eval gate on skill edits for speed.
3. **Adaptive delegation threshold ([`09 · Composition`](../docs/syllabus.md#09--composition)):** `/review`'s explicit `BIG CHANGE` vs. `SMALL CHANGE` threshold (`review/SKILL.md:24-32`) articulates when *not* to delegate because subagent overhead exceeds reading a few files directly.

---

## Related Repos, Papers & Tools Referenced

- **Obsidian** (`brain/` vault & `[[wikilinks]]`), **Claude Code** hooks/subagents/TeamCreate/auto-memory.
- External skills referenced (not bundled): `find-skills` (`plan/SKILL.md:60`) and `skill-creator` (`plan/SKILL.md:115`).
- Integrated as the self-learning skill pack inside [`poteto/noodle`](noodle-harness.md).
