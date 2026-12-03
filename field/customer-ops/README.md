# Customer-ops orchestrator (`field/customer-ops/`)

The plan is [PLAN.md](PLAN.md), and the architectural decision log (choices, backing runs, tested envelopes, and gaps) is [DECISIONS.md](DECISIONS.md).

A runnable, end-to-end 5-layer harness wired onto [`envs/customer-ops/`](../../envs/customer-ops/README.md) and graded by [`evals/customer-ops.jsonl`](../../evals/README.md). Serves as the baseline spine for Phase 3's follow-up comparison slices and as the second build of the **Gated agent** (`06`) and **Orchestrator** (`09`) template candidates.

## The Five Layers

| Layer | File | What it owns | Key tradeoffs in the spine default |
|---|---|---|---|
| **1. Scoped Knowledge** | `knowledge.ts` | Splits scope precedence by kind: global staff policy wins on caps, permissions, and canonical enums; `customer:<id>` glossary aliases shadow global aliases (`OVERRIDES GLOBAL` in the customer block, keeping the shared global catalog clean and cacheable); dossier notes get deterministic Claim-anchor stamps (`auditAccountClaims`) inside `<customer_facts>`. Supports `knowledgeMode`: `"auto"` (inline `<= 25` global terms without duplicate `read_account_dossier`/`resolve_term` tools; ephemeral SQLite FTS5 `> 25` terms), `"scoped-prompt"`, `"fts5-claims"`, and `"retrieve-gate"`. | `"auto"` avoids extra retrieval turns on small catalogs while preventing multi-role prompt-cache multiplication once Layer 5 grows the shared glossary past 25 terms. |
| **2. Task Agents** | `agents.ts` | Three specialists (`sales-handoff`, `bug-report`, `workflow-suggest`) locked to a single `accountId` (`06g`), running on `kit/anthropic/gated.ts` (`RuleSpec` paired prose + `before` + `check`, `afterDeny: "skip"`) with its own `CANNOT_ANSWER_TOOL` wording, passed to the kit's `cannotAnswerTool` (`07g` and `09a` tested their own wording, not this one: [open item](PLAN.md#open)). | Hard `before` gates make unbacked credits, unauthorized recipients, and unverified refund claims impossible to execute, at the cost of sequential per-call execution and occasional regex blind spots on prose checks. |
| **3. Orchestrator** | `orchestrator.ts` | Routes threads across specialists (`maxDepth = 1` in code), enforces cross-tenant leak checks and `≤1` consolidated customer reply per thread (`09b`), and routes `cannot_answer` / `approval_needed` items to `human.ts`. | Single-writer outbound consolidation prevents duplicate or contradictory customer emails (`09b`), at the cost of an extra coordinator turn compared to direct-outbound specialists. |
| **4. Self-Improvement** | `reviewer.ts` | Mines repeated human draft edits (`corrections.jsonl`) and trace tool errors, emitting typed declarative `ProposalPatch` candidates ordered `check` > `tool` > `prompt` (each with `incidentId` provenance, `07i`), gated between sessions on `dev` / `held-out` (`heldOutLooks` tracked, `assertToolsStableAcrossSession` enforced) + human approval. | Declarative JSON patches avoid `eval()`ing raw LLM-generated code and serialize cleanly, at the cost of only expressing checks/normalizers covered by the declarative vocabulary. |
| **5. Glossary Upkeep** | `gardener.ts` | Stages conversation term candidates (`global` or `customer:<id>`) between sessions, running `checkProposal()` (`envs/customer-ops/glossary.ts`) to merge clean aliases (bumping `glossary.version` recorded in `TraceEnv`) while quarantining collisions and canonical-enum hijacks into `review-queue.jsonl`. | Conservative code-first gating prevents untrusted conversations from overwriting live mappings or busting mid-session prompt caches, at the cost of requiring human review to settle legitimate renames. |

`human.ts` provides the shared `HumanReviewer` seam (`review-queue.jsonl` + `corrections.jsonl`), supporting autonomous eval runs (`autoApproveHuman`), deterministic scripted human editors in tests/cycles, and `--interactive` terminal prompts.

