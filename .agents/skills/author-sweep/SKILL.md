---
name: author-sweep
description: Author a new Harness Lab cloud sweep script (`scripts/sweeps/compare-<slug>.ts`), offline fake-model tests, and `CLOUD_SWEEP_SCRIPTS` registration (`claims: ["sc-NNN"]`) for an untested `docs/sources.jsonl` claim, with anti-ceiling design checks and fresh-context skeptical review.
---

# Author Sweep (`sc-NNN` → Runnable Cloud Sweep PR)

Use this skill whenever authoring a new headless comparison sweep under `scripts/sweeps/` for an untested claim in `docs/sources.jsonl` (whether invoked directly by the user or triggered by an `author-sweep` GitHub issue from Private Tasting Room).

**Scope boundary:** This skill authors the sweep script, offline fake-model tests, and `CLOUD_SWEEP_SCRIPTS` registry entry. It does **not** run live API calls or edit `docs/queue.jsonl` — once the PR is reviewed and merged, `scripts/rioja/candidates.ts` automatically promotes the `sc-NNN` row in Private Tasting Room from `needs script` to `ready` (`n = 5` screen) for 1-click launch on `rioja`.

---

## 1. Pre-Flight

1. Read `AGENTS.md` and look up the target `sc-NNN` claim(s) in `docs/sources.jsonl` (claim text, `from`, `evidence`, `where_to_test`, `status`).
2. Check `docs/cloud-sweep-scripts.json` to confirm no existing sweep script already covers `sc-NNN`.
3. Skim a recent reference sweep (e.g. `scripts/sweeps/compare-output-spilling.ts` and `scripts/sweeps/compare-output-spilling.test.ts`) to match current conventions.

---

## 2. Anti-Ceiling & Anti-Strawman Design Checklist

Before writing code, design the arms and scenarios so the sweep can actually falsify the claim and expose real tradeoffs:

- **Fair, realistic control arm (no strawman):** The baseline/control arm must be a sensible default with clear instructions and working tools — never artificially hobbled so the treatment wins by default.
- **2–4 crisp arms:** Include at least one in-sweep baseline control, the `sc-NNN` treatment mechanism, and (when informative) a naive/failure-mode arm or an alternative tradeoff arm.
- **Realistic distractors & failure traps:** Include plausible decoys (e.g., non-prod warnings, stale entries, similar-looking keys, conflicting rules) that naive approaches actually trip over.
- **Pressure that breaks 100%/100% ceilings:** Avoid single-turn toy prompts where `claude-haiku-5-5` aces every arm. Use multi-turn state carryover, large payloads past realistic caps, multi-step tool chaining, or conflicting constraints.
- **Deterministic, exact grading:** Grade every scenario with deterministic TypeScript predicates (exact IDs, required/forbidden substrings, structured state checks) — never an LLM judge inside the sweep script.
- **Zero answer leakage:** System prompts, user prompts, tool descriptions, and error messages must never hint at the expected answer, name decoy patterns to ignore in a way that gives away the needle, or reveal which arm is being tested.
- **Full tradeoff telemetry:** Measure `pass`, `turns`, `tool_calls`, `total_input_tokens`, `api_usd`, `wall_s`, `denials`, and `errors` on every trial so cost/latency/token tradeoffs are visible even when pass rates tie.

---

## 3. File Blueprint

### A. `scripts/sweeps/compare-<slug>.ts`

- **Erasable TypeScript only** (Node 26 runs `.ts` directly): no `enum`, `namespace`, or constructor parameter properties; use `import type` for type-only imports; relative imports end in `.ts`.
- **Allowed imports:** `kit/` (e.g. `../../kit/anthropic/client.ts`, `../../kit/anthropic/fakes.ts`, `../../kit/anthropic/loop.ts`, `../../kit/anthropic/blocks.ts`, `../../kit/anthropic/usage.ts`) and `envs/` if reusing a domain. Never import from `lessons/`, `experiments/`, or `field/`.
- **Default model:** `MODEL` from `../../kit/anthropic/client.ts` (`process.env.MODEL ?? "claude-haiku-5-5"`).
- **Exports:**
  - Arm union type + `readonly` arms array
  - Scenario type + `readonly` scenarios array (at least 2 distinct scenarios)
  - Row type matching `rioja`'s telemetry fields (`batch`, `arm`, `scenario`, `pass`, `turns`, `tool_calls`, `total_input_tokens`, `reason?`, `api_usd`, `wall_s`, `denials`, `errors`)
  - `run<Name>Trial({ arm, scenario, modelOverride? })`
  - `run<Name>Sweep({ runs, arms?, scenarios?, modelOverride?, emit? })`
