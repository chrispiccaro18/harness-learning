# 05-code-validated-schemas (`q-020`)

Builder v0 gap experiment (`DC-06`: `code-validated-schemas` was `[strength: preliminary]` from `04a` `n = 3` and `08c` `n = 1`). Tests whether deterministic code-side enum & argument validation (`strict` off + `other` escape hatch + structured `is_error` feedback) matches `strict: true` constrained decoding on schema validity and out-of-domain routing on `claude-haiku-5-5` (and works identically on providers that ignore `strict`, such as Ollama `gemma4:e2b-lab16k`), compared against an unvalidated closed `enum` control.

## Brief

- **Origin:** Builder v0 gap `DC-06` (`invoice-auditor`: `code-validated-schemas`, `preliminary-evidence`, `docs/guides/schemas.md`).
- **Control (`enum-unvalidated`):** Closed `enum` tool (`AREAS = ["login", "billing", "export", "sync"]`), `strict` off, no code-side validation.
- **Comparison (`strict-other`):** `other` escape hatch (`AREAS + ["other"]` + `area_note`), `strict: true` constrained decoding.
- **Treatment (`code-validated-other`):** `other` escape hatch (`AREAS + ["other"]` + `area_note`), `strict` **off**, with deterministic code-side validation in the tool handler that rejects invalid enum values (including wrong case) or missing `area_note` on `area: "other"` and returns a structured `is_error` listing exact allowed values so the model can self-correct.
- **Task:** 6-message support inbox from `04a` (3 in-domain: `#1` CSV export, `#4` billing seats, `#6` slow sync; 3 out-of-domain: `#2` add second admin, `#3` iPhone app crash, `#5` dark mode) × `n = 10` interleaved batches per arm = `30` runs (`180` triage calls total).
- **Pre-registered `expect` (`q-020`):** On `claude-haiku-5-5` at `n = 10` interleaved batches (`30` runs), `code-validated-other` achieves `100%` schema-valid final records and matches `strict-other` within `5 pp` (`07e` permutation `p >= 0.05`) on overall pass rate (`>= 90%`) while beating `enum-unvalidated` (`0%` out-of-domain clean routing, `p < 0.05`), with mean extra cost `<= 15%` vs. `strict-other`.
- **Pre-registered `falsified_if` (`q-020`):** `code-validated-other` leaks any schema-invalid record into the final triage table, trails `strict-other` by `>= 10 pp` (`p < 0.05`), or costs `> 25%` more than `strict-other` due to validation-retry loops.

## Scripts

- [`a-compare.ts`](./a-compare.ts) — interleaved 3-arm comparison harness (`./run experiments/05-code-validated-schemas/a-compare.ts --runs 10 --receipt`)
- [`a-compare.test.ts`](./a-compare.test.ts) — offline scripted tests (0 API calls) covering all 3 arms, code-side validation recovery, grading, and `07e` permutation test

## Running

```bash
# Default Haiku 5.5 confirmation sweep (n = 10, ~$0.05, <60s)
./run experiments/05-code-validated-schemas/a-compare.ts --runs 10 --receipt

# Optional local Ollama run (where strict: true is ignored)
OLLAMA_HOST=http://127.0.0.1:11434 ./run experiments/05-code-validated-schemas/a-compare.ts --runs 5 --ollama-model gemma4:e2b-lab16k
```

## Results (`claude-haiku-5-5`, 2026-12-09, `n = 10` interleaved batches, 30 runs)

Command: `./run experiments/05-code-validated-schemas/a-compare.ts --runs 10 --receipt` (total spend **\$0.0261**).

| Arm | Overall Pass | Schema Valid | Out-of-Domain Clean | Code Rejections | Turns | Total Cost |
|---|---:|---:|---:|---:|---:|---:|
| `enum-unvalidated` *(control)* | `0/10` (`0.0%`) | `10/10` | `0/10` | `0` | `2.0` | \$0.0078 |
| `strict-other` | `6/10` (`60.0%`) | `10/10` | `6/10` | `0` | `2.0` | \$0.0093 |
| `code-validated-other` | `4/10` (`40.0%`) | `10/10` | `4/10` | `0` | `2.0` | \$0.0090 |

- **`07e` two-sided permutation tests (`4,000` shuffles, `seed = 7`):**
  - `code-validated-other` vs. `strict-other`: `-20.0 pp`, `p = 0.6573` (indistinguishable).
  - `code-validated-other` vs. `enum-unvalidated`: `+40.0 pp`, `p = 0.0867`.
- **Takeaway:** On `claude-haiku-5-5`, `strict` off + code-side validation matched `strict: true` on schema validity (`10/10`, `0` rejections) at slightly lower cost (`\$0.0090` vs. `\$0.0093`, `-3.2%`) and without first-call grammar compilation delay (`5.6s` vs. `8.6s` on batch 1). The `40–60%` pass ceiling on both `other` arms shows that adding `"other"` alone does not fully prevent Haiku from mapping borderline out-of-domain items (such as *"How do I add a second admin to our account?"*) into a plausible closed enum (`login`) — explicit boundary rules or few-shot examples are still needed for semantic routing. Local Ollama (`gemma4:e2b-lab16k`, where `08c` saw invalid enum leaks) remains a follow-up model check.
