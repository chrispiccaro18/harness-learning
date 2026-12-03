# Field harness: spygame player

The plan for a field harness ([ecosystem.md](../../docs/ecosystem.md)). It moved
here from the syllabus's Phase 2 on 2026-12-01. Threads (thread 2 and so on)
are in [ecosystem.md](../../docs/ecosystem.md#threads).

**Status (2026-12-01):** the harness, a Player and an LLM Monitor that tags
findings, is in this folder, with what its runs found in its
[README](README.md). The game's bridges, three surfaces and tools are the
domain, in [`envs/spygame/`](../../envs/spygame/README.md). Steps 1 and 2
below are built, the Monitor's tags are a start on step 5, and
[DECISIONS.md](DECISIONS.md) maps its choices and gaps against the lab's guides
(built 2026-12-03). It has no `versions.jsonl` change log or trace-derived
counters yet (Stage 1).

A harness that plays PATH//HACK (`~/projects/love/spygame`) like a person and reports design, balance and bug findings that future agents building the game can use. The game already has a headless step harness, a seeded RNG, a debug script language and the Auto Hacker bot (`game/tests/bot_run.lua`).

The player is a **verification agent**: it runs the game itself, so neither you nor the agents building the game have to play it to check their work.

1. **Bridge.** Drive the LÖVE game from Node: a process that speaks JSON lines over stdin/stdout, built on the step harness. Decide what the protocol owns.
2. **Senses and hands.** Design what the player sees and does (04). What a person sees on screen, not the internal state. Narrow actions, or the debug script language as one general tool? *(from sources)* Decide whether hidden-state masking lives in the bridge or the client: `balatrobot` exposes face-down cards with `state.hidden = true`, which let `BalatroLLM`'s pack-opening template leak them while `Evalatro` masked them in its summarizer.
3. **A feature map.** A machine-readable map of the game's screens, actions and debug commands. The player reads it to reach any state on purpose, and so can the agents that build the game. Bugs then become reproducible: "this happens on screen X after action Y". *(from sources)* Compare Anthropic's JSON feature list (where agents may only flip `passes`, enforced by a check) against `poteto/verification-skill-example`'s scoped Markdown behavior map (uniform 4-H2 per-screen files + `multi-surface-journeys.md` + `Gotchas` + structured skip reporting when a path is blocked), with a small linter to keep the index and file schema from drifting.
4. **A whole game.** Resume across crashes and context limits (01-resume's session log graduates into `kit/`). Context management (05). *(from sources)* Compare compaction in stages by age (recent turns whole, old ones collapsed), keyed `set`/`delete` delta-patch compaction with deterministic code guards (`omp-statecompact`) on mutable values that change and revert, stateless per-move state + bounded `notes` (`Evalatro`) or last-10 actions (`BalatroLLM`), `LabyrinthBench`'s per-turn wipe (`W+R+M`) vs. ordered commit→outcome ledger (`W+R+M+K`) vs. conditional failure pad (`W+R+M+P`), a plan the agent keeps rewriting so its goals stay at the end of the context (Manus's `todo.md`), **full context resets + structured handoff** (and negotiated testable contracts) vs. in-place compaction (`Anthropic` long-running apps), **proactive phase-boundary compaction** at 40–60% utilization (`HumanLayer` Research → Plan → Implement), **fresh-context outer-loop restarts** over disk specs + disposable `@fix_plan.md` + test-intent docstrings (`Huntley` Ralph loop, `LangChain` exit-hook restarts, `VS Code` stop hooks), and **head+tail tool-output truncation with full filesystem spill** (`LangChain`, alongside `opencode`'s 50KB spill).
5. **Findings.** A schema for findings, deduplication across runs, and a store that future agents read (04's triage, scaled up). What persists: findings and the traces that support them. What doesn't: the player's chatter. *(from sources)* Tiered memory: an index that's always loaded, topic files on demand, and raw runs that are searched. At what size does an always-loaded index stop paying for itself?
6. **From findings to checks.** A finding that can be checked automatically becomes a test in the game's repo, so it stays fixed (thread 2). The player does the prototyping and the test suite does the guarding (thread 3).
7. **Is it a good player?** Compare it with the Auto Hacker policies over many seeds (07). Several personas (cautious, greedy, new player) via composition (09). *(from sources)* Try personas as full-stack data folders (`BalatroLLM` customizes strategy prose, inline state alerts, and tool descriptions per persona) and pair them with fake-model loop tests (`03`) so template/loop drift cannot slip past isolated golden tests.

Templates this harness is the second build of (see
[CANDIDATES.md](../../templates/CANDIDATES.md)): the resumable environment
agent, and the context-managed agent for long sessions.
