# Customer-Ops Environment (`envs/customer-ops/`)

Seeded multi-tenant B2B workspace SaaS domain for Phase 3 (`customer-ops`). Keeps world data and graders completely provider-neutral (`world.ts`), with Anthropic-shaped tenant-isolated tool definitions in `tools.ts`.

## What's Inside

- **`world.ts`** *(SDK-free)*:
  - **10 accounts** (`acme`, `bluefin`, `corvid`, `dunmore`, `etna`, `fernwood`, `glacier`, `harbor`, `ion`, `kestrel`) across `starter`, `growth`, and `enterprise` tiers.
  - **Trusted billing ledger** (`ledger`), **30-day feature-usage telemetry** (`usageByAccount`), **historical tickets** (`T-101`–`T-107`), and **16 inbound customer threads** (`TH-01`–`TH-16`).
  - **Scoped glossaries**: `globalGlossary` (`Juniper`, `VaultGate`, `board pack`) plus per-customer glossaries (`customer:acme` remapping `"board pack"` to `billing`; `customer:bluefin` mapping `"Nightwatch"` to `automations`).
  - **`materializeWorkspace(world, dir)`**: writes human-inspectable files (`policies/global.json`, `glossary/global.json`, `glossary/customers/<id>.json`, `customers/<id>/dossier.md`) into any scratch or state folder.
  - **`gradeOpsScenario()`**: deterministic grader used by `evals/customer-ops.jsonl` (`11` `dev` + `5` `held-out` scenarios).
- **`tools.ts`**:
  - Role-scoped tools for `sales-handoff`, `bug-report`, and `workflow-suggest` bound to a `TenantToolContext` locked to a single `accountId` (`06g`: other accounts' records are structurally unreachable).

## Running Tests

```bash
node --test envs/customer-ops/customer-ops.test.ts
```
