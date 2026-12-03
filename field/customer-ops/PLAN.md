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

## Open

- **The `cannot_answer` text has no run behind it** (found 2026-12-02). The
  task agents used the kit's `CANNOT_ANSWER_TOOL`. `agents.ts` cited `07g`
  and `09a` for it, and the README `07g`. Neither run tested this text: 07g
  measured its own copy (`lessons/07-evals/variants.ts`), and 09a measured
  lesson 09's (`lessons/09-composition/orchestrator.ts`). The kit's text
  already differed from 09a's when it moved into the kit (`b87ebc8`), and
  `94bb891` rewrote it for customer-ops ("ONLY when the customer's core
  question cannot be answered at all…", "Never call cannot_answer alongside
  other tools…"). That version's line (`db96cc829640`) doesn't mention the
  rewrite, and the log never edits an earlier line, so it's recorded here.
  Two ways to close it, which can be combined:
  - put 09a's text back in the kit behind a factory, and pass customer-ops'
    text from `agents.ts`. That makes a new version with its own line
    ([decided 2026-12-02](../../docs/ecosystem.md#changes-made-in-the-field)).
    *Done in version `6a08b441fe1a`:* the kit's `cannotAnswerTool`
    defaults to 09a's text, and `agents.ts` passes this harness's wording.
    The tool the agents see is byte-identical to before, and the citations
    now say the mechanism is 07g's and 09a's and the wording is this
    harness's own;
  - measure customer-ops' text against 09a's on the dev cases, in one sweep,
    so the text it uses has a run behind it. *Still open.*
