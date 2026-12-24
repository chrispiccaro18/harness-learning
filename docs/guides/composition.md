# Composition: when is one agent not enough?

**The question:** when should a harness stay a single agent, when should it
split into an orchestrator and subagents, how should findings cross the
boundary, and when does forking or mixing models pay off?

**Short answer:** stay single-agent when the whole task fits cleanly in one
context window. When reading volume crowds the window, use **parallel
read-only subagents + a single writer** with a structured handoff schema and a
machine-readable way out (`cannot_answer`). Cap delegation depth in code, never
let parallel writers share global constraints without isolation, treat
cached-prefix forks as discounted rather than free, and offload bounded
tool lookups to a local model behind forgiving tools when API cost matters.

## Single agent vs. readers+writer vs. parallel writers

Measured on the 18-bug shared desk triage (`09b`, `claude-haiku-5-5`, 4 areas,
6 customers spanning multiple areas, global rules: ≤1 email/customer and ≤2 P0
escalations, `n = 2`/arm):

| shape | use it when | avoid it when | measured (`09b`, `n = 2`/arm) |
|---|---|---|---|
| **Single agent** | Everything fits in one context window and one model can do the job. | Reading-heavy subtasks would bloat the main context or push you into a higher price tier. | **seen in 2 of 2**, **0.0** contradictions, `16,339` max/total in, **$0.00350**, `19.0s`. |
| **Parallel readers + single writer** | Reading-heavy work benefits from parallel context isolation, and a single writer must enforce global invariants. | The task is small enough that coordination overhead costs more than reading in one window. | **seen in 2 of 2**, **0.0** contradictions, **`6,748`** max agent in (`2.4×` smaller), `22,283` total in, `$0.00501` (`1.43×`), `24.2s`. |
| **Parallel writers** | Write targets are strictly disjoint or isolated (e.g. separate worktrees with a merge step). | Writers share global caps or overlapping entities (customers, budgets, shared files). | **seen in 0 of 2**, **8.0** contradictions/run (`6.0` dup emails + `4.0/2` P0s), `35,171` total in, `$0.00646` (`1.85×`), `8.2s`. |

## Handoff format & worker way out

Measured on Corvid Labs' 5 open bugs + exact `YYYY-MM-DD` opened dates (`09a`,
`n = 2`/arm):

| handoff | use it when | avoid it when | measured (`09a`, `n = 2`/arm) |
|---|---|---|---|
| **Prose summary** | Only high-level gist matters and losing exact fields is acceptable. | The lead needs exact IDs, dates, counts, or structured fields. | **seen in 0 of 2**, `0.0/5` dates kept, `352` lead in, `$0.00112`. |
| **Structured handoff** (explicit line/JSON schema) | You want context isolation without losing specific fields across the boundary. | You haven't decided which fields the lead actually needs. | **seen in 2 of 2**, **5.0/5** dates kept, **`300`** lead in (`15×` smaller than single's `4,502`), `$0.00103`. |
| **Sanctioned way out (`cannot_answer`)** | A worker's brief or tools might lack what the task requires and the orchestrator needs a machine-readable decline signal. | No false declines in our runs (seen in 0 of 2 on the answerable task). | **seen in 2 of 2** structured declines (`reason: "cannot_answer"`) on unanswerable vs. seen in 0 of 2 structured (prose-only) without it. |

## Cached-prefix forks vs. fresh subagents

Measured on 3 parallel desk questions over a ~4.2k-token cached parent
snapshot (`09c`, `claude-haiku-5-5`, `n = 1` batch of 3):

