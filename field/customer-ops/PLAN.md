# Field harness: customer-ops orchestrator

The plan for a field harness ([ecosystem.md](../../docs/ecosystem.md)). It moved
here from the syllabus's Phase 3 on 2026-12-01. Threads (thread 4 and so on)
are in [ecosystem.md](../../docs/ecosystem.md#threads).

**Status (2026-12-01):** all five steps below run end to end in this
folder ([README](README.md)), on the domain in `envs/customer-ops/`, graded by `evals/customer-ops.jsonl` (11 dev
cases, 5 held out and not yet run). It passed 11/11 dev cases at one run each
on Haiku 5.5. Slice 1 of five comparison slices is done (step 1's knowledge
designs; results in [lab.md](../../docs/lab.md#vocabulary)). Slices 2–5 are listed in
the harness's README. Every trace carries its version, and
[versions.jsonl](versions.jsonl) logs each one, and [DECISIONS.md](DECISIONS.md)
maps each layer's choices against the guides' tested envelopes (built 2026-12-03).
What's not built yet: counters derived from traces, committed reviewer patches,
and an automated path for harness findings to reach the lab's queue.

**Data:** toy data shaped like real data, with the privacy boundary built as
if it were real: counters derived locally, and only a summary leaves the
harness (decided 2026-12-01). Revisit when a job or project brings real data.

A toy version of the multi-layer harness from the interview sketch.

1. **Knowledge layer.** Per-customer files, plus a shared glossary that customers, agents and staff all use. *(from sources)* These are scopes, like Claude Code's org, user and directory instruction files. Decide what happens when two scopes disagree. For permission rules, Gemini CLI lets the first match win and opencode the last. For instruction files, opencode has no rule at all: it joins every AGENTS.md up the tree and leaves the conflict to the model. So decide, for each scope, whether it's a rule the harness settles or text the model reads. Also compare in-prompt glossaries (`05a`) against `NVIDIA/auto-ontology`'s zero-schema start + hard `retrieve`-before-use gate (and curated MCP surface without raw-table escape hatches) plus one-shot soft-retry hard guardrails (`fanout`/`empty_result`) for checks with legitimate false positives, `openwiki`'s anchor-hashed `repo://path#Lx-Ly` Claims sidecars + anti-preload ephemeral FTS5 retrieval for stale-doc gardening (`06c`), and `langmem`'s hot-path vs. debounced background reflection + Trustcall JSON-patch consolidation (`05e`).
2. **Task agents.** Sales handoff, bug and friction reports, workflow suggestions from usage. Each one is a small 04-style tool surface onto the knowledge layer. They're production-side agents: customer-facing, gated (06), and judged by checks. Every one of them reads untrusted customer text, so 06g's findings apply.
3. **Orchestrator.** Assigns work, monitors results, and records what worked (09).
4. **Self-improvement.** Every correction a human makes to an agent's output is logged. The reviewer looks for corrections that repeat and proposes a rule for each: a check, a tool, or a prompt change, in that order of preference (thread 4). It scores each proposal with 07's evals, and a human approves it (06). *(from sources)* Compare Böckeler's bounded threshold ratchets and hook/tool-enforced sensor sidecars (since polling via `AGENTS.md` proved unreliable) and VS Code's PR-triggered containerized evals (`evald`) against HumanLayer's upstream human review of compacted research/plan artifacts before execution.
5. **Glossary upkeep.** New terms proposed from conversations, and conflicts flagged instead of overwritten. *(from sources)* OpenAI runs a recurring "doc-gardening" agent that finds docs which no longer match the code and opens fix-up PRs, with linters checking the docs' structure. Compare that with `poteto/brainmaxxing`'s three-cadence loop (`/reflect` → `/ruminate` → `/meditate`, aggressive LLM-audited pruning across `brain/`, `CLAUDE.md`, and `MEMORY.md` + bare-wikilink index), `claude-memory-bridge`'s conservative code-first consolidation, and `Agent READMEs` (`arXiv:2511.12884v2`)'s proposals for CI drift-checking context files against live manifests (`package.json`/`Makefile`) and task-scoped semantic section retrieval (trading `05b` cache prefix stability for smaller, higher-signal prompts).

Step 4 is the [ecosystem loop](../../docs/ecosystem.md) inside one harness. Whatever
its reviewer turns out to need is a candidate mechanism for the loop. The
built reviewer (`reviewer.ts`) already has three: each proposal carries the
incident it came from, proposals are ordered check > tool > prompt, and a
counter records how many times the held-out cases were looked at.

Templates this harness is the second build of (see
[CANDIDATES.md](../../templates/CANDIDATES.md)): the gated agent (its task
agents) and the orchestrator. Lesson items it also takes on: routing way-out
reports to a person ([lab](../../docs/lab.md#schemas-and-answers)), and a shared
glossary ([lab](../../docs/lab.md#vocabulary)).

## Closed

- **The `cannot_answer` text now has a sweep behind it** (found 2026-12-02,
  measured 2026-12-03 in [`q-004`](runs/q-004.md)). Version `6a08b441fe1a` put
  `09a`'s text back in `kit/anthropic/subagent.ts` behind `cannotAnswerTool` and
  passed `customer-ops`'s wording from `agents.ts`. `q-004` (`180` Haiku 5.5
  runs, `n = 10`/scenario on `b586fe560279`) compared `agents.ts`'s
  `strict-prose` (`58/60`) against `09a`'s `kit-09a` (`53/60`) and a sole-call
  `stopWhen` guard (`kit-09a+co-call-guard`, `59/60`): neither wording
  suppressed true declines (`20/20`), and all `15/15` false declines were
  co-batched `[draft_customer_reply, cannot_answer]` turns aborted by
  unconditional `stopWhen` (`5/6` recovered by the sole-call code guard).

## Open

- **Upgrade `stopWhen` to sole-call `cannot_answer` halting** (from
  [`q-004`](runs/q-004.md) and [`q-005`](runs/q-005.md)): `agents.ts` still uses
  `runSubagent`'s unconditional `stopWhen`, which dropped valid co-batched
  `draft_customer_reply` calls on `"Not applicable"` `cannot_answer` blocks
  (`2/10` on `ca-03` in `q-004`, `1/60` on `ks-01` in `q-005`). Applying the
  sole-call `stopWhen` guard in a logged `lab-upgrade` version closes that leak.
