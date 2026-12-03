# `alesha-pro/omp-statecompact` (StateCompact): First-Hand Harness Analysis

- **Repository:** [`alesha-pro/omp-statecompact`](https://github.com/alesha-pro/omp-statecompact) (v0.4.1, TypeScript / Bun >= 1.3.14, MIT) — compaction extension for [`can1357/oh-my-pi`](https://github.com/can1357/oh-my-pi) (OMP 17.2.11)
- **Pinned commit:** `26ea2c83e435865516a4a9766b7d233efde7a3d3` (`26ea2c8`, committed `2026-08-09`)
- **Read first-hand:** `2026-11-30` (complete read of all 1,787 LOC `src/`, `README.md`, `BENCHMARKS.md`, `.gitignore`, and 69 offline tests in `test/`)
- **Evidence kind:** *described* (from code & tests) + *measured* (outside; single-run cloud benchmarks in `BENCHMARKS.md`, with `benchmark/` gitignored and unpublished)

## Tradeoffs Summary (Through the Lens of Harness Lab)

| Design Choice | What It Buys | What It Costs / Open Tension | Related Lesson |
|---|---|---|---|
| **Keyed 8-section canonical state + `set`/`delete` delta patches** instead of prose rewrite (`src/types.ts:1-61`, `src/extractor.txt`) | Eliminates "old value + new value" coexistence on mutable state (`A -> B -> A` leaves one value); shrinks compacted context (~2.7k chars vs. ~10.2k for CC Compact in `BENCHMARKS.md:76-77`); enables cheap small-model reducers (~2–8s vs. ~16–117s native). | Requires an open-ended dotted-key vocabulary invented by the reducer, risking duplicate keys across sections (`constraints.x` vs. `facts.x`) or naming drift; slightly weaker on open-ended semantic probes in the 0.4.0 matrix (75/78 vs. 77/78 native, `BENCHMARKS.md:259`). | [`05 · Long sessions`](../docs/guides/long-sessions.md) (`05d`, `05e`) |
| **Deterministic validation & reconciliation layer in code** (`src/state.ts`, 1,086 LOC) treating reducer output as untrusted data | Hard guardrails against silent state loss: rejects unsubstantiated deletions, mass-deletion collapses (`>= max(8, 50%)`), cross-section primitive conflicts, and goals quoting superseded values; deterministically merges OMP `fileOps` (`files.read`, `files.modified`). | Heavy heuristic regex surface (`DELETE_CUE_RE`, `TEST_RUN_OUTCOME_RE`, `CODE_EVIDENCE_RE`, `NON_AUTHORITATIVE_RE`) that required multiple bug-fix cycles when quotes/code leaked into state (`BENCHMARKS.md:109-116,184-192`). Sensitive to transcript formatting and English phrasing. | [`06 · Control`](../docs/guides/control.md) (`06b`, `06g`) |
| **User + tool-result only authority for evidence & deletions** (`src/index.ts:185-187`, `src/state.ts:385,503-506`) | Prevents assistant speculation, plans, thinking blocks, or `old_string` tool-call arguments from closing tasks or deleting live facts; strips `thinking` blocks before sending transcript to reducer (`src/index.ts:176-180`). | Legitimate completion or decision facts stated only in assistant prose (without a confirming user message or tool result) cannot serve as deletion evidence until echoed by a user/tool result. | [`06 · Control`](../docs/guides/control.md) (`06g`) |
| **One bounded retry-with-error + silent host fallback** (`src/reducer.ts:33-60`, `src/index.ts:326-336`) | Never blocks or crashes a session: on config error, missing credential, budget overflow, timeout (`25s` default < OMP's fixed `30s` hook cap), or 2nd validation failure, returns `undefined` so native OMP compaction runs; next compaction bridges the native summary via `<fallback_summary_after_canonical_state>` (`src/index.ts:61-63,88-101`). | Fallback bridging relies on regex-extracting `section.key=value` assignments from native prose (`src/state.ts:531-602`), catching only explicitly formatted assignments; a reducer repeating the same slip on retry still drops one cycle to native (`BENCHMARKS.md:248-252`). | [`04 · Tool design`](../docs/guides/tool-design.md) (`04b`), [`06 · Recovery`](../docs/guides/recovery.md) |
| **Permissive normalization of known small-model schema slips** (`src/state.ts:209-320`) | Avoids wasting retries on harmless formatting slips: extracts JSON from thinking/markdown fences, hoists `continuationSummary` placed inside `set`/`operations`, unwraps nested `set.delete`, splits aggregate `facts.tests` objects into `tests.*`, and resolves redundant same-key `set`+`delete` in favor of `set`. | Blurs strict schema contract: `assertPatchSafe`'s `set`+`delete` conflict check (`src/state.ts:782-787`) is partially pre-empted by `parseStatePatch` filtering out redundant deletes (`src/state.ts:312-319`). | [`04 · Schemas`](../docs/guides/schemas.md) |
| **Pre-reducer regex secret redaction on *both* transcript and persisted state** (`src/redact.ts`, `src/index.ts:69-78`) | Reduces credential leakage when routing transcripts to a cheaper external reducer (e.g., OpenRouter Qwen Flash); re-redacting `existing_canonical_state` stops a one-time regex miss from leaking on every later compaction (`src/index.ts:69-72`). | Regex-only (9 patterns in `src/redact.ts:1-11`); README explicitly warns *"Regex redaction cannot cover every secret format, so do not choose a reducer provider that must not receive the session"* (`README.md:182-183`). | [`06 · Control`](../docs/guides/control.md) (`06g`), [`08 · Providers`](../docs/lab.md#providers) |
| **Host-embedded persistence in OMP `preserveData`** (`src/index.ts:323`) | Zero external DB or log files; state travels with session branches automatically and survives fallback compactions via `findLatestPayload()` (`src/state.ts:1078-1086`). | Tightly coupled to OMP's `session_before_compact` hook and `preserveData` API; `timeoutMs` is hard-capped at `29_000` ms (`src/config.ts:80`) because OMP 17.2.11 enforces a fixed 30s extension-handler timeout (`BENCHMARKS.md:138`). | [`05 · Long sessions`](../docs/guides/long-sessions.md) |

---

## Architecture & Concrete Mechanisms

### 1. Codebase Footprint (1,787 LOC `src/` + 1,198 LOC `test/`)
- `src/types.ts` (93 LOC): 8 fixed `STATE_SECTIONS` (`goals`, `constraints`, `facts`, `decisions`, `workspace`, `tests`, `tasks`, `blockers`), `CanonicalState`, `StatePatch`, `StateCompactConfig`.
- `src/extractor.txt` (76 LOC): Reducer system prompt with JSON example and **27 numbered rules** (*"Your job is not to retell the conversation"*, *"Never keep both an old value and its replacement. For A -> B -> A, the final value is A"*, *"Omission preserves existing state; deletion requires explicit evidence"*).
- `src/config.ts` (89 LOC): Strict `.omp/statecompact.json` loader rejecting unknown keys (`69-70`) and clamping numeric bounds (`timeoutMs` in `[1_000, 29_000]`, default `25_000`; `disableReasoning: true`; `maxOutputTokens: 4096`; `maxInputFraction: 0.92`; `maxOperations: 256`).
- `src/redact.ts` (15 LOC): 9 regex patterns (PEM keys, `sk-` keys, GitHub/GitLab/HF/npm/Slack tokens, AWS `AKIA`, `Bearer`, `key/token/password/secret/authorization[:=]`, credentialed URLs).
- `src/reducer.ts` (63 LOC): `runReducerWithRepair()` — up to 2 attempts; on validation failure, appends `<rejected_patch>` + exact error + schema reminder (`29-31`).
- `src/index.ts` (365 LOC) & `src/state.ts` (1,086 LOC): Hook registration, parsing, 5 reconcilers, 5 safety guards, `applyPatch`, `mergeFileHistory`, and deterministic Markdown rendering.

### 2. Compaction Pipeline (`src/index.ts:124-340`, `src/state.ts`)
1. **Input preparation (`index.ts:167-212`):** Strips all `thinking` blocks (`176-180`), serializes `transcript` (all roles) and `evidenceTranscript` (`role !== "assistant"`, `185-187`), passes `<existing_canonical_state>`, optional `<fallback_summary_after_canonical_state>`, `<operator_focus>`, and `<new_transcript>` through `redactSecrets()` (`61-79`), and verifies token budget before calling `complete(model, ...)` at `temperature: 0` (`225-257`).
2. **Parse & 5 deterministic reconcilers (`state.ts:191-748`):** `parseStatePatch` normalizes small-model JSON slips; `reconcileFallbackAssignments` recovers explicit `section.key=value` lines from bridged native summaries; `reconcileSpecificTestEvidence` protects tracker-ID test entries from generic `"passing"` overwrites; `reconcileExplicitVerificationEvidence` extracts authoritative test-runner outcomes with **last-run-wins per runner stream** (`cargo test`, `bun test`, `pytest`); `reconcileExplicitCompletionEvidence` captures completion prose; `reconcileExplicitClosures` emits `delete` ops for `tasks`/`blockers` with explicit closure evidence.
3. **Deterministic safety gate (`assertPatchSafe()`, `state.ts:780-930`):**
   - Rejects same-key `set` + `delete` conflicts (`782-787`).
   - Requires explicit deletion evidence in authoritative user/tool-result blocks within a 3-sentence backward window naming the key, prior value, or >=50% token coverage (`499-529,788-794`).
   - Requires bridged fallback assignments to be preserved unless superseded (`759-778,795-802`).
   - **Mass-deletion guard (`804-829`):** When `previousItems >= 8`, rejects if `deletes >= max(8, ceil(previousItems * 0.5))` and (`sets * 2 < deletes` or `projected.size < ceil(previousItems * 0.5)`).
   - **Superseded-value-in-goal guard (`872-911`):** Rejects if a dropped `>= 5`-char alphabetic token from `constraints`/`facts`/`workspace` is still quoted inside `goals.*`.
   - **Cross-section primitive conflict guard (`840-865,913-929`):** Across `constraints`/`facts`/`workspace`/`tests`, rejects if a touched key has two different primitive values in two sections.
4. **Apply & render (`state.ts:334-368,937-1024`):** Updates items + bounded `tombstones`, merges OMP `fileOps` into `workspace.files.read`/`modified`, and renders deterministic Markdown with explicit `— rejected` suffixes on `decisions.*.rejected` (`977-990`).

---

## Tests, Benchmarks & Verified Limitations

- **Unit tests:** **69 offline deterministic tests** (`test/config.test.ts`: 3, `redact.test.ts`: 1, `reducer.test.ts`: 4, `state.test.ts`: 61) plus `scripts/verify-package.ts`.
- **Benchmarks (`BENCHMARKS.md`) & caveats:**
  - Single cloud runs only (`BENCHMARKS.md:5-6`); `benchmark/` is excluded by `.gitignore:6` and `package.json:37`, so fixtures and harness scripts are unpublished.
  - *Mutable-value tournament (34 values, 3 compactions, Qwen 3.6):* StateCompact 34/34 current, 0/199 stale, 2,683 chars vs. CC Compact 34/34, 0/199 stale, 10,211 chars vs. Native OMP 0/34 (`74-79`); on DeepSeek rerun, Native OMP also got 34/34, 0 stale in 6,809 chars (`162-165`).
  - *0.4.0 semantic continuation matrix:* Critical fields tied 48/48; probe fields **75/78 (StateCompact) vs. 77/78 (Native OMP)**; latency 2.2–7.8s vs. 16.4–117.1s (`258-263`).
  - *LLM-judge failure case:* Slipstream 0.1.7 retained 0/34 current values and 11/68 stale values while its own internal LLM judge scored the summary 10/10 (`143-146`).
- **Verified code limitations:**
  1. **English + OMP-format-dependent heuristics:** `DELETE_CUE_RE`, `NON_AUTHORITATIVE_RE`, `TEST_RUN_OUTCOME_RE`, and `CODE_EVIDENCE_RE` (`state.ts:19-36,392-395`) assume English and OMP's `[Assistant]:`/`[Tool Call]:`/`[Tool Result]:` transcript labels.
  2. **Blank-line tainting edge case:** `authoritativeEvidenceBlocks()` (`state.ts:404-421`) splits on `\n{2,}` and taints only to the end of that paragraph, so a multi-paragraph untrusted paste with blank lines could only taint its first paragraph.
  3. **No structured-output decoding:** Relies on free-text JSON prompting + balanced-brace extraction (`findJsonObjects`) + repair retry.
  4. **Over-eager goal-token guard edge case:** `droppedValueTokens` (`state.ts:881-911`) checks any `>= 5`-char lowercase alphabetic word dropped from `constraints`/`facts`/`workspace` against `goals.*`, which can false-positive on common English words.

---

## How It Expands Harness Lab's Tradeoff Map

1. **Compaction as checked state transitions vs. prose summarization ([`05 · Long sessions`](../docs/guides/long-sessions.md)):** Adds **keyed delta-patch compaction with deterministic validation** beside `05d`'s prose summary, context editing, and server compaction—excelling on high-churn mutable variables and latency while prose retains a slight edge on nuanced semantic/rationale probes.
2. **Untrusted-LLM-output safety pattern ([`06 · Control`](../docs/guides/control.md), [`06 · Recovery`](../docs/guides/recovery.md)):** Validate invariants in code (`assertPatchSafe`), give one actionable repair retry, and fall back gracefully to a slower proven host path while preserving last-known-good state.
3. **Authority separation in transcript extraction ([`06 · Control`](../docs/guides/control.md)):** Filtering out `role === "assistant"`, `thinking` blocks, and `[Tool Call]:` arguments before checking deletion/completion evidence prevents assistant speculation from mutating ground truth.
4. **Code graders before model judges ([`07 · Evals`](../docs/guides/evals.md)):** Slipstream's 10/10 self-judge score on a 0/34 summary (`BENCHMARKS.md:143-146`) concretely illustrates why exact-value code scans catch failures LLM judges miss.

---

## Related Repos, Papers & Tools Referenced

- **[`can1357/oh-my-pi`](https://github.com/can1357/oh-my-pi)** — host coding agent runtime (OMP 17.2.11).
- **[`owl-fleet/labyrinth-bench`](https://github.com/owl-fleet/labyrinth-bench)** — rev-2 mutable-state benchmark that inspired the 34-field test (`BENCHMARKS.md:26-29`).
- **Compaction plugins compared in `BENCHMARKS.md`:** CC Compact 0.1.0, OMP Snapcompact, Slipstream 0.1.7, Agentic Compaction 0.3.1, Blackhole 0.4.5, Safe Compact 0.4.0, Ultra Compact 1.3.0.

## Moved from docs/sources.md (walls step 5)

- A prose summary "retells what happened", so the next call "still sees
  every old value" and has to work out which one is current. StateCompact
  keeps one value per key instead. A reducer model returns a `set`/`delete`
  patch onto a keyed state with 8 fixed sections (goals, constraints,
  facts, decisions, workspace, tests, tasks, blockers), and the model makes
  up the keys inside them (`runtime.port`).
- **Where the test came from:** "This test came from a
  [LabyrinthBench](../docs/sources.md#will-deaver-owl-fleet-labyrinthbench) rev-2
  result: append-only short memory reached a median 10/34 gates, while one
  canonical slot per mutable value reached 34/34 and reduced median context
  by 72.0% versus full history." See [its entry](../docs/sources.md#will-deaver-owl-fleet-labyrinthbench)
  and [notes](../notes/labyrinth-bench-harness.md).
- **Read with care:**
  - The benchmark harness, fixtures and raw results aren't published:
    `benchmark/` is in `.gitignore`.
  - Every arm ran once, and the scorer changed between runs. One display
    fix turned 58/60 into 60/60.
  - Native's 0 of 34 isn't explained. On a rerun with DeepSeek, native kept
    34 of 34 with nothing stale.
  - On questions about the session's purpose and decisions, native did
    better (77/78 against 75/78). An earlier run of the same matrix went the
    other way (78 against 71). The author: "the mutable-state results and
    hook latency, not semantic probes, carry the headline claim."
  - The other arms are other people's plugins, and some were held back by
    Oh My Pi's 30-second limit on extension hooks.
  - The author's own boundary is narrow: "the most effective text
    compaction tested here for exact mutable state."
- **Agrees with**
  [agents-best-practices](https://github.com/DenisSergeevitch/agents-best-practices)
  (Denis Sergeevitch, `references/context-memory-compaction.md` at
  `da245f8`): "Auto-compaction is operational handoff, not conversational
  summarization", and "a summary cannot restore old instructions,
  permissions, deleted facts, or approvals." It cites no evidence.