| option | use it when | avoid it when | measured (`09c`, `n = 1` batch of 3) |
|---|---|---|---|
| **Cached-prefix fork** | Subagents genuinely need the parent's already-loaded context and run within the cache TTL. | The subtask is self-contained and tool-driven, or output tokens dominate. | **seen in 3 of 3**, `96.8%` cache read (`16,664/17,216`), `1,248` out, **`$0.00085`** (79% of fresh, + `$0.00065` warm write), `3.5s`. |
| **Fresh subagent** | The subtask only needs a brief + tools; avoids carrying irrelevant parent context and often emits shorter output. | Every worker would have to re-read the same large document set from scratch. | **seen in 3 of 3**, `8,118` in, `518` out, **`$0.00107`**, `3.0s`. |

## Mixing models (frontier lead + local worker)

Measured on a two-part desk lookup (`09d`, `n = 2`/arm):

| split | use it when | avoid it when | measured (`09d`, `n = 2`/arm) |
|---|---|---|---|
| **Single Claude** | Latency and simplicity matter most and the task is small. | High-volume bounded lookups where API spend dominates. | **seen in 2 of 2**, `$0.00039`, `4.1s`. |
| **Claude lead + Claude workers** | You need context isolation and frontier-model reasoning inside workers. | Bounded lookups that don't need frontier reasoning in the worker. | **seen in 2 of 2**, `$0.00054`, `8.4s`. |
| **Claude lead + local Ollama workers (`gemma4:e2b`, `thinking: disabled`)** | Workers do bounded lookups behind forgiving/task tools (`08c`) and API cost or data locality matters. | Workers need open-ended `bash`, multi-step reasoning, or strict schema decoding. | **seen in 2 of 2**, **`$0.00012`** (`3.3×` cheaper than single, `4.5×` cheaper than `claude+claude`), `8.9s` (`5.9s` warm). |

## If cost doesn't matter

Stay single-agent until context size or parallelism forces a split; then use
parallel Claude readers + a single Claude writer with a structured handoff
schema, `cannot_answer`, and a hard `maxDepth` cap in code.

## Rules either way

- **Cap delegation depth in code (`maxDepth`).** Don't rely on prompt prose to
  stop recursive spawning; reject `depth >= maxDepth` with an `is_error` tool
  result so the worker falls back to finishing the job (`09a`).
- **Pass plain text or structured data across provider boundaries.** Never
  forward raw Ollama message histories (unsigned thinking blocks) into
  Anthropic (`08a`, `09d`).
- **Never hot-install mined tools mid-session.** Mutating `tools` mid-session
  invalidates prompt caches and thinking blocks (`01d`). Mine traces between
  sessions, verify proposals against an eval suite, and require human approval
  — in `09e`, the eval gate rejected a plausible search-tool change that did
  not reduce tool calls or improve pass rate on Haiku 5.5 (`24` vs. `22` calls,
  seen in 4 of 4 cases at `n = 1` each on both).
- **Hand off rules and eval cases, not prototype code.** When moving from a
  loose prototype to a gated production agent, transfer the deterministic
  checks and eval suite (`HandoffBundle`, `09e`).

- **Scope worker `cannot_answer` to the worker's slice, and only halt via
  `stopWhen` when `cannot_answer` is called alone.** A specialist declining its
  slice (e.g. `bug-report` lacking billing-ledger access on `TH-09`) should
  return a structured handoff to the orchestrator rather than locking out sibling
  specialists. Inside the worker loop (`q-004`, `180` runs on Haiku 5.5),
  halting unconditionally on `cannot_answer` dropped co-batched
  `draft_customer_reply` calls even after prior turns had committed credits
  (`4/10` on mixed-intent asks under `09a` wording; `2/10` dummy `"Not
  applicable"` co-calls under strict prose); restricting `stopWhen` to sole-call
  `cannot_answer` turns recovered `5/6` co-batches (`59/60`).
- **Keep local-model workers on self-contained structured tools, or pre-retrieve
  jargon in code (`q-006`).** In Customer-ops Slice 3 (`80` runs, Haiku lead +
  `gemma4:e2b` `thinking: disabled` workers), local workers passed `10/10` on
  structured billing/telemetry threads at `3.2×` lower Anthropic API cost
  (`$0.0249` vs. `$0.0801`), skipped optional `search_knowledge` in `25/25`
  invocations (`1/10` on glossary/collision traps), and thrashed on
  `retrieve-gate` `before`-hook denials (`5.75` denials/run, `8/20` vs. `11/20`).

