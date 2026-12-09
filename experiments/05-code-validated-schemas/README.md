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
