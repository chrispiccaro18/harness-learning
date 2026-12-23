# Academic Systems Benchmarks & Surveys (2026): The Scaffold Effect & Harness Design Survey

- **Primary sources:**
  - [The Scaffold Effect in Coding Agents: Harness Choice as a Hidden Variable in Coding-Agent Evaluation](https://arxiv.org/abs/2607.22585) (Naman Vats & Oleg Golev, Sentient Labs; `arXiv:2607.22585v1`, June 8, 2026; fetched `2026-12-23`; supplementary data at `anonymous.4open.science/r/scaffold-effects-dl4c-supp/`)
  - [From Question Answering to Task Completion: A Survey on Agent System and Harness Design](https://arxiv.org/abs/2606.20683) (Jianyuan Guo et al.; `arXiv:2606.20683v1`, June 14, 2026; abstract fetched `2026-12-23`)
- **Evidence type:** **Measured** (controlled 300-trial cross-harness × cross-model benchmark with 10,000-resample paired-task bootstrap CIs) and **synthesized** (6-responsibility runtime taxonomy).

## Tradeoffs Summary (Through the Lens of Harness Lab)

| Design Choice / Harness Profile | What It Buys | What It Costs / Open Tension | Related Lesson / Guide |
| --- | --- | --- | --- |
| **Eager-context / decisive-stop scaffold (`Goose`)** | Pareto-dominant token efficiency (`28.1K–37.0K` tokens/solved task, `40×` cheaper than `OpenCode`), lowest idle-turn tax (`0.2–0.3` no-action turns/task), and `0` `VERIFY` false-completion patches (stops cleanly with `REASON` when stuck). | Slightly lower raw pass rate (`38%–48%` vs `46%–50%`, within bootstrap noise at `n = 50`); weaker on fresh implementation (`IMPL`: `38%` vs `OpenHands-SDK` `69%`). | [Lesson 05](../lessons/05-context/), [Lesson 07](../lessons/07-evals/) |
| **Micro-agent / explicit-verification scaffold (`OpenHands-SDK`)** | Highest fresh-implementation pass rate (`69%` on `IMPL` vs `38%` for both peers) and strong overall pass rate (`46%–50%`). | `23–30×` more tokens/solve than `Goose` (`841K–843K`), and highest `VERIFY` (`6–8/50`) + `MAX_TURNS` (`6/50`) rate — persists toward closure and submits plausible-but-failing patches that increase human verification burden. | [Lesson 06](../lessons/06-control/), [Lesson 07](../lessons/07-evals/) |
| **Persistent tool-loop without turn cap (`OpenCode`)** | `0` `VERIFY` false-completion patches (commits only when tests pass) and strong `BUG` (`75%`) / `DATA` (`71%`) pass rates (`46%–50%` overall). | Pareto-dominated on cost (`1.15M–1.55M` tokens/solve, `41–42×` `Goose`), `10×` more no-action turns (`2.0–2.16`/task), and highest wall-time exhaustion (`5–10/50` `TIME` timeouts) when no turn budget is exposed. | [Lesson 02](../lessons/02-agent-loop/), [OpenCode in sources](../docs/sources.md#opencode) |
| **Evaluating `(harness, model)` pairs with 4 first-class metrics** (pass rate, amortized tokens/solve, avg no-action turns, 6-class failure vector) | Separates scaffold cost/oversight variance (`40×` tokens, `10×` idle turns, model-independent failure fingerprints) from model-upgrade variance (`1.0–1.3×` tokens, `4–10 pp` pass rate). | Harder to summarize as a single leaderboard rank; requires standardized trace/token accounting across harnesses (e.g., Goose via Harbor omitted input/output token split). | [Lesson 07](../lessons/07-evals/), [docs/ecosystem.md](../docs/ecosystem.md) |

## Key Empirical Findings (`arXiv:2607.22585`)

- **Experimental design:** 300 trials across 3 open-source harnesses (`Goose`, `OpenCode`, `OpenHands-SDK`) × 2 models (`Qwen 3.6 Plus`, `MiniMax M2.5` via OpenRouter) × 50 stratified tasks from Terminal-Bench Pro (8 categories: `BUG`, `BUILD`, `DATA`, `IMPL`, `ML`, `PUZZLE`, `SEC`, `SYS`) inside Harbor + Daytona sandboxes, 900s wall-time cap, standardized system prompt + 4-skill operational playbook.
- **Pass rate vs. cost asymmetry:**
  - Within-model pass-rate spread across harnesses was **0–8 pp** (`Goose` 48%/38%, `OpenCode` 50%/46%, `OpenHands-SDK` 50%/46% on Qwen/MiniMax); 95% paired-task bootstrap CIs included zero for all pairs except the largest gap (`-8.0 pp`, `[-18.0, 0.0]`).
  - Amortized tokens per solved task (including failed trials in the numerator) spanned **40×** across harnesses (`Goose`: `28,142` / `36,950`; `OpenHands-SDK`: `841,201` / `843,286`; `OpenCode`: `1,147,740` / `1,546,977`), with non-overlapping 95% bootstrap CIs (`Goose` upper bound `40–61K` vs `OpenCode` lower bound `733K–1.01M`).
  - By contrast, switching models moved tokens/solve by only **1.0–1.3×** and no-action turns by **<1.1×**.
  - The 40× gap was **not** caused by turn counts (`OpenCode` averaged 21.7–27.5 turns vs `Goose` 18.0–25.3, ~1.2×; 71–88% of `OpenCode` runs stayed under 40 turns) — it came from **per-turn context growth, tool serialization, and no-action turn accumulation**.
- **No-action turns as an oversight tax:** `OpenCode` averaged `2.00–2.16` no-action turns/task vs `OpenHands-SDK` `0.66–0.72` and `Goose` `0.20–0.30` (`10×` gap, replicating across both models). Each idle turn incurs a full-context API call, wall-clock wait, and human review burden.
- **Model-independent failure-mode fingerprints (6-class exception-first taxonomy: `REASON`, `VERIFY`, `TIME`, `MAX_TURNS`, `HANG`, `ERROR`):**
  - `Goose`: `REASON`-dominated (`20/50` Qwen, `15/50` MiniMax), `0` `VERIFY` — fails fast and honestly.
  - `OpenHands-SDK`: `VERIFY` (`6/50`, `8/50`) + `MAX_TURNS` (`6/50`, `6/50`) — pushes to finish even when wrong.
  - `OpenCode`: `TIME` (`5/50`, `10/50`) + `HANG` (`4/50`, `1/50`), `0` `VERIFY` — slow/expensive but positive verdicts are trustworthy.
- **Task-category instability:** `OpenHands-SDK` dominated `IMPL` (`69%` vs `38%`/`38%`), `OpenCode` led `BUG` (`75%` vs `62%`) and `DATA` (`71%` vs `57%`/`64%`), all struggled on `SEC` (`8–17%`) and failed `SYS` (`0%`).
- **Stated limitations:** `n = 50` tasks (2 pp/task resolution); Goose lacked input/output token split via Harbor; OpenCode lacked a turn-budget flag via Harbor (only 900s wall-time); only 3 open-source harnesses and 2 models; OpenRouter default routing/sampling.

## Survey Taxonomy (`arXiv:2606.20683`)

Guo et al. trace four paradigms (*prompt engineering → workflows & context engineering → harness engineering → agent-native training with co-evolution*) and decompose an execution harness into **six coupled runtime responsibilities**:
1. **Observation** (how environment state and tool outputs are perceived)
2. **Context** (selection, compression, and persistence across horizons)
3. **Control** (loop orchestration, turn/time budgets, stop conditions)
4. **Action** (tool interfaces, permissions, sandboxing)
5. **State** (durable workspace/memory continuity)
6. **Verification** (deterministic checks, test loops, completion gating)

## How This Expands the Tradeoff Map

- **Eval methodology:** Directly reinforces Harness Lab's discipline of reporting cost, turns, latency, and failure-category breakdowns alongside pass rate, and adds **no-action turns** and **amortized tokens per solved task** (charging failed trials to the numerator) as concrete metrics worth adopting in our sweeps.
- **Scaffold selection by oversight tolerance:** Frames harness choice not as a single pass-rate winner, but as a tradeoff between *honest early stopping* (`Goose`), *persistent closure with verification risk* (`OpenHands-SDK`), and *high-cost / high-trust test-gated completion* (`OpenCode`).