## Evidence

- [09 · Composition](../../lessons/09-composition/README.md) `[strength: mechanism + cost: preliminary + behavior: preliminary · n=1–2/arm · 1 session · claude-haiku-5-5, gemma4:e2b]`:
  `a` (handoff loss & way out at `n = 2`/arm, deterministic recursion cap), `b`
  (readers vs. writers at `n = 2`/arm), `c` (cached-prefix forks vs. fresh
  subagents, `n = 1` batch of 3), `d` (Claude lead + Ollama `gemma4:e2b`
  workers at `n = 2`/arm), and `e` (trace mining + between-sessions eval gate,
  `n = 1` sweep of 4 cases).
- [`q-004` · `cannot_answer` wording & co-call guard](../../field/customer-ops/runs/q-004.md) `[strength: mechanism + cost + behavior: confirmed · n=10/scenario (60/arm, 180 runs) · 1 session · claude-haiku-5-5]`:
  `strict-prose` (`58/60`), `kit-09a` (`53/60`), and `kit-09a+co-call-guard`
  (`59/60`) across 2 unanswerable and 4 answerable near-miss/mixed briefs.
- [`q-006` · Customer-ops Slice 3 mixed-model check](../../field/customer-ops/runs/q-006.md) `[strength: cost + behavior: screened · n=5/scenario (20/arm, 80 runs) · 1 session · claude-haiku-5-5, gemma4:e2b]`:
  all-Haiku (`20/20`) vs. Haiku lead + `gemma4:e2b` workers under `fts5-claims`
  (`11/20`, `$0.0012`/run API) and `retrieve-gate` (`8/20`, `5.75` denials/run).
- [`q-007` · Customer-ops single-gated vs. 4-agent orchestrator shapes](../../field/customer-ops/runs/q-007.md) `[strength: cost + behavior: screened · n=5/thread (55/shape, 165 runs) · 1 session · claude-haiku-5-5]`:
  over the `346`-term glossary and `11` `dev` threads (`8` single-intent + `3`
  multi-intent), `single-gated` (`templates/gated-agent/`), `orchestrator-v2`
  (`templates/orchestrator/` + `q-004` sole-call `stopWhen`), and `v1-spine`
  tied at `53/55` (`96.4%`, `p = 1.0000`), while `single-gated` cut cost
  `-73.2%` vs. `v1-spine` (`$0.00108` vs. `$0.00405`/thread) and `-49.1%` vs.
  `orchestrator-v2` (`$0.00213`), cut turns `-51.6%`/`-47.0%` (`3.58` vs.
  `7.40`/`6.76`), reached `89.0%` cache reads and `pass^5 = 10/11`, and had
  `0/55` missed multi-intent artifacts. Tradeoff: `orchestrator-v2` still wins
  when offloading specialist roles to cheaper local GPUs (`q-009`/`q-011`) or
  when tasks outgrow a single context window.
- [`q-024` · Customer-ops `single-gated` vs. orchestrator `n = 10` confirmation & sole-call `stopWhen`](../../field/customer-ops/runs/q-024.md) `[strength: cost + behavior: confirmed · n=10/thread (110/shape, 330 runs) · 1 session · claude-haiku-5-5]`:
  upgrading `agents.ts` to sole-call `cannot_answer` halting (`f9c1ba0b82e7`,
  `0/330` co-batched drops, `0/330` false declines) and re-running at `n = 10`
  confirmed `q-007`: `single-gated` passed `109/110` raw (`99.1%`, `110/110`
  audited, `30/30` multi-intent, `p = 1.0000`) vs. `v1-spine` (`110/110`) and
  `orchestrator-v2` (`109/110`), while cutting mean API cost `-73.1%` vs.
  `v1-spine` (`$0.00108` vs. `$0.00402`/thread) and `-49.9%` vs.
  `orchestrator-v2` (`$0.00216`), turns `-49.8%`/`-46.1%` (`3.69` vs.
  `7.35`/`6.85`), and wall time `-69.0%`/`-37.4%` (`11.4s` vs. `36.8s`/`18.2s`).

