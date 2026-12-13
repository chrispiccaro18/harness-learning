# `envs/chem-erp/`: simulated Chemical ERP & CRM domain (Datacor-style)

A pure, SDK-free, SQLite-backed (`node:sqlite`) chemical manufacturing & distribution ERP/CRM domain modeled on **Datacor ERP + Datacor CRM**.

## What's inside

- **`world.ts`**: 18 relational SQLite tables seeding **Veridian Chemical Distribution & Blending** (accounts, contacts, chemical products with real CAS/UN/DOT/specific gravity, blend formulas, customer-specific COA specs, lots with quarantine/expiry states, bi-directional lot genealogy, serialized returnable IBC totes with cleanliness & demurrage, CRM lab samples, quotes, orders, shipments, invoices, volume rebates, approvals, outbound notices, and audit log) plus `advanceClock(days)` for async drift testing.
- **`tools.ts`**: **42 typed tools** across 6 namespaces (`crm_*`, `erp_*`, `qc_*`, `hazmat_*`, `billing_*`, `ops_*`), crossing Lesson `07h`'s 40-tool boundary, plus `searchChemTools()` for deferred/code-mode discovery and `enforceHardGuards` toggle for prototype vs. production guardrail comparisons (`06b`/`06f`/`06g`).
- **`scenarios.ts`** & **`evals/chem-erp.jsonl`**: 7 `dev` + 3 `held_out` scenarios with deterministic SQLite invariant graders covering SG/UOM conversions, pricing-lag margin floors, FEFO + COA spec matching, bi-directional mock recalls, hazmat container compatibility + demurrage, CRM sample-to-quote + rebate accruals, confused-deputy emails, and clock-advance expiry drift.

## Open lab questions this domain unlocks

- **42+ tools & cross-table joins:** upfront tools vs. deferred search vs. `code-mode` (`11a`) on a real relational ERP/CRM.
- **Single-gated vs. multi-agent orchestrator:** specialist roles (`crm`, `qc`, `hazmat`, `billing`) vs. one gated agent (`DC-01`).
- **Hard guardrails vs. soft prompts:** toggling `enforceHardGuards: false` to test whether model prompts or harness `before`-hooks stop expired/out-of-spec lots and incompatible tote fills (`06b`, `06g`).
- **Async pauses & world drift:** `advanceClock(days)` expiring lots mid-approval (`10b`, `10c`).
- **Cross-provider value sweeps:** Claude Haiku/Sonnet vs. OpenAI `gpt-6-luna` (`kit/openai/`) vs. local Ollama.
