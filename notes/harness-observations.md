# Harness Engineering Notes: Observations, Tensions, and Blind Spots

*Recorded 2026-11-28 from reviewing `docs/guides/`, `docs/sources.md`, `docs/syllabus.md`, and `lessons/06-control/` (at commit `7506a8e`).*

## 1. What stands out in the findings so far

- **Empirical discipline (`docs/sources.md` → runs → `docs/guides/`)**: Outside claims—including Anthropic's own—are logged as hypotheses with explicit evidence types (*measured*, *described*, *secondhand*, *argued*) and only promoted to guides after local runs test them. Updating `docs/guides/recovery.md` when a follow-up showed replay's safety came from the call-ID key rather than the journal itself is a good example of separating *where a guarantee lives* from *what makes recovery cheap*.
- **"The model plans a turn, and the hooks judge a call" (`docs/guides/control.md`)**: Explains why parallel batching broke naive gating (`4 of 15` runs sent false refund emails alongside denied refunds, fixed by `afterDeny: "skip"`), why `after`-hooks and end-of-run `check()` repair rather than prevent, and why gating `bash` command strings fails in both directions (sandbox + diff or typed narrow tools work better).
- **"A record is a prompt when the model reads it, and data when code reads it" (`docs/guides/recovery.md`)**: Seeing the model read `"1 email sent"` in history and still send a duplicate `10 of 10` times—and misread prior emails `4 of 5` times—is clear evidence for enforcing invariants in code rather than prose.
- **Single source of truth for prose and gates (`lessons/06-control/settings.ts`)**: Generating system-prompt rules and `before`-hooks from one list prevents spec-vs-code drift while avoiding wasted turns and collateral skipped batches from colliding with hidden gates (`06f`).

## 2. Tensions to watch

1. **Prompt caching vs. context hygiene (`caching.md`, `long-sessions.md`)**
   - Caching requires a byte-identical, append-only prefix (`tools → system → messages`).
   - Clearing tool results (`05d`), compacting, or mutating shared prefix context breaks that prefix and triggers cache misses—while keeping everything hits Haiku's 100K-token 5× price tier (`05d`). Long sessions (Phase 2 `spygame`) will test where the crossover point actually sits.

2. **Cheap provider features vs. harness ownership (`long-sessions.md`, `memory.md`)**
   - Server compaction (`25%` cost vs. `27%` for a harness summary) and message threads (`6.6×` upload reduction) are convenient on Anthropic, but compaction's `encrypted_content` is opaque/untestable, threads silently expire 5 minutes after the last request, and neither survives swapping providers (`08`).

3. **Prose vs. Gates (`control.md`)**
   - Gates alone prevent violations by construction, but collisions trigger `afterDeny: "skip"` and discard valid batched work (`06f`: `0 of 5` notified the customer).
   - Prose alone helps the agent plan smoothly (`4 of 5`), but isn't a guarantee.
   - Generating both from one list works while the rule list is small; as rules grow, putting every gate's prose into the system prompt risks context bloat and instruction dilution.

4. **Sequential gating vs. read latency (`lessons/06-control/gated.ts`)**
   - Running tool calls one at a time is necessary for `afterDeny: "skip"` and sequential effect visibility, but it also serializes independent read-only calls (`list_tickets`, `get_ticket`), adding latency as exploration grows.

5. **Constrained schemas/tools vs. expressivity & invisible failures (`schemas.md`, `tool-design.md`)**
   - `strict` eliminates parse errors (`0` in 60 runs), but closed enums force guesses (`5 / 0 / 10`) and schema property ordering silently drops optional fields (`04e`)—an invisible constraint the model can't reason around, unlike a helpful error message.
   - Narrow tools make gating trivial (`close_ticket`), while `bash` makes prototyping fast (`06f` uncovered 2 of 3 rules for `$0.004/run`) at the cost of opaque command strings.

## 3. Blind spots not yet stress-tested

1. **Cooperative inputs and short horizons flatter soft rules**: Prompt rules held `30 of 30` (`06b`) and `15 of 15` (`06f`), and Haiku never tried to split a $180 refund (`06a`). Untrusted/adversarial inputs (`06g`) and long, multi-rule sessions (`07`, Phase 2/3) will test where soft rules actually fail.
2. **Single-model ("Haiku 5.5") conclusions**: All current guide numbers come from Haiku 5.5 (`3–5` runs per cell). Behaviors like not routing around refusals, adapting to helpful errors, and re-fetching dropped tool results after compaction need retesting across models (`08`).
3. **Silent guardrail wins mask rotting context (`06c`)**: When a rule beat a stale sentence, it won silently (`0 of 21` runs reported the contradiction). Without contradiction detection or contract checks (`emailPromiseProblems`), stale docs and memory entries can linger unseen.
4. **Small-N variance on probabilistic defenses**: Batches of `3–5` runs reveal directional costs and deterministic failures, not the difference between a `95%` and `75%` defense—critical for `06g`'s `prompt`/`judge` guards and `07`'s `pass^k` measurements.
5. **External systems without idempotency keys (`recovery.md`)**: `06d` relies on intent keys and outbox deduping (`10/10`, `15/15`). Real external APIs (and arbitrary shell commands) often lack idempotency keys, meaning `intent` without `done` requires a real reconciliation or human-escalation path.
6. **Unbounded state drift (`05e`, `06e`)**: The memory tool appended unrequested progress logs in `2 of 3` runs (`05e`), and real `bash` lost `cd` state across turns (`06e`). Long-running harnesses need explicit bounds or state resets in code.

## 4. Comparison: `stablyai/orca` & `NVIDIA/auto-ontology`

Both projects illustrate specialized harness layers tuned to a specific bottleneck rather than general-purpose solutions:

- **[`stablyai/orca`](https://github.com/stablyai/orca)** (outer orchestration UI for parallel coding agents):
  - **Bet**: Isolating parallel coding CLIs via one Git worktree per agent avoids file conflicts while keeping a human reviewer in the loop.
  - **Gap vs. Harness Lab**: Operates above the agent loop rather than inside it (tools, context, recovery, evals). Worktree isolation protects local files, not external side effects (emails, refunds, DB writes in `06a`/`06d`), and assumes human review. Relevant to `09 · Composition` when comparing filesystem isolation against single-writer shared state.

- **[`NVIDIA/auto-ontology`](https://github.com/NVIDIA/auto-ontology)** (enterprise Text-to-SQL semantic layer over `pgvector` + knowledge graph + MCP):
  - **Bet**: Large, ambiguous schemas don't fit in a prompt glossary, so infer entity types/synonyms/definitions into a graph exposed via MCP with query provenance.
  - **Tradeoffs predicted by `05a` & `06c`**:
    1. *Plain-English trap (`05a`)*: Models look up unfamiliar codes (`AC-7731`), but skip lookup tools on plain-English words (*"timing out"*, *"revenue"*, *"active customer"*), unless the harness forces metric resolution.
    2. *Stale-context risk (`06c`)*: Auto-inferred ontology entries can silently rot if they drift from live schemas without contract tests.
  - **Takeaway**: Cached prompt glossaries + forgiving tools stay much cheaper and simpler for small/medium domains; semantic/graph lookup only earns its infrastructure cost once schema size and metric ambiguity outgrow the cached prompt.
