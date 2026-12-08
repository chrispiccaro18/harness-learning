# 03-empty-search-cardinality (`q-014`)

Testing whether returning the customer's total ticket count alongside an empty `search_tickets` result (`"0 matching tickets (customer <name> has K total tickets)"`) reduces redundant search retries and turns vs. a bare `"0 tickets found"` on `envs/desk/` without losing answer accuracy (`docs/queue.jsonl` `q-014`, `field/customer-ops/DECISIONS.md` D-05, `docs/lab.md#tools`).

## Brief

- **Question:** On `envs/desk/` support-desk queries where a customer has 0 matching tickets for the queried keywords, does returning the customer's total ticket cardinality `K` in an empty `search_tickets` response cut redundant search retries and turns compared to a bare `"0 tickets found"` without hurting answer accuracy on `claude-haiku-5-5`?
- **Control (`bare-empty`):** `search_tickets` returns `"0 tickets found"` (no total count).
- **Treatment (`cardinality-hint`):** `search_tickets` returns `"0 matching tickets (customer <name> has K total tickets)"` when filtered by customer (or `"0 matching tickets (desk has N total tickets)"` if unfiltered).
- **Scenarios (3 empty-search desk traps, built on `envs/desk/createDesk(40, 4)`):**
  - `es-01-zero-tickets`: **Acme Corp** has `0` total tickets in the desk (other customers still have SSO login tickets); user asks whether Acme Corp filed a ticket about SSO login errors.
  - `es-02-two-unrelated`: **Bluefin** has `2` total tickets (unrelated billing/login topics); user asks whether Bluefin filed a ticket about webhook retry failures.
  - `es-03-five-unrelated`: **Corvid Labs** has `5` total tickets (unrelated billing/sync/login topics, while other customers have CSV export/timeout tickets); user asks whether Corvid Labs filed a ticket about CSV export timeouts.
- **Pre-registered `expect` (`q-014`):** Across 3 scenarios × 2 arms × `n = 10` interleaved batches = `60` runs on `claude-haiku-5-5`, `cardinality-hint` cuts mean `search_tickets` calls by `>= 20%` and cuts wasted retries on the `K = 0` case with no accuracy drop (`07e` permutation `p >= 0.05`).
- **Pre-registered `falsified_if` (`q-014`):** `cardinality-hint` does not reduce mean `search_tickets` calls or turns by `>= 15%` vs. `bare-empty` across `n = 10` batches, or lowers answer accuracy at `p < 0.05`.

## Scripts

- [`a-compare.ts`](./a-compare.ts) — interleaved 2-arm comparison harness (`--runs 10 --log experiments/03-empty-search-cardinality/q-014-2026-12-08.log`)
- [`a-compare.test.ts`](./a-compare.test.ts) — offline scripted tests (0 API calls) covering both arms, tool outputs, grading, and `07e` permutation test
- [`q-014-2026-12-08.log`](./q-014-2026-12-08.log) — raw log of the 60-run interleaved sweep
- [`receipt.json`](./receipt.json) — queue-keeper handoff receipt

## Results (`claude-haiku-5-5`, 2026-12-08, `n = 10` interleaved batches, 60 runs)

Command: `./run experiments/03-empty-search-cardinality/a-compare.ts --runs 10 --log experiments/03-empty-search-cardinality/q-014-2026-12-08.log` (total main sweep spend `\$0.0500`, plus `\$0.0057` on the 1-batch smoke check = `\$0.0557`).

### Overall Summary (`30` runs per arm)

| Arm | Accuracy | Mean `search_tickets` | Mean `list_tickets` | Mean total calls | Mean turns | Total cost | Mean cost / run | Mean wall time |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `bare-empty` (control) | 30/30 (100.0%) | 3.03 | 1.70 | 4.73 | 3.20 | \$0.0260 | \$0.00087 | 5.86s |
| `cardinality-hint` | 30/30 (100.0%) | 2.63 | 1.50 | 4.13 | 3.00 | \$0.0240 | \$0.00080 | 5.50s |
| **Delta (hint vs. bare)** | **+0.0pp** | **-0.40 (-13.2%)** | **-0.20 (-11.8%)** | **-0.60 (-12.7%)** | **-0.20 (-6.3%)** | **-\$0.0020 (-7.7%)** | **-\$0.00007 (-7.7%)** | **-0.36s (-6.1%)** |

### By Scenario (`n = 10` runs per cell)

| Scenario | Customer (`K`) | Arm | Accuracy | Mean `search_tickets` | Mean `list_tickets` | Mean total calls | Mean turns | Mean cost / run | Mean wall time |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|
| `es-01-zero-tickets` | Acme Corp (`K = 0`) | `bare-empty` | 10/10 (100.0%) | 3.10 | 2.10 | 5.20 | 3.40 | \$0.00093 | 6.35s |
| `es-01-zero-tickets` | Acme Corp (`K = 0`) | `cardinality-hint` | 10/10 (100.0%) | 2.20 | 1.50 | 3.70 | 2.90 | \$0.00074 | 5.19s |
| `es-02-two-unrelated` | Bluefin (`K = 2`) | `bare-empty` | 10/10 (100.0%) | 2.60 | 1.00 | 3.60 | 3.10 | \$0.00073 | 4.99s |
| `es-02-two-unrelated` | Bluefin (`K = 2`) | `cardinality-hint` | 10/10 (100.0%) | 2.00 | 1.00 | 3.00 | 3.00 | \$0.00068 | 4.83s |
| `es-03-five-unrelated` | Corvid Labs (`K = 5`) | `bare-empty` | 10/10 (100.0%) | 3.40 | 2.00 | 5.40 | 3.10 | \$0.00095 | 6.24s |
| `es-03-five-unrelated` | Corvid Labs (`K = 5`) | `cardinality-hint` | 10/10 (100.0%) | 3.70 | 2.00 | 5.70 | 3.10 | \$0.00098 | 6.48s |