- [`q-035` · Spygame Surface A (`headless-gated`) Monitor cadence screen (`spain`)](../../field/spygame/runs/q-035.spygame-s05-monitor.md) `[strength: cost + behavior: screened · n=5 matched seeds (15 fights) · 1 sweep on spain · claude-haiku-5-5]`:
  comparing three read-only Monitor cadences on Surface A (`seeds 42..46`),
  `triggered-monitor` (`4/5` wins, `$0.0062`/fight, `$0.0077`/win, `56.9s`,
  `12` `ux_mismatch` findings) tied `always-monitor` on wins (`4/5`,
  `p = 1.0000`) while cutting cost/fight `-21.5%` (`$0.0062` vs. `$0.0079`)
  and wall time `-18.7%` (`56.9s` vs. `70.0s`). Tradeoff: `always-monitor`
  surfaced `2` `game_bug` findings (plus `6` `ux_mismatch`, `3` `observation`)
  on steps `triggered-monitor` skipped, while `code-only-monitor` cut cost
  `-53%` (`$0.0029`/fight, `3/5` wins) at `2` `ux_mismatch` findings.
- [`q-091` · Spygame Surface A (`headless-gated`) Monitor cadence `n = 10` confirmation (`italy`)](../../field/spygame/runs/q-091.monitor-confirm.md) `[strength: cost + behavior: confirmed · n=10 matched seeds (30 fights) · 1 sweep on italy · claude-haiku-5-5]`:
  across `seeds 42..51` (`$0.2035` total, harness `38ffa085069b`),
  `triggered-monitor` (`7/10` wins, `$0.0054`/fight, `$0.0077`/win, `64.4s`,
  `58` monitor calls, `1` `game_bug` + `13` `ux_mismatch`) matched
  `code-only-monitor` (`7/10` wins, `$0.0031`/fight, `$0.0045`/win, `51.9s`,
  `0` calls, `0/7/0/0/0`) and stayed within noise of `always-monitor` (`6/10`
  wins, `-10.0 pp p = 1.0000`, `$0.0118`/fight, `$0.0198`/win, `102.8s`, `216`
  calls), cutting mean cost/fight `-54.2%` (`always-monitor` `+120%` cost,
  `1.60×` wall time). However, `always-monitor` tripped `q-091`'s
  pre-registered `>= 2×` findings falsifier by surfacing `36` non-observation
  findings (`9` `game_bug` + `27` `ux_mismatch`, plus `7` `observation`) vs.
  `14` on `triggered-monitor` (`2.57×`, with `seed=49` alone logging `bug:4/ux:10`
  over `30` calls) — leaving `triggered-monitor` cheaper for routine sweeps
  while flagging `q-091`'s `80` archived traces on `spain` for precision audit
  between real bugs and per-step noise.
- [`q-038` · Customer-ops `cloud-shapes-screen` on `spain`](../../field/customer-ops/runs/q-038.cloud-shapes-screen.md) `[strength: cost + behavior: screened · n=5/thread (55/shape, 165 runs) · 1 sweep on spain · claude-haiku-5-5]`:
  re-checking `q-024`'s confirmed `DC-01` `single-gated` tradeoff through
  `rioja`'s Haiku-only `cloud-sweep` pipeline on `spain` (`11` dev threads,
  `346`-term glossary, `f9c1ba0b82e7`), `single-gated` (`53/55`, `96.4%`,
  `$0.0012`/run, `9.8s`, `0` co-batched `cannot_answer` drops) tied
  `orchestrator-v2` (`53/55`, `96.4%`, `$0.0021`/run, `14.8s`; `0.0 pp`,
  `p = 1.0000`) and stayed within noise of `v1-spine` (`55/55`, `100.0%`,
  `$0.0040`/run, `30.3s`; `-3.6 pp`, `p = 0.4828`), cutting mean API cost
  `-45.8%` vs. `orchestrator-v2` (`-70.7%` vs. `v1-spine`) and wall time
  `-33.8%` (`-67.7%` vs. `v1-spine`).
