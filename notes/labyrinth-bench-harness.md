# `owl-fleet/labyrinth-bench` (LabyrinthBench): First-Hand Harness Analysis

- **Repository:** [`owl-fleet/labyrinth-bench`](https://github.com/owl-fleet/labyrinth-bench) (Python, MIT — the deterministic multi-turn benchmark, including `rev-2`, that inspired [`omp-statecompact`](omp-statecompact-harness.md))
- **Pinned commit:** `05501b42ed0b9fe8fa5ebbf8fe60973af9785d95` (`05501b4`, committed `2026-11-25`)
- **Read first-hand:** `2026-11-30` (`METHODOLOGY.md`, `degs/{nav-3,rev-2}.yaml`, `engine/{runner,renderer,gate_bank,mint}.py`, `cli/{context_policy,accum_mem,classify_failures,verify,run_eval}.py`, `results/e1a-table1/e1a_table1.md`, `docs/interference-explained.md`, `docs/annex/{e1a-table1-paired,a3-ceiling-arm,look-gate-result,marginal-context-value}.md`)
- **Evidence kind:** *measured* (outside, Will Deaver / `owl-fleet`; pre-registered multi-model cohorts n=6–12/arm, journal-verified context windows, replay-verifiable traces, 200-run null control) + *described* (two-lane leaderboard governance in `METHODOLOGY.md`)

## Tradeoffs Summary (Through the Lens of Harness Lab)

| Design Choice | What It Buys | What It Costs / Open Tension | Related Lesson |
|---|---|---|---|
| **Per-turn context wipe + curated externalized overlay (`W+R+M`) vs. full accumulating history (`accumulate`)** (`cli/context_policy.py:110-210`, `docs/annex/e1a-table1-paired.md:27-37`) | Lifted median depth by ≥5 gates in **7 of 9** sub-ceiling local models on `nav-3` (`deepseek-r1:70b` 1→20, `qwen3:14b` 4.5→20, `glm-4.7-flash` 4.5→20), cut prompt tokens/turn (887 vs. 1,260), and dropped turns/gate to 0.11–0.42× control. | Backfires when curated overlays omit load-bearing channels: **feedback-loss** caused perseveration in 2/9 sub-ceiling (`llama3.3:70b` 15→9, `llama4:scout` 10→7) and 2/4 ceiling models (`gemma4:31b` 20→10 / 83%→0% exits, `qwen3.6:27b` 20→14 / 100%→17% exits, `a3-ceiling-arm.md:24-37`); **work-loss** caused `qwen3.5:9b` to re-derive chains (21× output chars/turn, 10.5→150s/turn); changing overlays every turn defeats KV-cache reuse. | [`05 · Caching`](../docs/guides/caching.md), [`05 · Long sessions`](../docs/guides/long-sessions.md) (`05d`, `05e`) |
| **Canonical current-value ledger (`[STATE]`, latest-wins) vs. append-only recall (`[RECALL]`) vs. push-stub + `pull`** (`engine/runner.py:56-63,111-130`, `engine/renderer.py:52-88`) | Separates **retention** (`nav-3`) from **currency under interference** (`rev-2`). `render_state` overwrites superseded values so stale values never re-enter; `render_state_stub` + `pull` lets models pay 1 step to inspect on demand. | Answers-only overlays strip failed attempts and derivation history—requiring an ordered commit ledger (`W+R+M+K`, lifting `llama3.3:70b` 9→17.5) whereas a failure-only pad (`W+R+M+P`) cuts repeat-wrong 67%→4% without lifting depth (`marginal-context-value.md:96-105`). | [`05 · Long sessions`](../docs/guides/long-sessions.md) (`05d`, `05e`) |
| **Hard 5-line pre-commit interceptor (`--look-gate`) vs. soft prompt rule (`--recommend-observe`)** (`cli/run_eval.py:1347-1356`, `docs/annex/look-gate-result.md:33-65`) | On `rev-2` (`qwen3:14b`), telling the model to observe moved median depth 4.5→5.5 (30/30 wrong answers still unobserved guesses), whereas intercepting unobserved commits into `observe` lifted median depth to **21** (registered) / **28** (pilot) with **0 guesses** and tighter variance (sd 3.6 vs. 6.5–8.1). | Contains the impulse without extinguishing it (fired 13–31× per run, ~45% after midpoint, `look-gate-result.md:65`), does not install post-wrong revision (5/12 wrongs were identical retries), and strict re-observe + `--observe-cap` killed a depth-32 run holding the right answer (`67`). | [`06 · Control`](../docs/guides/control.md) (`06b`) |
| **Zero-LLM-judge deterministic DEGs with structural interference traps + procedural season mint** (`degs/rev-2.yaml`, `engine/mint.py`, `cli/classify_failures.py:9-23`) | 100% mechanically reproducible from traces (`cli/verify.py`), zero judge bias; `rev-2`'s value collisions, static decoys, and recall-revisions (`C: 3→6→3`) self-classify every wrong answer (`unobserved-guess` / `stale-answer` / `stale-value` / `other-var-value` / `other-wrong`). | Strips away navigation, tool use, and open-ended decomposition (`interference-explained.md:100-102`); minted isomorphs can neutralize a trap when a max/branch outcome stays constant across a revision (`engine/mint.py:29-33`). | [`07 · Evals`](../docs/guides/evals.md) |
| **Two-lane leaderboard (Model vs. Harness) with bootstrap LCB ranking & replay integrity** (`METHODOLOGY.md:5-42`, `cli/verify.py:1-25`) | Pins one axis to measure the other; 1-sided 95% bootstrap LCB (B=10,000) prevents small-n lucky wins; `policy_provenance` + `generality_class` (`task-general` vs. `deg-aware`) block answer-key smuggling. | Season 0 manual PRs cannot prove unfavorable runs weren't withheld until the live dealer ships (`METHODOLOGY.md:40-41`); `cli/verify.py` L2 replay fails on free-refresh (`R`) arms (`marginal-context-value.md:126`, issue #26). | [`07 · Evals`](../docs/guides/evals.md) |
| **Cross-run memory axis (`A0..A4`) over external HTTP retrieval store with currency dam** (`cli/accum_mem.py:1-180`) | Isolates retrieval policies (`A0` control, `A1` flat vector, `A2` currency-dam+fork, `A2W` widened `top_k=40`, `A2R` + recency sort) with byte-identical writes and 300s search-cache busting (`include_lineage=True`). | Depends on an external HTTP service not in-repo; requires synchronous write verification (`chunks_written + chunks_skipped >= 1`) because HTTP 202 with 0 chunks silently breaks curves (`accum_mem.py:132-138`). | [`05 · Long sessions`](../docs/guides/long-sessions.md) (`05e`), [`07 · Evals`](../docs/guides/evals.md) |

---

## Architecture & Concrete Mechanisms

- **Deterministic Evaluation Graphs (`degs/nav-3.yaml`, `degs/rev-2.yaml`):** `nav-3` (20-gate linear corridor) isolates immutable retention; `rev-2` (34-gate corridor) isolates mutable-state currency via 8 variables `A..H` with deliberate value collisions, 4 static decoys, deep revision chain (`F: 5→6→7→4`), recall revision (`C: 3→6→3`, decoupling *correct* from *current*), and an all-8-variable final sum (`syn_final`). `engine/gate_bank.py:11-48` uses lenient numeric/boolean extraction so difficulty comes from topology, not formatting.
- **Pluggable `ContextPolicy` + per-turn channel telemetry (`cli/context_policy.py`, 1,015 LOC):** Implements `accumulate`, `wipe-curated` (`W+R+M`), `wipe-curated-norefresh` (`W+M`), `accumulate+ledger`, `accumulate+refresh`, `drop-old-engine`, `wipe-curated+actions` (`W+R+M+K`, bounded 40-item `[ACTION LOG]`), and `wipe-curated+pad` (`W+R+M+P`, conditional failed-answers block), recording per-turn `overlay`/`history`/`facts`/`scratchpad` char counts and `policy_provenance`.
- **5-line `--look-gate` interceptor (`cli/run_eval.py:1351-1355`):** Rewrites any answer-bearing `commit` at an unobserved node to `{"action": "observe"}` (spending a turn, not a life).

---

## Tests, Benchmarks & Verified Limitations

- **Verified runnable checks:** `cli/context_policy.py` self-tests, `cli/verify.py --entry entries/seed-model-qwen3-14b.json`, and 200/200 null random-walk L1+L2 replays all pass; 14 `cli/test_*.py` scripts cover failure classification, interceptors, and secret scanning.
- **Key pre-registered results (n=6–12/arm):**
  - *E1a (`nav-3`):* `W+R+M` lifted 7/9 sub-ceiling models by ≥5 gates and hurt 2/9 (`llama3.3:70b` 15→9, `llama4:scout` 10→7).
  - *A3 (ceiling):* `qwen3.5:122b` hit 100% exits at 0.51× turns/gate; `gemma4:31b` (83%→0%) and `qwen3.6:27b` (100%→17%) collapsed from perseveration.
  - *Marginal Context Value:* On `qwen3:14b` (n=11–12), `accumulate` 0/11 (median 3), `accumulate+R` 0/12 (4), `W+M` 0/11 (7), `W+R+M` **10/12** (20); on `llama3.3:70b` (n=6), `W+R+M+P` cut repeat-wrong 67%→4% at depth 9 while `W+R+M+K` lifted depth 9→17.5.
  - *`--look-gate` (`rev-2`, `qwen3:14b`):* `none` 4.5 (30/30 guesses), `--recommend-observe` 5.5 (30/30 guesses), `--look-gate` **21–28** (0 guesses, `P = 1.00`).
- **Verified caveats:** 1–2 corridor DEGs, 1 seed/DEG, small n (6–12); reasoning traces never re-entered context; `verify.py` L2 replay gap on `R` arms (issue #26); non-interleaved E1a/A3; **Ollama `/v1` `num_ctx` trap** (silently ignored on non-thinking paths, `README.md:224`); Season 0 manual PR selection gap.

---

## How It Expands Harness Lab's Tradeoff Map

1. **Empirical decomposition of wiping vs. accumulating ([`05 · Long sessions`](../docs/guides/long-sessions.md), [Phase 2](../docs/syllabus.md#phase-2-spygame-player)):** Shows `W+R+M` is a 3-channel interaction that dramatically lifts sub-ceiling models while causing feedback-loss perseveration or 21× re-derivation taxes on others—and proves `W+R+M+K` (ordered action→outcome ledger) fixes what a failure-only pad (`W+R+M+P`) cannot.
2. **Quantitative Thread 4 evidence ([`06 · Control`](../docs/guides/control.md)):** Cleanest measurement yet of soft prompt rule (0/30 guesses stopped, median 4.5→5.5) vs. 5-line hard interceptor (0 guesses, median 21–28)—alongside hard enforcement's real cost (killing a depth-32 run).
3. **Zero-judge structural failure-attribution traps ([`07 · Evals`](../docs/guides/evals.md)):** Value collisions + static decoys + recall revisions (`C: 3→6→3`) let code classify wrong answers by mechanism without an LLM judge.
4. **Local-provider trap ([`08 · Providers`](../docs/syllabus.md#08--providers)):** Ollama `/v1` silently dropping `num_ctx` reinforces verifying effective server-side parameters.

---

## Related Repos, Papers & Tools Referenced

- **[`alesha-pro/omp-statecompact`](omp-statecompact-harness.md)** (inspired by `rev-2`), **[arXiv:2608.26480v1](https://arxiv.org/abs/2608.26480v1)** (ledger-based control), **Ollama**, **LM Studio**, **`llama.cpp`**.
