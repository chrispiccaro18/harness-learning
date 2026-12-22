# Vocabulary: people's words vs. the data's

**The question:** a customer says "Juniper", "account AC-7731" or "timing
out". The data says `area: export`, `customer: Etna Foods`, and "timed out" /
"timeout" / "times out". Where does the translation live?

**Short answer:** put in the prompt what the model *doesn't know it doesn't
know* (how your data words things), put behind a tool what it will recognize
as unfamiliar (product names, codes), and let code do anything with one
right answer (formats).

## Options

| | use it when | avoid it when | cost |
|---|---|---|---|
| **Nothing** | The words are everyday ones ("signing in", "unresolved"). The model translates those itself. | Any private name or code. The model fails either safely ("couldn't find AC-7731") or silently (a confident "0" for Juniper). | none |
| **Glossary in the prompt** | It's small, or it describes how your data words things. Best accuracy and fewest turns. | It's big and uncached: every token is sent on every turn. | grows with its size × turns. Uncached, it stops being cheapest at roughly 1,600 tokens (an estimate from two batches). Cache it (see [caching](caching.md)). |
| **Lookup tool** | It's big, and its entries look unfamiliar (product names, account codes, jargon), so the model knows to look them up. | The term looks like plain English. The model never looked up "timing out", and missed "times out". | flat, whatever the glossary's size |
| **Forgiving tools** (take people's words and say how they read them) | The mapping has one right answer that code can compute: ID formats, field values, every wording of a phrase. | You can't say how you read the input. A silent guess is worse than an error. | none extra, but a word only resolves in the field it's given |
| **Hard retrieve-before-use gate** (`retrieve_knowledge` required by a `before` hook before domain tools run) | Many specialist roles share a large (`300+` entry) glossary on a model that reliably self-corrects from hook denials (`Haiku 5.5`: `25/25`). Startup prompt stays small (`~2.3k` vs. `~19.9k` tokens) and lookup is guaranteed in code. | Single-turn tasks that never needed the glossary, or **small non-thinking local models** (`gemma4:e2b` in `q-006`: `44%` compliance, `5.75` denials/run, `8/20` pass vs. `11/20` un-gated) that thrash on hook denials instead of calling `retrieve_knowledge`. | flat per run on Haiku: 14% less than a cached 346-term prompt across 3 roles (`q-003`) |
| **Ephemeral FTS5 + Claim-hash stamps** (`node:sqlite` `porter unicode61` index per call + scoped collision tags) | Large multi-tenant glossaries and customer notes on models that call optional search (`Haiku 5.5`: `96/100` in `q-009`, `26/26` in `q-006`), where roles differ in `tools` and notes can drift from live state. Stemming catches word forms (`"freeze"` → `"freezing up"`). | Small local models without pre-turn harness retrieval: `gemma4:e2b-lab16k` (`thinking: disabled`) skipped optional `search_knowledge` `95/100` times in `q-009` (`2/20` on `mm-02-harbor-trap`). | lowest measured on Haiku: 15–21% less than a cached 346-term per-role prompt (`q-003`, `q-005`), 15% less than a shared-tools cached prompt (`q-005`) |
| **Deterministic pre-turn FTS5 prefetch** (`fts5-prefetch`: harness runs BM25 over thread + brief before Turn 1 and injects top-10 matches into `<prefetched_knowledge>`) | Small non-thinking local workers (`gemma4:e2b-lab16k`) that skip optional search (`q-006`, `q-009`) and thrash on `retrieve-gate` denials (`q-006`). Recovers `20/20` on `mm-02-harbor-trap` (`69/80` vs. `52/80`, `p = 0.0040`, `q-009`) with `0.00` denials/run. | When dense customer-scoped alias overrides must be reproduced verbatim by a small model (`mm-01` `9% VAT` stayed `9/20` vs. `20/20` on Haiku — header formatting salience is a separate bottleneck), or when the right query only emerges mid-loop after an earlier tool result. | `$0` extra worker API cost on local GPU; `3.34×` lower total API spend than all-Haiku (`$0.0012` vs. `$0.0041`/run, `q-009`) |

## If cost doesn't matter

For **one agent role** with a stable `tools` list, put the glossary in the
prompt with explicit scope-override tags (`OVERRIDES GLOBAL`), cache it, and
keep forgiving tools as well.

*Updated after Phase 3 Slice 1:* when **several specialist agents** carry
different `tools` lists, Anthropic's `tools → system → messages` cache order
gives each role its own cache prefix, so a large cached glossary is written
once per role. With all 346 terms in view, the model also doubted a
legitimate empty search and searched again. Retrieval (`fts5-claims`,
`retrieve-gate`) avoids both, and cost **14–15% less** per run at the same
pass rate.

*Changed 2026-12-02 (`q-003`):* the saving was 31%, from 2 batches where
cache writes weighed more. With a warm cache and no retries, the designs
cost about the same.

## Rules either way

- **Formats belong in code, from one source.** When you own both sides,
  generate the format and parse it with the same code (`formatId` /
  `parseId` in `envs/desk/desk.ts`), and test that they round-trip. Shared
  code keeps the running system in step. It doesn't fix data already stored.
- **Aliases are data, and renaming a stored value is a migration.** Adding
  "Juniper Pro" is an edit to `glossary.json`. Renaming `export` changes the
  tickets, the schemas, the glossary and every trace that says `export`.
- **Test the glossary against the data.** A contract test catches a value
  that doesn't exist, a wording no record uses, or a word listed twice. It
  can't catch a mapping that's wrong but valid ("Juniper" → `billing`), or a
  wording that's missing.
- **Record the glossary's version in each trace's `env`,** so you can tell
  which glossary a run saw.
- **When a forgiving tool can't read a word, say where it belongs.** "Can't
  tell what customer 'Juniper' means" cost the model extra turns. "Juniper
  means area = export" would have saved them.
- **Make the gap visible.** A structured answer with a null and a list of
  assumptions turned "0" into "treated Juniper as a customer name": something
  a harness can act on (see [schemas](schemas.md)).

## Evidence

- [05a · Glossary](../../lessons/05-context/README.md#a--glossary) `[strength: cost: preliminary + behavior: preliminary · n=3/question across 5 questions (2 filler batches) · 1 session · claude-haiku-5-5]`:
  four placements × five questions × 3 runs, and the 300-entry filler runs.
- [04b · Errors](../../lessons/04-tool-design/README.md#b--errors) `[strength: behavior: preliminary · n=4/arm · 1 session · claude-haiku-5-5]`:
  "ticket 12" vs. `T-0012`, and forgiving vs. helpful errors (seen in 4 of 4 vs.
  0 of 4).
- [05c · Structured outputs](../../lessons/05-context/README.md#c--structured-outputs) `[strength: behavior: preliminary · n=3/question across 5 questions · 1 session · claude-haiku-5-5]`:
  what the answer says when the model doesn't know a word.
- [Phase 3 · Slice 1 Knowledge Comparison](../../field/customer-ops/README.md#slice-1-comparison-knowledge-scopes-346-term-glossary--stale-claims-compare-knowledgets) `[strength: mechanism + behavior: preliminary · n=2/scenario (48 runs) · 1 session · claude-haiku-5-5]`:
  4 arms (`raw-concat`, `scoped-prompt`, `retrieve-gate`, `fts5-claims`) × 6
  scenarios × 2 batches at 346 terms across 3 specialist roles (`tools → system`
  cache split + `ks-06` retry loop).
- [Slice 1 rerun, `q-003`](../../field/customer-ops/README.md#rerun-at-10-batches-q-003) `[strength: cost + behavior: confirmed · n=10/scenario (60/arm, 240 runs) · 2 sessions with q-002 · claude-haiku-5-5]`:
  the same comparison at 10 batches (`12292d0119ee`, 2026-12-02).
- [`q-005` · Shared `tools` prefix vs. retrieval](../../field/customer-ops/runs/q-005.md) `[strength: mechanism + cost + behavior: confirmed · n=10/scenario (60/arm, 180 runs) · 1 session · claude-haiku-5-5]`:
  unifying `tools` across 3 roles saved `7.1%` vs. per-role cached prompts
  (`-26.9%` cold, `+4.5%` warm non-retry), while `fts5-claims` stayed `15.3%`
  cheaper than shared-tools and `21.3%` cheaper than per-role (`b586fe560279`,
  2026-12-03).
- [`q-006` · Slice 3 `gemma4:e2b` model check](../../field/customer-ops/runs/q-006.md) `[strength: cost + behavior: screened · n=5/scenario (20/arm, 80 runs) · 1 session · claude-haiku-5-5, gemma4:e2b]`:
  Haiku called optional `search_knowledge` `26/26` (`20/20` pass), whereas
  `gemma4:e2b` (`thinking: disabled`) called it `0/25` (`11/20` pass: `10/10`
  structured, `1/10` jargon traps) and thrashed under `retrieve-gate`'s `before`
  denial (`5.75` denials/run, `8/20` pass).
- [`q-009` · Slice 3 `fts5-prefetch` GPU sweep (`france` + `italy`)](../../field/customer-ops/runs/q-009.md) `[strength: cost + behavior: confirmed · n=10/scenario per GPU (80/arm, 240 runs) · 1 sweep across 2 GPUs · claude-haiku-5-5, gemma4:e2b-lab16k]`:
  pre-turn harness FTS5 prefetch lifted `gemma4:e2b-lab16k` from `52/80`
  (`65.0%`) to `69/80` (`86.3%`, `+21.3 pp`, `p = 0.0040`) and `mm-02-harbor-trap`
  from `2/20` to `20/20` (`10/10` on both `france` and `italy`, `p < 0.0001`) at
  `0.00` denials/run and `3.34×` lower API spend than all-Haiku (`79/80`), while
  `mm-01-acme-collision` (`9% VAT`) remained `9/20` vs. `10/20` (`p = 1.0000`).
- [`q-033` · Customer-ops Slice 5 (`D-09`) between-sessions glossary upkeep screen (`spain`)](../../field/customer-ops/runs/q-033.cloud-upkeep-screen.md) `[strength: cost + behavior: screened · n=5/scenario (20/arm, 60 runs) · 1 sweep on spain · claude-haiku-5-5]`:
  across clean alias merge, invalid enum (`tier=platinum`), global overwrite
  collision (`Juniper`), and dead-entry stale drift (`legacy-v1-daemon`),
  `code-first-gardener` passed `15/20` (`75.0%`, `$0.0000`/run, `0.0s`) —
  handling `up-01..up-03` cleanly (`15/15`) while missing `up-04-stale-drift`
  (`0/5`) — whereas both `llm-doc-gardener` (`20/20`, `$0.0003`/run, `2.9s`)
  and `llm-gardener-gated` (`20/20`, `$0.0004`/run, `2.7s`, `+25.0 pp` vs.
  `code-first-gardener`, `p = 0.0450`) pruned the stale entry while keeping
  `0` schema/collision leaks. Tradeoff: keep `code-first-gardener` at `$0`
  when only gating incoming proposals, and pair LLM gardening with
  `checkProposal()` (`llm-gardener-gated`) when stale-entry pruning is needed
  with structural safety guarantees.
- [`q-085` · Customer-ops Slice 5 (`D-09`) between-sessions glossary upkeep `n = 10` confirmation (`france`)](../../field/customer-ops/runs/q-085.upkeep-confirm.md) `[strength: cost + behavior: confirmed · n=10/scenario (40/arm, 120 runs) · 1 fresh sweep on france · claude-haiku-5-5]`:
  confirmed `q-033` at `n = 10` (`f9c1ba0b82e7`, `$0.0283` total):
  `llm-gardener-gated` (`40/40`, `100.0%`, `$0.0004`/run, `2.1s`, `0` denials)
  and `llm-doc-gardener` (`40/40`, `100.0%`, `$0.0003`/run, `2.1s`; `0.0 pp
  p = 1.0000`, `+1%` API cost, `0.99×` wall time) both pruned
  `up-04-stale-drift` (`10/10`) with `0` enum/collision leaks, beating
  `code-first-gardener` (`30/40`, `75.0%`, `$0.0000`/run, `0.0s`, `10/10` on
  `up-01..up-03` and `0/10` on `up-04`; `+25.0 pp p = 0.0003`). Tradeoff:
  `code-first-gardener` remains the `$0`/instant choice for incoming proposal
  gating, while `llm-gardener-gated` adds periodic stale-drift pruning at
  `$0.0004`/run with `checkProposal()` structural guarantees.

**Revisit when:** testing structured alias-override header formatting on
`gemma4:e2b-lab16k` (`mm-01` `9% VAT`), running `gemma4:e2b` with thinking
enabled on `retrieve-gate`, when stale notes describe un-instrumented facts that
no live tool call contradicts, or when caches go cold much more or less often
than in 1 batch of 10.