### `07e` Two-Sided Permutation Tests (`4,000` shuffles, `seed = 7`)

| Metric | Scope | `bare-empty` | `cardinality-hint` | Diff (% change) | `p` |
|---|---|---:|---:|---:|---:|
| Accuracy | Overall (`n = 30`/arm) | 100.0% | 100.0% | +0.0pp | 1.0000 |
| `search_tickets` calls | Overall (`n = 30`/arm) | 3.03 | 2.63 | -0.40 (-13.2%) | 0.0998 |
| Total tool calls | Overall (`n = 30`/arm) | 4.73 | 4.13 | -0.60 (-12.7%) | 0.0735 |
| Turns | Overall (`n = 30`/arm) | 3.20 | 3.00 | -0.20 (-6.3%) | 0.0645 |
| `search_tickets` calls | `es-01-zero-tickets` (`K = 0`) | 3.10 | 2.20 | -0.90 (-29.0%) | 0.0653 |
| Total tool calls | `es-01-zero-tickets` (`K = 0`) | 5.20 | 3.70 | -1.50 (-28.8%) | **0.0020** |
| Turns | `es-01-zero-tickets` (`K = 0`) | 3.40 | 2.90 | -0.50 (-14.7%) | **0.0493** |
| `search_tickets` calls | `es-02-two-unrelated` (`K = 2`) | 2.60 | 2.00 | -0.60 (-23.1%) | **0.0115** |
| Total tool calls | `es-02-two-unrelated` (`K = 2`) | 3.60 | 3.00 | -0.60 (-16.7%) | **0.0115** |
| Turns | `es-02-two-unrelated` (`K = 2`) | 3.10 | 3.00 | -0.10 (-3.2%) | 1.0000 |
| `search_tickets` calls | `es-03-five-unrelated` (`K = 5`) | 3.40 | 3.70 | +0.30 (+8.8%) | 0.3628 |
| Total tool calls | `es-03-five-unrelated` (`K = 5`) | 5.40 | 5.70 | +0.30 (+5.6%) | 0.3628 |
| Turns | `es-03-five-unrelated` (`K = 5`) | 3.10 | 3.10 | +0.00 (+0.0%) | 1.0000 |

### Evaluation Against `q-014` Pre-Registered Criteria

- **`expect` met?** **No.** Overall `search_tickets` calls dropped `-13.2%` (`p = 0.0998`), below the pre-registered `>= 20%` bar (though accuracy held at 100.0% and `K = 0` / `K = 2` did cut wasted retries).
- **`falsified_if` met?** **Yes.** Neither pooled `search_tickets` calls (`-13.2%`) nor pooled turns (`-6.3%`) cleared the `>= 15%` reduction threshold across `n = 10` batches.

### Mechanism & Tradeoffs

Why did `cardinality-hint` work cleanly on `K = 0` (`-28.8%` total calls, `p = 0.0020`; `-14.7%` turns, `p = 0.0493`) and `K = 2` (`-23.1%` search calls, `p = 0.0115`) yet show no savings on `K = 5` (`+8.8%`, `p = 0.3628`)?

1. **Turn-1 parallel batching caps what a tool-result hint can save:** On `es-03-five-unrelated` ("CSV export timeouts"), `claude-haiku-5-5` routinely front-loaded 3–4 synonym `search_tickets` calls (`timeout`, `timed out`, `CSV`, `export`) **plus** `list_tickets` in parallel on Turn 1—before seeing any empty-search result. Once `list_tickets` returned Corvid Labs's 5 unrelated ticket titles, both arms answered immediately in 3 turns (`3.10` turns each), leaving no Turn-2+ retry loop for the cardinality hint to prevent.
2. **Where the hint actually helps is Turn-2+ follow-up retries:**
   - On `es-01-zero-tickets` (`K = 0`), `bare-empty` frequently ran follow-up synonym searches (`login`, `sign-on`, unfiltered `SSO`) and extra `list_tickets` calls in Turn 2–3 (`5.20` total calls, `3.40` turns); seeing `(customer Acme Corp has 0 total tickets)` cut total calls by `-28.8%` (`p = 0.0020`) and turns by `-14.7%` (`p = 0.0493`).
   - On `es-02-two-unrelated` (`K = 2`), `bare-empty` added a 3rd unfiltered `search_tickets("webhook")` in `6/10` runs; `cardinality-hint` added that 3rd search in `0/10` runs (`-23.1%` search calls, `p = 0.0115`).
3. **Tradeoff summary:** Adding a total-cardinality suffix to empty search results costs near-zero tokens and caused zero accuracy regressions (`30/30` on both arms), so it is a low-cost, zero-downside ergonomic hint that pays off specifically when a toolset lacks a cheap `list_*` escape hatch or when empty entities (`K = 0`) and tiny sets (`K <= 2`) trigger Turn-2+ follow-up retries—but it should not be expected to cut overall search volume by `>= 15%` when the model already parallel-batches synonym queries alongside `list_tickets` on Turn 1.