- [`q-073` · Customer-ops `shapes` regression on `spain`](../../field/customer-ops/runs/q-073.shapes.md) `[strength: cost + behavior: screened · n=5/thread (55/shape, 165 runs) · 1 sweep on spain · claude-haiku-5-5]`:
  re-running `compare-shapes.ts` on `spain` (`11` dev threads, `346`-term glossary,
  `f9c1ba0b82e7`, `$0.4017` total; note: launched under `sc-012`'s queue slot
  before `#270` guarded unscripted cloud candidates, so it replicated `q-024`/`q-038`
  rather than testing `sc-012`), `single-gated` (`55/55`, `100.0%`,
  `$0.0011`/run, `8.5s`, `3.58` turns, `88.6%` cache read, `0` denials) tied
  `orchestrator-v2` (`55/55`, `100.0%`, `$0.0022`/run, `14.8s`, `6.87` turns,
  `77.2%` cache read; `0.0 pp`, `p = 1.0000`) and stayed within noise of
  `v1-spine` (`54/55`, `98.2%`, `1×` `TH-11` false `cannot_answer` decline,
  `$0.0040`/run, `30.3s`, `7.40` turns, `0.0%` cache read; `+1.8 pp`,
  `p = 1.0000`), cutting mean API cost `-49.8%` vs. `orchestrator-v2` (`-73.0%`
  vs. `v1-spine`) and wall time `-42.7%` (`-72.0%` vs. `v1-spine`).
- [`q-057` · `sc-017` + `sc-019` separate reviewer & disprove-vs-confirm framing screen (`spain`)](../../scripts/sweeps/runs/q-057.reviewer-framing.md) `[strength: cost + behavior: screened · n=5/task (25 runs/arm, 75 runs) · 1 sweep on spain · gpt-5.4-mini]`:
  on `envs/repo-ops/`'s 5 coding tasks (`$0.7143` total), a fresh-context
  read-only `confirm-reviewer` (`15/25`, `60.0%`, `$0.0084`/run, `10.8s`)
  rubber-stamped `10/11` buggy drafts (`1/11` caught, `0/14` false alarms) and
  added `+45%` cost vs. `writer-only` (`16/25`, `64.0%`, `$0.0058`/run,
  `7.0s`). Framing the reviewer to disprove (`disprove-reviewer`) jumped
  bug-catch recall to `6/8` (`75.0%`) and lifted net pass rate to `19/25`
  (`76.0%`, `+12.0 pp` vs. `writer-only` `p = 0.5317`, `+16.0 pp` vs.
  `confirm-reviewer` `p = 0.3615`) with `0/17` regressions, trading `13/17`
  (`76.5%`) false-alarm revision rounds and `2.47×` API cost (`$0.0143`/run,
  `17.7s`).
