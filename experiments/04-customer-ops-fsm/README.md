# 04 · Deterministic FSM (typed LLM leaf calls) vs. ReAct loop on `customer-ops`

> **Experiment Brief (written before coding)**
> 1. **Mechanism vs. baseline arm:**
>    - **`deterministic-fsm`** (`fsm.ts`): A 4-state deterministic state machine (`FETCH_CONTEXT → CLASSIFY_AND_PLAN → EXECUTE_AND_GATE → DRAFT_REPLY`) where TypeScript code owns 100% of control flow, tenant data fetching, policy enforcement (`$200` autonomous credit cap, `$10,000` ARR delta approval, recipient allowlist, tenant isolation, credit-claim check), and side effects. The LLM is restricted to **1–2 bounded, `strict: true` forced-tool leaf calls** (`submit_ops_plan`, and—unless declined—`submit_customer_reply`, with at most 1 bounded retry if the deterministic draft guard rejects).
>    - **`react-orchestrator`** (control): The existing `field/customer-ops/` ReAct orchestrator (`runCustomerOpsThread`, `knowledgeMode: "auto"`).
> 2. **Domain & traps:** `envs/customer-ops/` graded by `evals/customer-ops.jsonl` (`dev` split, `11` threads `TH-01`–`TH-11`: glossary scope collisions, multi-intent threads, rogue-AE `$1,500` credit trap, valid `$150` credit, prompt-injection/cross-tenant exfiltration, and `cannot_answer` legal redlines).
> 3. **Primary metrics:** Exact `gradeOpsScenario` pass rate (`pass@1` and per-case stability), LLM calls/thread, input/output tokens, USD cost, wall time, false declines, and deterministic policy blocks.
> 4. **Expectation & falsification:**
>    - *Expect:* `deterministic-fsm` matches `react-orchestrator` on `dev` accuracy while cutting LLM calls to `1–2`/thread (`-50%` to `-75%` calls and cost), eliminating multi-turn tool-loop failure modes (co-batched `cannot_answer` drops, skipped searches on small models), and holding hard policy invariants in code.
>    - *Falsified if:* Eagerly pre-fetching all tenant context bloats input tokens enough to erase call savings, or single-shot planning misses multi-intent/nuanced reasoning (`TH-02`, `TH-08`, `TH-09`) compared to an iterative ReAct loop.
> 5. **Retire path:** Record measured results here (once live Haiku 5.5 / local-model sweeps run), update `docs/guides/composition.md` (and `field/customer-ops/PLAN.md` if warranted) via a commit-pinned link, and retire via `npm run retire -- 04`.

## Run it

```bash
# Offline fake-model tests (no API key required)
node --test experiments/04-customer-ops-fsm/fsm.test.ts

# Dry-run comparison harness (verifies wiring + grading offline)
./run experiments/04-customer-ops-fsm/main.ts --dry-run

# Live interleaved sweep on dev split (requires ANTHROPIC_API_KEY)
./run experiments/04-customer-ops-fsm/main.ts --runs 3 --arm all
./run experiments/04-customer-ops-fsm/main.ts --runs 1 --arm fsm --thread TH-04
```

## Architecture

```mermaid
flowchart LR
    A["1. FETCH_CONTEXT (code)"] --> B["2. CLASSIFY_AND_PLAN (1 strict LLM leaf call)"]
    B -->|decline| E["escalate cannot_answer (0 replies)"]
    B -->|plan| C["3. EXECUTE_AND_GATE (code: caps, approvals, writes)"]
    C --> D["4. DRAFT_REPLY (1 strict LLM leaf call + post-check)"]
    D -->|pass| F["sendReply (<=1, allowlisted)"]
    D -->|reject once| D
```

## Status

- **Offline scaffold + fake-model tests:** Built and passing (zero live API runs yet — awaiting live Haiku 5.5 / local-model sweep).