- **Interleaved batch order:** Loop `for (batch = 1..runs)` → `for (scenario)` → `for (arm)` so transient latency, rate limits, or caching affect all arms symmetrically.
- **Exact `rioja` log contract:**
  - Start header: `# <slug>-<scNNN> · date=${today} · model=${MODEL} · arms=${arms.join(",")} · scenarios=${scenarios.length} · runs=${opts.runs}`
  - Each trial: `RIOJA_ROW ${JSON.stringify(row)}`
  - End per-arm summaries: `# summary arm=${arm} pass=${pass}/${ar.length} ...`
  - Final line: `RIOJA_SPENT_USD=${totalUsd.toFixed(6)}`
- **CLI entrypoint:** Parse `--runs` (default `"5"`), `--arms`, and `--log` via `node:util` `parseArgs`. Guard `main()` with `if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)`.

### B. `scripts/sweeps/compare-<slug>.test.ts`

- Uses `node:test`, `node:assert/strict`, and `scripted` + `reply` from `../../kit/anthropic/fakes.ts`.
- **Never calls the live API.**
- Must test:
  1. Scenario & harness invariants (payload sizes, trap/distractor setup, deterministic graders accept true answers and reject decoys).
  2. Treatment arm end-to-end with a scripted fake model, asserting tool-call flow and harness behavior via a spy wrapper.
  3. Control or failure arm end-to-end via `run<Name>Sweep`, asserting `RIOJA_ROW ` and `RIOJA_SPENT_USD=` output lines.

### C. `docs/cloud-sweep-scripts.json`

Register the new script in `docs/cloud-sweep-scripts.json` (loaded dynamically from `origin/master` by Private Tasting Room, so no `rioja-pull --restart` is needed after merge):

```json
  "scripts/sweeps/compare-<slug>.ts": {
    "harnessDir": "lab",
    "description": "Source claim sc-NNN: <concise arms + scenario summary>.",
    "estimatePerBatchUsd": 0.05,
    "claims": ["sc-NNN"]
  }
```

Setting `"claims": ["sc-NNN"]` automatically links the script in `scripts/rioja/candidates.ts` so Tasting Room promotes `sc-NNN` from `needs script` to `ready` on Refresh.

---

## 4. Fresh-Context Skeptical Review

Before opening a PR (mandatory in automated runs, recommended in interactive runs), run a **fresh-context read-only reviewer** over the new script and test file with instructions to hunt for:

1. **Ceiling / floor effects:** Will Haiku 5.5 trivially pass 100% on all arms, or fail 100% due to an unfair constraint?
2. **Strawman control:** Is the baseline arm genuinely fair?
3. **Leaked answers or grader loopholes:** Can a model guess the answer from the prompt, or pass the grader while still making the wrong decision?
4. **`rioja` contract compliance:** Exact `RIOJA_ROW ` JSON fields, `RIOJA_SPENT_USD=`, `--runs`/`--arms`/`--log` flags, and `claims: ["sc-NNN"]` registration.
5. **Repo rules (`AGENTS.md`):** Erasable TS, no `allow.json` additions, tradeoff framing (no "refuted" / "strictly better").

Fix every valid finding before running final checks.

---

## 5. Verification & PR

Run all checks locally (no live API calls):

```bash
npm run check
node --test scripts/sweeps/compare-<slug>.test.ts scripts/rioja/candidates.test.ts scripts/rioja/templates.test.ts
npm run walls
```

When opening the PR:
- Open as a **Draft PR** when triggered by automation (or whenever human design review is wanted before running live spend).
- Include in the PR body:
  - Target `sc-NNN` claim & source
  - Arms & scenarios table + estimated `n = 5` screen spend
  - Anti-ceiling checklist notes & fresh-context skeptical review findings resolved
  - If triggered by a GitHub issue, include `Closes #<issue>` so merging closes the request issue automatically.
- Never merge the PR (`gh pr merge` is user-only) and never add owner-only labels (`big-slice`, `kit-reviewed`, `walls-change`).
