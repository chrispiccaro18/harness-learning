---
name: queue-keeper
description: >-
  Run the single-writer Harness Lab queue keeper (`docs/queue.jsonl` and
  `docs/changes.md`): triage digest candidates, pre-register hypotheses before
  runs, coordinate isolated runner subagents via `receipt.json` handoffs, ingest
  completed receipts, update guides/lab map, and write the weekly catch-up log.
  Use whenever opening, ingesting, closing, or dropping `q-NNN` items or writing
  `docs/changes.md`.
---

# Queue Keeper (Single-Writer Hypothesis Loop)

`docs/queue.jsonl` and `docs/changes.md` have **one writer at a time** (`09b` readers + single writer; `docs/lab.md#the-queue`). Never collapse the keeper and parallel runners into concurrent writers on `queue.jsonl`.

Note on Node 26: system `node` may be older than v26, so always invoke `scripts/queue.ts` through `./run scripts/queue.ts ...` (and prefix `npm` / `node --test` calls with `export PATH="/home/linuxbrew/.linuxbrew/bin:$PATH"`).

## Limits & Ground Rules
- **Max 3 open hypotheses** at once (`<= $10` API budget each; dropped after `14` days untouched).
- **Ground Rule 8 (pre-registration):** Every forward `opened` item must commit non-empty `claim`, `expect`, `falsified_if`, and a same-sweep `control` to `master` **before** runner code executes.
- **Sample-size bars (`docs/ecosystem.md#how-many-runs-on-which-models`):** `mechanism` = `n >= 1` deterministic; `cost` = `n >= 3`; `behavior` = `n < 5` (`preliminary`, written *"seen in k of n"*), `5 <= n < 10` (`screened`), `n >= 10` in a fresh sweep (`confirmed`, required before changing an existing guide recommendation).

---

## Two-Pass Workflow

### Pass 1: Triage & Pre-Register (`opened` PR)
1. Sync onto `origin/master` and inspect the live keeper packet:
   ```bash
   ./run scripts/queue.ts digest --since YYYY-MM-DD
   ```
   Check open slots (`<= 3`), expired/over-budget items, pending runner receipts, unqueued `versions.jsonl` claims, `field/*/PLAN.md#open` items, `field/*/DECISIONS.md` `outside`/`partial` gaps, `watch:meta` picks, and `docs/lab.md` open items.
2. Confirm candidate picks with the user when priorities are ambiguous (`docs/ecosystem.md#where-you-sit`).
3. Write each item's JSON envelope to scratch and append **sequentially** (never run `queue.ts open` in parallel processes, or concurrent reads will collide on `nextId`):
   ```bash
   ./run scripts/queue.ts open --from /path/to/q-envelope.json
   ./run scripts/queue.ts check
   ```
4. Open and merge the **Keeper Pass 1 PR** containing *only* `docs/queue.jsonl` (plus any keeper tooling tweaks) before launching parallel runners, locking `expect` and `falsified_if` in `master` history.
   - **Combined Launch PR shortcut (for single `rioja` sweeps):** Because `walls-gate` enforces `queue-append-only` on `docs/queue.jsonl` and `rioja` only runs jobs after merge, a single `q-NNN` GPU sweep may combine Pass 1 + Stage 2 into one **Launch PR** (appended `opened` line + harness change + `field/<harness>/runs/q-NNN.job.json`). Keep Pass 1 separate whenever launching multiple parallel runner branches that would conflict on `docs/queue.jsonl`.

### Between Passes: Isolated Runners (Read-Only on `queue.jsonl`)
Launch runner sessions (`invoke_subagent` with `Workspace: "share"` when latency isn't a deciding metric, or sequentially when wall-clock time matters) off the merged Pass 1 `master` commit:
1. **Strict file disjointness (`0` merge conflicts):**
   - Experiment runners fork with `npm run new` into `experiments/NN-<slug>/` and drop `experiments/NN-<slug>/receipt.json`.
   - Field harness runners create only `q-NNN`-scoped files (`compare-<slug>.ts`, `compare-<slug>.test.ts`, `field/<harness>/runs/q-NNN-YYYY-MM-DD.log`, `field/<harness>/runs/q-NNN.md`, `field/<harness>/runs/q-NNN.receipt.json`) and leave `README.md`, `DECISIONS.md`, `PLAN.md`, `docs/guides/*`, `docs/queue.jsonl`, and `docs/changes.md` untouched for Pass 2.
2. **Field `requireRecorded` coordination:** Before launching parallel field runners, check `harnessStamp` on `master`. If an upstream `kit/` or `envs/` commit changed `codeHash` without logging a version, give every runner the **exact same byte-identical `"upstream"` JSON line** for `field/<harness>/versions.jsonl` so Git's 3-way merge resolves all runner PRs with `0` conflicts (never bypass `requireRecorded`).
3. **Never inspect `held-out` eval cases** (`TH-12`+ in `evals/customer-ops.jsonl`).
4. Each runner verifies `./run scripts/queue.ts digest --no-gh` shows `0` validation errors on its `receipt.json`, passes `npm run check`, `npm run walls`, and `npm test`, and opens its own runner PR (`W2` slice budget `<= 1,500` non-test lines under `lessons/`, `field/`, `replications/`).

### Pass 2: Ingest Receipts, Update Guides, Close & Log (`closed` PR)
Once runner PRs merge to `master`:
1. Sync onto `origin/master` and run `./run scripts/queue.ts digest --since YYYY-MM-DD` (with GitHub CLI enabled so `Walls Telemetry` counts merged PR label overrides).
2. Ingest each receipt **sequentially**:
   ```bash
   ./run scripts/queue.ts ran --from-receipt <path-to-receipt.json>
   ```
3. Apply durable updates from the merged evidence:
   - **`docs/guides/*.md` & `docs/guides/README.md`:** Frame alternatives as options with tradeoffs (never "refuted" or "strictly better"). Tag every new `## Evidence` bullet with `[strength: kind · runs/basis · model]` (`docs/guides/guides.test.ts` enforces tags, links, and heading anchors). If citing an `experiments/NN-*` folder, use a commit-pinned GitHub link (`…/tree/<merged-sha>/experiments/NN-name`) with link text like `"experiment 03"`, never a plain path (`W9`).
   - **`field/<harness>/README.md`, `DECISIONS.md`, `PLAN.md`, `docs/lab.md`, `templates/CANDIDATES.md`:** Fold in results, update `fit` and open/closed items, and record any promoted templates.
4. Close each completed queue item **sequentially** with the runner's merge commit SHA and changed durable files:
   ```bash
   ./run scripts/queue.ts close --id q-NNN --outcome <guide-changed|no-change|inconclusive> --changed <comma-separated-paths> --commit <sha>
   ```
5. Update `docs/changes.md` (`Queue`, `Moved`, `Seams`, `Walls` label override counts, and `Needs you`).
6. Verify `./run scripts/queue.ts check`, `./run scripts/queue.ts digest --no-gh` (`0` open / `0` pending receipts), `npm run check`, `npm run walls`, and `npm test`, then open the **Keeper Pass 2 PR**.