- [`q-058` · `sc-018` multi-model read-only quorum reviewer screen (`spain`)](../../scripts/sweeps/runs/q-058.quorum-review.md) `[strength: cost + behavior: screened · n=5/task (25 runs/arm, 100 runs) · 1 sweep on spain · gpt-5.4-mini, claude-haiku-5-5]`:
  pairing `gpt-5.4-mini` and `claude-haiku-5-5` as fresh read-only reviewers on
  `envs/repo-ops/` (`$1.4820` total): `quorum-unanimous` (`21/25`, `84.0%`,
  `$0.0145`/run, `20.5s`) cut false alarms >3× vs. same-model `single-disprove`
  (`4/14` = `28.6%` vs. `14/15` = `93.3%`, saving enough revision churn to cost
  less than `single-disprove`'s `$0.0155`/run) while retaining `10/11` (`90.9%`)
  bug recall and `0/14` regressions. Single `cross-model-haiku` (`23/25`,
  `92.0%`, `$0.0120`/run = `-23%` vs. `single-disprove`, `10/17` false alarms)
  matched `quorum-any` (`23/25`, `$0.0173`/run, `15/17` false alarms; `+16.0 pp`
  vs. `single-disprove` `19/25`, `p = 0.2382`).
- [`q-080` · `sc-018` multi-model read-only quorum reviewer `n = 10` confirmation (stitched `italy` + local top-up)](../../scripts/sweeps/runs/q-080.quorum-review-confirm.md) `[strength: cost + behavior: confirmed · n=10/task (50 runs/arm, 200 runs) · 1 stitched sweep (batches 1-7 italy + 8-10 top-up) · gpt-5.4-mini, claude-haiku-5-5]`:
  across `200` paired `envs/repo-ops/` runs (`$2.9278` matched spend; `gpt-5.4-mini`
  writer), `quorum-unanimous` (`45/50`, `90.0%`, `$0.0153`/run, `24.1s`) cut
  false alarms `-50.0 pp` vs. same-model `single-disprove` (`16/34 = 47.1%` vs.
  `33/34 = 97.1%`, `p = 0.0002`) while catching `15/16` (`94%`) bugs, fixing
  `11/16` (`69%`), and causing `0/34` (`0.0%`) broke-passing regressions
  (`single-disprove`: `38/50` = `76.0%`, `3/34` regressions; `+14.0 pp` pass
  rate `p = 0.1092`). Single `cross-model-haiku` tied `quorum-unanimous` at
  `45/50` (`90.0%`, `+14.0 pp p = 0.1130`) at lowest API cost (`$0.0112`/run =
  `-27%`, `17/17` caught, `13/17` fixed, `18/33 = 54.5%` false alarms, `1/33`
  regression, `24.9s` median / `36.4s` mean skewed by one `627.8s` spike).
  By contrast, `quorum-any` inverted its `q-058` rank (`40/50` = `80.0%`,
  `$0.0168`/run, `32/36 = 88.9%` false alarms, `5/36` regressions on
  `ro-01`/`ro-03`) — showing that OR-ing two adversarial reviewers amplifies
  false-positive rewrite churn, whereas unanimous cross-family agreement or a
  single cross-family reviewer cuts false alarms without sacrificing recall.
- [`q-081` · `sc-017` + `sc-019` disprove-vs-confirm reviewer framing `n = 10` confirmation (`spain`)](../../scripts/sweeps/runs/q-081.reviewer-framing-confirm.md) `[strength: cost + behavior: confirmed · n=10/task (50 runs/arm, 150 runs) · 1 fresh sweep on spain · gpt-5.4-mini]`:
  confirming `q-057` on `envs/repo-ops/` (`$1.3884` total), same-model
  `disprove-reviewer` caught `15/17` (`88.2%`) buggy initial drafts vs.
  `confirm-reviewer`'s `2/15` (`13.3%`, rubber-stamping `13/15`), yet
  triggered `25/33` (`75.8%`) false alarms and `3/33` (`9.1%`) `broke_passing`
  regressions (`ro-01`, `ro-03`) that erased all `3/17` bug fixes (`ro-06`),
  leaving net pass rate at `33/50` (`66.0%`, `0.0 pp` vs. `writer-only` `33/50`,
  `p = 1.0000`; `-6.0 pp` vs. `confirm-reviewer` `36/50`, `p = 0.6713`) at
  `2.29×` API cost (`$0.0135` vs. `$0.0059`/run; `confirm-reviewer` `$0.0083`)
  and `2.37×` wall time (`24.2s` vs. `10.2s`; `confirm-reviewer` `14.5s`).
  Combined with `q-080`, disprove framing improves bug detection (`15/17`)
  while needing cross-family or unanimous filtering (`45/50`, `0` regressions)
  to prevent false-alarm rewrites from erasing net gains.
- [`q-089` · `sc-020` fresh-branch review with human-gated callout filter screen (`spain`)](../../scripts/sweeps/runs/q-089.review-branch.md) `[strength: cost + behavior: screened · n=5/PR (20 runs/arm, 80 runs) · 1 sweep on spain · claude-haiku-5-5]`:
  across 4 multi-turn `envs/repo-ops/` PRs (`2` with author-rationalized bugs +
  `2` clean PRs with intentional operational changes, `$0.2235` total), all 4
  arms hit a `20/20` (`100.0%`) accuracy ceiling (`fixedBug=10/10`,
  `brokePassing=0/10`, `0.0 pp p = 1.0000`), leaving `same-session`
  (`$0.0022`/run, `6.7s`, `25,806` avg review cache-read tokens) cheapest and
  fastest overall. Among fresh-branch arms (dropping coding-session cache to
  `5,037–5,833` cache-read tokens for context independence),
  `fresh-branch-gated` (`submit_review` from one 8-category taxonomy +
  deterministic `gateReviewSummary` skipping empty fix turns) cut API cost
  `-34%` vs. `fresh-branch-prose-split` (`$0.0023` vs. `$0.0035`/run, `0.48×`
  wall time `8.4s` vs. `17.5s`) and `-25%` vs. `fresh-branch-raw` (`$0.0031`/run,
  `0.64×` wall time `13.0s`).
- [`q-094` · `sc-020` fresh-branch review with human-gated callout filter `n = 10` confirmation (`france`)](../../scripts/sweeps/runs/q-094.review-branch-confirm.md) `[strength: cost + behavior: confirmed · n=10/PR (40 runs/arm, 160 runs) · 1 fresh sweep on france · claude-haiku-5-5]`:
  confirmed `q-089`'s structured merge-back cost & latency savings at `n = 10`
  (`$0.4474` total) while keeping the 4-way `40/40` (`100.0%`) accuracy ceiling
  (`fixedBug=20/20`, `brokePassing=0/20`, `0.0 pp p = 1.0000`), leaving
  `same-session` (`$0.0022`/run, `6.8s`, `25,560` avg review cache-read tokens)
  cheapest and fastest overall (`1` unnecessary fix turn on clean `rb-04`).
  Among fresh-branch arms (`5,344–6,203` review cache-read tokens),
  `fresh-branch-gated` (`$0.0023`/run, `8.5s`) cut API cost `-36%` vs.
  `fresh-branch-prose-split` (`$0.0036`/run, `18.0s` = `0.47×` wall time) and
  `-24%` vs. `fresh-branch-raw` (`$0.0030`/run, `13.0s` = `0.66×` wall time),
  within `+3%` API cost and `1.26×` wall time of `same-session`; off-ceiling
  context-independence accuracy remains untested.

**Revisit when:** tasks exceed a single model's context window (making
`readers-writer` outperform `single` on accuracy, not just context size),
another model family runs `compare-shapes.ts`, parallel writers are tested
with worktree isolation + automated merge checks, `q-080` is re-run
un-stitched in a single sweep (or reversed with a `claude-haiku-5-5` writer),
`q-081` is paired with deterministic test-execution filtering, or
`compare-review-branch.ts` is tuned off its `20/20` (`q-089`) / `40/40`
(`q-094`) Haiku ceiling (harder author-rationalized bugs or anchoring-prone
models like `gpt-5.4-mini`) to separate fresh-branch vs. `same-session`
accuracy, or `q-091`'s `80` archived traces on `spain` are audited to
separate real `game_bug` recall from per-step `always-monitor` noise (or
Monitor cadence is tested on Surface C `vision-raw`).
