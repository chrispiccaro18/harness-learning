# Warp Open Factory Spec (`warpdotdev/open-factory-spec`)

- **Repository:** [`warpdotdev/open-factory-spec`](https://github.com/warpdotdev/open-factory-spec) (MIT License, spec `v0.1`)
- **Pinned commit read:** `a2e08ab586c0c962b19a74cec89781c8bd6f88fa` (`2026-12-10`, *"Adopt Open Factory Spec naming, refine README & component guides, and link examples (#1)"*)
- **Date read:** `2026-12-10`
- **Source entry:** [`docs/sources.md#warp-open-factory-spec`](../docs/sources.md#warp-open-factory-spec)

## Tradeoffs Summary (Through the Lens of Harness Lab)

| Design Choice | What It Buys | What It Costs / Open Tension | Related Lesson / Guide |
|---|---|---|---|
| **Declarative *Factories as Code*** (`factory.yaml` + YAML-frontmatter Markdown + JSON Schema 2020-12 with strict `additionalProperties: false` + `^x-` extensions; `SPEC.md:12`) | Portable, reviewable, diffable SDLC factory topology decoupled from any single runtime; editor validation without locking into Warp (`x-warp`). | `v0.1` ships spec + schemas only (zero reference runtime or cross-file validator in the repo); semantics of natural-language transitions, gates, and `networkPolicy` are runtime-defined. | [composition](../docs/guides/composition.md), [ecosystem](../docs/ecosystem.md) |
| **Natural-language Blueprint transitions & human gates** (`when:` conditions evaluated by the enclosing worker; `SPEC.md:113-129`, `README.md:76-134`) | Expressive SDLC workflows (skip spec for small bugs, loop on `'revise'`, pause on `schema_signoff`) without brittle rigid state-machine code; same-worker stages run **inline** (keeping context/KV cache) while different-worker stages spawn **child runs**. | Transition compliance and gate triggering rest on the orchestrating model's judgment rather than deterministic code (`before`/`check` hooks), which our runs (`06a`–`06g`, `q-004`, `q-011`) showed degrades sharply on weaker/smaller models or adversarial inputs. | [composition](../docs/guides/composition.md), [control](../docs/guides/control.md), `06b`, `09a` |
| **Replace-not-merge `secrets` & `mcpServers` inheritance + secret-name-only refs** (`SPEC.md:79,100,146`) | Lower levels (`worker.md`, `automation.md`) cannot accidentally inherit over-broad credentials or MCP tools; `[]`/`{}` explicitly clears parent grants; secret values never enter Git. | Teams must re-list any shared secrets/MCP servers whenever a worker needs one extra entry, risking config duplication unless tooling lints it. | [control](../docs/guides/control.md), [tool-design](../docs/guides/tool-design.md), `11c` |
| **Two independent inheritance chains (`workerDefaults` vs. `scorerDefaults`)** (`SPEC.md:70-71`) | Scorers explicitly **never inherit `model` from `workerDefaults`**, structurally enforcing judge-model independence from the worker being graded. | Scorers in `v0.1` are strictly LLM-as-a-judge Markdown rubrics (`SPEC.md:61,150-155`); there is no first-class deterministic code-check / test-exit-code scorer primitive in the core schema. | [evals](../docs/guides/evals.md), `07b`, `07d` |
| **SHA-pinned Benchmarks (`startingRepoRefs`) varying `model` or `harness` per worker** (`SPEC.md:157-161`, `schemas/benchmark-suite.schema.json:48-63`) | Reproducible replay of real engineering tasks pinned to 40-char Git SHAs across pluggable harnesses (`oz`, `claude-code`, `codex`, `gemini`, `pi`). | Schema omits sample size `n`, pre-registered `expect`/`falsified_if` bars, and statistical significance testing (compare Harness Lab's Ground Rule 8, `n = 5` screen / `n = 10` confirm, and `07e` permutation tests). | [evals](../docs/guides/evals.md), `07e`, [ecosystem](../docs/ecosystem.md#how-many-runs-on-which-models) |

---

## Architecture & Concrete Mechanisms

The repository is a compact `v0.1` specification (`README.md`, `SPEC.md`, 9 component guides under `docs/`, and 9 JSON Schema 2020-12 files under `schemas/`). It models the **outer software factory layer** (SDLC orchestration across workers, triggers, runners, scorers, and benchmarks) while treating the **inner agent harness** (`claude-code`, `codex`, `gemini`, `pi`, `oz`) as a swappable worker parameter (`schemas/common.schema.json:298-308`).

### 1. Directory Layout & Identity (`SPEC.md:16-38`)
- Rooted at `factory.yaml` (`schemaVersion: "0.1"`), with sibling folders for `stages/`, `workers/<name>/worker.md`, `skills/` (shared) and `workers/<name>/skills/` (worker-scoped, taking precedence on name collision; `SPEC.md:89`), `automations/<name>/automation.md`, `runners/<name>.yaml`, `webhooks/<name>.yaml`, `scorers/<slug>/scorer.md`, and `benchmarks/<suite-slug>/`.
- **Path-derived identity** for workers, automations, runners, and webhooks (`SPEC.md:36`); **field-derived display `name` + stable filesystem `<slug>`** for scorers and benchmark suites (`SPEC.md:37`).
- **Strict core, open extensions (`SPEC.md:12`):**
  > "Core schema objects reject unknown keys (`additionalProperties: false`) except extension fields prefixed with `x-` (`patternProperties: { "^x-": {} }`)."

### 2. Inheritance, Scoping & Secret Hygiene (`SPEC.md:66-102`)
- **Two independent chains (`SPEC.md:70-71`):**
  1. `factory.yaml` (`workerDefaults`) → `workers/<name>/worker.md` → `automations/<name>/automation.md`
  2. `factory.yaml` (`scorerDefaults`) → `scorers/<slug>/scorer.md` (*"scorers do **not** inherit `model` from `workerDefaults`"*).
- **Replace-not-merge lists & maps (`SPEC.md:79`):** Declaring `secrets` or `mcpServers` at a lower level replaces the parent value completely (`[]` or `{}` clears it). Conversely, `requiredRepos` is **additive** (`SPEC.md:80`).
- **Mutual exclusion of `model` vs. `harness` (`SPEC.md:81-85`, `schemas/common.schema.json:397-420`):** `model: <id>` is shorthand for the runtime's default harness; `harness: { type, model, reasoningLevel?, auth? }` selects an explicit harness.
- **Network egress & secrets (`SPEC.md:100-101,146-148`):** Secret values never appear in Factory files (names only, resolved via `source: "secret" | "environment"`; `schemas/common.schema.json:230-241`). An empty `networkPolicy: {}` denies all non-platform egress; `webhooks` forbid credential-bearing `deliveryIdHeader` names (`Authorization`, `Cookie`).

### 3. Blueprints: Semantic Transitions, Inline vs. Child Execution & Human Gates (`SPEC.md:113-130`)
- Exactly one worker MUST have `workerRole: foreman` (`SPEC.md:105`).
- Without a `blueprint`, `spawnableBy` controls sibling delegation (omitted = foreman-only; `[]` = non-spawnable; explicit allowlist otherwise; `SPEC.md:106-110`). When a `blueprint` is declared, `spawnableBy` is forbidden and the graph governs all spawning.
- **Inline vs. child-run dispatch (`SPEC.md:121-123`):**
  > "When a stage's `worker` equals the enclosing scope's `worker`, the stage runs **inline** in that worker's session. When a stage's `worker` differs, the scope's worker dispatches it as a **child run**, passing `inputs` from context and reading `outputs` from the child's result."
- **Structural invariants (`SPEC.md:124-129`):** Worker containment across nested scopes MUST be acyclic; `end` MUST be reachable from `start` in every scope; `gates` pause execution when a natural-language `when` holds until a human response satisfies `outputs`.

### 4. Scorers & Benchmarks (`SPEC.md:150-161`, `docs/scorers.md`, `docs/benchmarks.md`)
- **Scorers:** Markdown rubric body + YAML frontmatter targeting exactly one of `workers`, `stages`, or `scopeMode: task`, with `labels` (at least one `score >= passingScore` and one `< passingScore`) and `samplingRate` `[0, 100]`.
- **Benchmarks:** `suite.yaml` declares a target (`worker`, `stage`, or `scopeMode: task`), `configurations` overriding `model` or `harness` per worker, an optional `correctnessScorer`, and `tasks` (1:1 with `tasks/<task-slug>.yaml`), where each task pins `startingRepoRefs` to 40-char commit SHAs (`SPEC.md:161`).

---

## Verified Limitations & Edge Cases
1. **No reference runtime or validator code:** This repository contains only prose specs (`SPEC.md`, `docs/`) and JSON Schemas (`schemas/`); cross-file invariants (acyclic containment, reachability of `end`, `spawnableBy` exclusion, secret-name resolution) require an external validator or runtime (Warp Factories).
2. **No deterministic code-check / guardrail primitives:** Unlike `kit/anthropic/gated.ts` (`RuleSpec` `before`/`check` hooks, `EffectBudget`), the spec expresses stage transitions, human gates, and scorers purely in natural language (`when:`, `prompt:`, rubric Markdown).
3. **No statistical rigor fields in `benchmark-suite.schema.json`:** Benchmark suites define task SHAs and comparison `configurations`, but have no schema fields for repeat count (`runs`), interleaving, pre-registered hypotheses (`expect`/`falsified_if`), or significance thresholds — leaving single-run drift (`07e`) up to the runtime.
4. **No prompt-cache or model-policy hooks:** Because inner harnesses are opaque (`type: claude-code | codex | gemini | pi | oz`), the spec does not model KV-cache prefix stability (`05b`) or local-model renderer policies (`08a`, `in-place` vs. `as-user`).

---

## How It Expands Harness Lab's Tradeoff Map
- **Clarifies the boundary between *harness* and *software factory*:** Harness Lab's core (`lessons/`, `kit/`, `templates/`, `field/`) focuses on the *inner harness* (loop, tools, caching, code guardrails, local-model behavior), while our outer ecosystem ([`docs/ecosystem.md`](../docs/ecosystem.md), `rioja`, `:8443`, `observatory`, `builder`) has organically built a TypeScript-first research factory. `open-factory-spec` offers a clean **declarative YAML/Markdown counterweight** for the outer factory layer.
- **Two concrete patterns worth testing or borrowing:**
  1. **Replace-not-merge `secrets`/`mcpServers` scoping (`SPEC.md:79`)** as a least-privilege default for multi-worker orchestrators (`09b`, `11c`).
  2. **Semantic Blueprint `when:` transitions vs. deterministic code state machines (`SPEC.md:113-129`)** — measuring where model-evaluated transitions beat rigid code graphs (flexibility on ambiguous asks) vs. where they fail silently (small/local models or high-stakes gates).
- **Related references in the repo:** [`warpdotdev/warp-factory-examples`](https://github.com/warpdotdev/warp-factory-examples/tree/main/examples) (example factory trees) and Warp's blog posts on Factory Blueprints, LLM-as-a-judge scoring, and Factory Benchmarks (`README.md:76,140-141`).