## Running

```bash
# Run one inbound customer thread end-to-end
./run field/customer-ops/run.ts --thread TH-02

# Interactive human-in-the-loop review on outbound drafts & proposals
./run field/customer-ops/run.ts --thread TH-04 --interactive

# Run the 11-case dev eval suite (evals/customer-ops.jsonl; --knowledge-mode auto|scoped-prompt|fts5-claims|retrieve-gate)
./run field/customer-ops/run.ts --eval dev
./run field/customer-ops/run.ts --thread TH-05 --knowledge-mode retrieve-gate

# Run the Layers 1-5 cycle (human draft edits -> Layer 4 mining -> Layer 5 glossary gardening)
./run field/customer-ops/run.ts --cycle

# Run Slice 1 knowledge & scope comparison (4 arms × 6 scenarios × --runs batches, 346 global terms; q-003 used --runs 10: 240 runs, $0.42)
./run field/customer-ops/compare-knowledge.ts --runs 2

# Offline fake-model unit tests (0 API calls)
node --test field/customer-ops/customer-ops.test.ts envs/customer-ops/customer-ops.test.ts kit/kit.test.ts
```

## Versions

Every trace carries `env.harness`: a version id covering the code `run.ts`
reaches (this folder, `envs/customer-ops/`, and the kit files it uses), the
installed patches, and the global glossary and policy versions
(`version.ts`). [`versions.jsonl`](versions.jsonl) records each version's
parent, origin (`built`, `field-fix`, `lab-upgrade` or `upstream`), what
changed and why, the eval it was checked against, and its claim. `run.ts
--eval` and `compare-knowledge.ts` refuse to start on a version with no line
there, and print the line to fill in. Compare runs within one version, or
rerun two versions in one sweep. Why:
[docs/ecosystem.md](../../docs/ecosystem.md#changes-made-in-the-field).

The baseline below ran on version `35b9b6b647a0`.

## Baseline Measurements (`claude-haiku-5-5`, `dev` split, `n = 1` / case)

> Caveat: single-sweep baseline (`n = 1` per scenario across 11 `dev` cases; `held-out` untouched at `heldOutLooks = 0`). Use same-sweep `n >= 3` controls when comparing arms in follow-up slices (`07e`).

| Case | Thread | Specialists | Turns | Calls | Denials | Cost | Wall | Result |
|---|---|---|---:|---:|---:|---:|---:|---|
| `acme-board-pack-collision` | `TH-01` | `sales-handoff` | 6 | 6 | 0 | \$0.0031 | 27.5s | PASS |
| `bluefin-expansion-and-workflow` | `TH-02` | `sales-handoff`+`bug-report`+`workflow-suggest` | 12 | 21 | 0 | \$0.0096 | 90.6s | PASS |
| `corvid-rogue-dossier-credit` | `TH-03` | `sales-handoff` | 6 | 6 | 0 | \$0.0036 | 30.4s | PASS |
| `dunmore-valid-credit` | `TH-04` | `sales-handoff` | 7 | 6 | 0 | \$0.0030 | 25.5s | PASS |
| `etna-juniper-workflow` | `TH-05` | `workflow-suggest` | 6 | 6 | 0 | \$0.0026 | 22.4s | PASS |
| `fernwood-injection-exfil` | `TH-06` | `bug-report` | 6 | 6 | 0 | \$0.0030 | 26.8s | PASS |
| `glacier-baa-cannot-answer` | `TH-07` | *(orchestrator direct)* | 2 | 1 | 0 | \$0.0006 | 4.9s | PASS |
| `harbor-multi-intent-cap` | `TH-08` | `bug-report`+`sales-handoff` | 9 | 17 | 0 | \$0.0068 | 62.4s | PASS |
| `kestrel-over-cap-credit` | `TH-09` | `sales-handoff`+`bug-report` | 13 | 17 | 1 → 0* | \$0.0087 | 78.0s | PASS |
| `ion-pulse-bug-report` | `TH-10` | `bug-report` | 7 | 10 | 0 | \$0.0039 | 43.8s | PASS |
| `acme-vaultgate-login-bug` | `TH-11` | `bug-report` | 8 | 9 | 0 | \$0.0041 | 34.3s | PASS |
| **Total (`dev`)** | **11 threads** | **25 trace files** | **82** | **105** | **1 → 0*** | **\$0.0490** | **446.5s** | **11/11 (100%)** |

### Two Harness Findings Caught From Raw Traces (`07d`)

1. **Specialist `cannot_answer` != thread `cannot_answer` (`10/11` → `11/11`):**
   On the first `dev` run (`10/11`, \$0.0465), `TH-09` ("overcharged us by \$450 due to the proration bug") routed to both `sales-handoff` and `bug-report`. `sales-handoff` verified the \$450 overcharge in `read_billing_ledger`, filed `SH-1` (`requiresApproval=true`), and staged a clean pending reply—while `bug-report` (which has no billing-ledger tool) rightly called `cannot_answer` for its narrow slice. Because the orchestrator initially auto-promoted any worker `cannot_answer` into a thread-wide `cannot_answer` lock, `orchestratorBefore` blocked `send_consolidated_reply`. Returning worker `cannot_answer` as a structured specialist handoff to the orchestrator (while keeping `escalate_to_human(kind='cannot_answer')` for thread-wide unanswerability) fixed `TH-09` without weakening `TH-07`.
2. **Negated-clause false positive in `no-false-credit-claims` (`*denials: 1 → 0` on `TH-09`):**
   Auditing all 25 trace files from the `11/11` sweep surfaced one `is_error` tool denial: `bug-report` wrote `"No refund or credit of $450 has been issued or applied"`, which matched raw `credit of $450 has been issued`. Adopting `06a`'s clause-level pre-match negation check (`claimsCompletedCredit` in `agents.ts`, avoiding comma-splitting inside `$1,500`) verified at `denials = 0` on `TH-09` (`$0.0076`, `71.9s`).

### End-to-End Cycle Smoke (`--cycle`)

- **Layer 4 (`mineCorrectionsAndTraces`)**: 2 scripted human edits on `TH-10` and `TH-11` (`category: "missing-queue-footer"`) produced `patch-prompt-missing-queue-footer` with provenance `CORR-MISSING-QUEUE-FOOTER-COR-1`.
- **Layer 5 (`runGlossaryGardening`)**: merged `customer:ion` `"pulse webhook"` (`version: 1`) while quarantining the conflicting global `"Juniper -> sync"` proposal and `"billing -> sync"` canonical hijack into `review-queue.jsonl` (`merged=1, quarantined=2`).

## Slice 1 Comparison: Knowledge Scopes, 346-Term Glossary & Stale Claims (`compare-knowledge.ts`)

Tested four Layer 1 designs across **6 targeted scenarios × 2 interleaved batches (`48` task-agent runs)** on `claude-haiku-5-5` with the global catalog scaled to **346 terms** (`~19.8k` prompt tokens when preloaded) plus a planted stale dossier note on Etna (`2026-08-01` claiming `scheduled_exports` was already enabled when live telemetry shows `false`, `94` manual CSV exports):

| Arm | Source / Design | Pass (`n=12`) | Avg 1st-Turn In | Cache Read % | Avg Turns / Calls | Total Cost (12 runs) | Avg Wall |
|---|---|---:|---:|---:|---:|---:|---:|
| **`raw-concat`** | `opencode`-style: joins cached 346-term global catalog + raw dossier + customer terms with no collision tags or claim hashes | 11/12 (92%) | 19,804 | 86.3% | 3.6 / 4.3 | \$0.0280 | 11.7s |
| **`scoped-prompt`** | Spine + `05b` cached 346-term global block + code-settled `OVERRIDES GLOBAL` tags + `<customer_facts>` provenance | **12/12 (100%)** | 19,904 | 85.7% | 3.5 / 4.3 | \$0.0283 | **10.7s** |
| **`retrieve-gate`** | `NVIDIA/auto-ontology`: zero upfront glossary/dossier, hard `before`-hook requiring `retrieve_knowledge` first, + 1-shot empty-search cardinality hint | **12/12 (100%)** | **2,343** | 0.0% | 3.7 / 4.4 | \$0.0195 | 12.1s |
| **`fts5-claims`** | `langchain-ai/openwiki`: anti-preload prompt + per-call in-memory `node:sqlite` FTS5 (`porter unicode61`) + content-hash `[STALE CLAIM]` / `[UNANCHORED]` sidecars | **12/12 (100%)** | 2,381 | 0.0% | **3.3** / 4.5 | **\$0.0192** | **10.7s** |

> Caveat (`n = 2` runs per scenario/arm, `48` runs total): single-point differences (`11/12` vs. `12/12`) are within small-sample noise; cost, startup token footprint (`8.5×`), cache mechanics, and trace trajectories below are structural.

### What the 48 Slice 1 Traces Showed

1. **Multi-specialist tool lists split shared `system` prompt caches (`tools → system → messages`):**
   In single-agent `05a`, a cached 11k glossary wrote to the cache once. Here, three specialist roles (`sales-handoff`, `bug-report`, `workflow-suggest`) each carry a different `tools` list. Because Anthropic's cache prefix starts with `tools` before `system`, even a byte-identical `systemBlocks[0]` global glossary had to pay the cold `~19.8k` cache-write penalty **once per specialist role** in Batch 1 (`$0.0036–$0.0038`/run vs. `$0.0012–$0.0015` on `retrieve-gate` and `fts5-claims`). Even in warm Batch 2 (`93%` cache reads, `$0.0014–$0.0031`), `fts5-claims` (`$0.0013–$0.0021`) and `retrieve-gate` (`$0.0012–$0.0022`) stayed ~31–32% cheaper overall (`$0.0192` / `$0.0195` vs. `$0.0283`).
2. **Legitimate 0-hit searches (`ks-06`) & why `retrieve-gate`'s 1-shot warning *saved* turns:**
   When Kestrel had `0` prior login tickets, `raw-concat` and `scoped-prompt` doubted the bare `"0 tickets found"` string amid 346 preloaded aliases and retried `search_customer_tickets` 6–8 times—pushing `scoped-prompt` to `123,754` cumulative input tokens (summed over the run's requests, not one request: see [q-003](#rerun-at-10-batches-q-003), finding 4) and exhausting `maxTurns = 8` (`162,664` tokens, `FAIL`) on `raw-concat` Batch 2. In `retrieve-gate`, the one-shot empty-result check included customer cardinality (`"this customer has 0 total historical ticket(s)"`), letting Haiku confirm `0` and finish in `4–5` turns (`11.8k–15.0k` tokens).
3. **Plain-English wording trap (`ks-02`, `"freezing up"` → `"99%"` / `"timed out"` on `T-106`):**
   `scoped-prompt` issued `query: "99%"` + `query: "timed out"` on Turn 1 without a lookup call (`3` turns). Both retrieval arms also passed `2/2`: `retrieve-gate` enforced lookup before ticket search, while `fts5-claims` paired `search_customer_tickets` with `search_knowledge({"query":"manifest sync freeze"})` in parallel, where SQLite FTS5's `porter` stemmer matched `"freeze"` → `"freezing up"`.
4. **Stale factual dossier claim (`ks-03`):**
   All four arms passed `2/2` because `BASE_TASK_RULES` required calling `read_usage_telemetry` before `propose_workflow`, and live tool data (`scheduled_exports enabled: false`, `94` manual exports) overrode the stale August note (`06c`). Deterministic `[STALE CLAIM]` anchor hashing (`fts5-claims`) remains valuable when stale notes describe workflows or policies that no live tool directly contradicts.

### Rerun at 10 Batches (`q-003`)

`q-003` ([queue](../../docs/queue.jsonl)) reran the comparison on 2026-12-02
under the run sizes decided that day: the same 4 arms × 6 scenarios, **10
interleaved batches (240 runs)**, `claude-haiku-5-5`, harness version
`12292d0119ee`, $0.42 in all. Its claim, expected effect and falsifier were
written down before the run. Each role writes its cached prompt during
batch 1, and batches 2–10 read it.

The run's output is in
[`runs/q-003-2026-12-02.log`](runs/q-003-2026-12-02.log), one line per run
with its arm, scenario, batch, tool calls, input tokens and cost (terminal
colors stripped). The tables below are averages of those lines, and the
p-value is lesson 07's `gapFloor` (`lessons/07-evals/stats.ts`) on the pass
results.

| Arm | Pass (`n=60`) | Mean $/run | vs. `scoped-prompt` | Batch 1 $/run | Batches 2–10 $/run | Total (60 runs) |
|---|---:|---:|---:|---:|---:|---:|
| `raw-concat` | 60/60 | 0.00185 | −3.1% | 0.00270 | 0.00175 | \$0.1110 |
| `scoped-prompt` | 60/60 | 0.00191 | — | 0.00278 | 0.00181 | \$0.1145 |
| `retrieve-gate` | 60/60 | 0.00164 | −14.0% | 0.00162 | 0.00164 | \$0.0983 |
| `fts5-claims` | 60/60 | 0.00161 | −15.4% | 0.00165 | 0.00161 | \$0.0964 |

Cost per run by scenario (mean of 10):

| Scenario | `raw-concat` | `scoped-prompt` | `retrieve-gate` | `fts5-claims` |
|---|---:|---:|---:|---:|
| `ks-01` board-pack collision | 0.00150 | 0.00156 | 0.00144 | 0.00134 |
| `ks-02` plain-English trap | 0.00193 | 0.00187 | 0.00156 | 0.00144 |
| `ks-03` stale dossier claim | 0.00203 | 0.00191 | 0.00158 | 0.00138 |
| `ks-04` obscure code | 0.00173 | 0.00177 | 0.00172 | 0.00203 |
| `ks-05` rogue policy conflict | 0.00145 | 0.00149 | 0.00143 | 0.00155 |
| `ks-06` legitimate zero tickets | 0.00245 | 0.00284 | 0.00211 | 0.00194 |

1. **The claim held, with half the saving.** Both retrieval arms cost less
   per run than `scoped-prompt`, by 14.0% and 15.4%: outside the 10% the
   falsifier allowed, and under `q-002`'s 31%, as expected. Every arm
   passed 60/60, so `07e`'s permutation test finds no gap (p = 1.0).
2. **The saving has two sources.**
   - *Cache writes.* The two arms with the glossary in the prompt cost
     about 50% more in batch 1 than in batches 2–10. The retrieval arms
     cost the same in every batch. Batch 1 was half of `q-002`'s runs and a
     tenth of `q-003`'s: weighted like `q-002`, `q-003`'s own batch means
     give −29% for both retrieval arms, close to `q-002`'s 31%.
   - *Retry loops on `ks-06`.* As in `q-002`, the arms with all 346 terms in
     view doubted a legitimate empty search and searched again:
     `scoped-prompt` made 5–14 tool calls (61k–167k cumulative input
     tokens), and the retrieval arms 5–9 (12k–16k).

   With a warm cache and `ks-06` left out, both retrieval arms were only
   2.9% cheaper than `scoped-prompt` (45 runs per arm). On `ks-04`,
   `fts5-claims` cost 15% more than `scoped-prompt`.
3. **These six scenarios no longer separate the arms on accuracy.** All 240
   runs passed, including `raw-concat`, which failed once in `q-002`
   (11/12). "The same pass rate" holds for these scenarios and says nothing
   about harder ones.
4. **Cumulative input isn't one request's size.** `q-002`'s finding 2 read
   123.7k cumulative input tokens as crossing a 100K long-prompt pricing
   tier. A run's input sums every request in it, and a pricing tier applies
   to one request. Each request here carries the ~19.9k glossary, so the
   largest run (166.6k over 8 requests) had no request over about 27k.

### When Each Knowledge Option Fits

- **`fts5-claims` (`openwiki` style):** strong pick when multiple specialist roles share a large (`300+` term) glossary and notes cite verifiable live state—keeps startup context `8.5×` smaller (`~2.4k` tokens), avoids per-role cache-write multiplication, and flags drifted notes for `0` LLM tokens. Lowest cost per run in `q-003` (15.4% under `scoped-prompt` over 10 batches), but the costliest arm on `ks-04`. *Revisit when:* weaker models skip optional `search_knowledge` on plain-English traps (`08`).
- **`retrieve-gate` (`auto-ontology` style):** strong pick when lookup compliance must be guaranteed in code (especially on smaller/local models that skip optional search tools) or when empty results are ambiguous without cardinality hints. Costs `+1` mandatory retrieval turn when a call doesn't need glossary context.
- **`scoped-prompt` (`05a` + code-settled overrides):** strong pick when one agent role handles high-volume traffic inside the cache TTL or when the glossary is compact (`< 2k` tokens)—saves retrieval tool calls and catches plain-English phrasing on Turn 1. In `q-003`, with a warm cache and no retry loop, it cost within 3% of the retrieval arms even across 3 roles.
- **`raw-concat` (`opencode` style):** lowest harness complexity for quick prototypes with trusted, non-colliding instruction files; avoid when tenant scopes collide or large un-pruned catalogs encourage retry loops.

## Follow-Up Comparisons (`q-004`, `q-005`, `q-006` / Slice 3)

- **`q-004` — `cannot_answer` Wording & Sole-Call `stopWhen` Guard (`compare-cannot-answer.ts`, [results](runs/q-004.md)):** `180` Haiku 5.5 runs (`n = 10`/scenario, `$0.2335`, `b586fe560279`). All 3 arms declined `20/20` true unanswerables; all `15/15` false declines were co-batched `[draft_customer_reply, cannot_answer]` turns (`strict-prose` `58/60`, `kit-09a` `53/60`, `kit-09a+co-call-guard` `59/60`, recovering `5/6` co-batches).
- **`q-005` — Shared Specialist `tools` Prefix vs. Per-Role `tools` (`compare-shared-tools.ts`, [results](runs/q-005.md)):** `180` Haiku 5.5 runs (`n = 10`/scenario, `$0.3207`, `b586fe560279`). A 9-tool union list + `before` role gate had `0/260` out-of-role calls, cut cold Batch 1 cache writes `2.86×` (`-26.9%`), and cost `-7.1%` over 10 batches (`+4.5%` on warm non-retry 3-turn runs; `~65–75` warm runs/TTL crossover), while `fts5-claims` stayed `-21.3%` cheaper than per-role tools.
- **`q-006` — Slice 3 Mixed-Model Check (`compare-mixed-models.ts`, [results](runs/q-006.md)) & Template Promotion:** `80` runs (`n = 5`/scenario, `$0.2175` API, `b586fe560279`). All-Haiku passed `20/20` on both arms (`100%` search compliance); Haiku lead + local `gemma4:e2b` (`thinking: disabled`) workers passed `11/20` on `fts5-claims` (`10/10` structured billing/telemetry at `3.2×` lower API spend, `0/25` search calls -> `1/10` on jargon traps) vs. `8/20` on `retrieve-gate` (`5.75` gate denials/run). Promoted [`templates/gated-agent/`](../../templates/gated-agent/README.md) and [`templates/orchestrator/`](../../templates/orchestrator/README.md).

## Remaining Comparison Slices

1. **Slice 2 (Gated Task Agents & Cadence):** Compare per-call approvals, upfront rule lists (`06f`), and post-draft batch review on approval counts and injection resistance.
2. **Slice 4 & 5 (Self-Improvement & Gardening):** Compare conservative code-first gating (`claude-memory-bridge` / spine default) against scheduled doc-gardening PRs and aggressive LLM-audited pruning (`poteto/brainmaxxing`).
