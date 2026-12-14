---
name: synthesize-findings
description: >-
  Review recently closed `q-NNN` sweeps (including ones closed deterministically
  by headless `keeper-pass2.ts`), check what mechanical bookkeeping missed, and
  propagate validated findings into `docs/guides/*.md`, `scripts/builder/cards.ts`,
  `docs/lab.md`, and `field/*/DECISIONS.md` so future harnesses (and Harness Studio)
  inherit every evidence-backed recommendation.
---

# Synthesize Findings (Lab → Guides → Builder Handoff)

`rioja close-done` + `keeper-pass2.ts` handles mechanical bookkeeping (`ran`,
`closed` for `no-change`, `docs/changes.md` bullets, `docs/sources.jsonl` status)
deterministically with zero LLM calls. This skill is the periodic (weekly or
post-batch) **judgment pass** that ensures nothing worth keeping falls through
the cracks and that **`scripts/builder/cards.ts`** (the machine-readable handoff
for future harnesses / Harness Studio) stays accurate.

## Steps

### 1. Audit Recently Closed `q-NNN` Runs
1. Sync onto `origin/master` and create a dedicated branch (`synthesize/q-NNN-q-MMM`).
2. List recent `closed` (and any deferred `open` with `ran`) items in `docs/queue.jsonl` since the last synthesis pass:
   ```bash
   ./run scripts/queue.ts digest --since YYYY-MM-DD
   ```
3. For each closed `q-NNN` item (especially those closed with `Headless Pass 2`), read its Stage 4 report (`field/*/runs/q-NNN*.md` or `scripts/sweeps/runs/q-NNN*.md`) and check:
   - Did the sweep reveal a **surprising failure mode**, **cost/latency crossover**, or **model-specific divergence** that a `no-change` label hides?
   - Does the result meet the sample-size bar (`n >= 5` `screened`, `n >= 10` fresh sweep `confirmed`, `n >= 3` `cost`, or `mechanism`)?
   - Should an `n = 5` screen be promoted to an `n = 10` confirmation preset in `docs/sweep-candidates.json`?

### 2. Propagate into Durable Guides & Lab Map
1. **`docs/guides/*.md` & `docs/guides/README.md`:**
   - Add new `## Evidence` bullets with valid `[strength: kind · runs/basis · model]` tags (`docs/guides/guides.test.ts` checks all tags and links).
   - Frame alternatives neutrally as **options with tradeoffs** (never "refuted" or "strictly better").
   - Only change a guide's **Short answer / default pick** when backed by `n >= 10`/arm in a fresh sweep (or a deterministic `mechanism`).
   - Update `**Revisit when:**` triggers when a threshold has been crossed (e.g., new model family, higher tool count, new provider).
2. **`docs/lab.md`:**
   - Move tested items from **Open** → **Run** under their category with model, `n`, cost, and key tradeoff.
3. **`docs/sources.jsonl` → `docs/sources.md`:**
   - If a run tested or reopened an outside claim, update its status in `docs/sources.jsonl` (ending with `*Revisit when*`) and run `npm run sources -- render && npm run sources -- check`.

### 3. Update Builder Decision Cards & Field Harnesses (The Studio Handoff)
This is what turns lab findings into recommendations for **future harnesses**:
1. **`scripts/builder/cards.ts` (`DECISION_CARDS`):**
   - Update `strength` (`preliminary` → `screened` → `confirmed`), `tested_envelope` (newly tested models like `claude-sonnet-5-5`, `gpt-5.4-nano`, `gpt-5.4-mini`, or higher `max_tools`/`max_turns`), `evidence`, `tradeoffs`, and `pick()` rules where `n >= 10` evidence warrants it.
2. **`field/<harness>/DECISIONS.md` & `harness.lock.json`:**
   - Update `fit` (`outside` / `partial` → `inside`) where a gap was closed, and refresh lockfiles:
     ```bash
     npm run builder -- --upgrade field/customer-ops --write-lock
     npm run builder -- --upgrade field/spygame --write-lock
     npm run builder -- --upgrade field/chem-erp --write-lock
     ```
3. **`docs/changes.md`:**
   - Summarize `Moved` (guides, Builder cards, sources) and `Needs you` (recommended `n = 10` confirmations or next bets).

### 4. Verify & Open PR
```bash
npm run sources -- check && npm run check && npm test && npm run walls
```
Open a single reviewable PR listing every guide, Builder card, and source status updated.
