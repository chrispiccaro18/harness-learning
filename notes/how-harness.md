# `poteto/how`: First-Hand Harness Analysis

- **Repository:** [`poteto/how`](https://github.com/poteto/how) ("How — a Cursor skill for explaining codebases")
- **Pinned commit:** `b1ef42969ea7a2bb50aa26c2480274828a0385e7` (`b1ef429`, committed `2026-04-14`, `initial commit`)
- **Read first-hand:** `2026-11-30` (all 8 files: `README.md`, `LICENSE`, `.cursor-plugin/plugin.json`, `skills/how/SKILL.md`, `skills/how/references/{explorer-prompt,explainer-prompt,critic-prompt,critique-rubric}.md`)
- **Evidence kind:** *described* (outside, Lauren Tan / `@poteto`; pure prompt/plugin package with zero executable code, zero tests, and zero empirical measurements)

## Tradeoffs Summary (Through the Lens of Harness Lab)

| Design Choice | What It Buys | What It Costs / Open Tension | Related Lesson |
|---|---|---|---|
| **Complexity-gated fan-out: 1 direct agent (simple) vs. 2–4 parallel read-only explorers + 1 synthesizer (complex)** (`SKILL.md:28-33,37-49`) | Keeps reading-heavy multi-file exploration out of the synthesizer's context and parallelizes wall-clock discovery for broad subsystems, while avoiding fan-out overhead on narrow questions ("When in doubt, lean toward the simple path", `SKILL.md:33`). | Complexity classification is an uncalibrated LLM judgment call; guessing wrong on an ambiguous question (`"Don't ask — explore and let the user redirect if you're off"`, `SKILL.md:26`) wastes 2–4 parallel explorer runs before the user can redirect. | [`09 · Composition`](../docs/syllabus.md#09--composition) |
| **Role-specialized heterogeneous model routing** (`SKILL.md:48,67,79,114-118`) | Pairs fast/thorough code-tracing explorers (`gpt-5.4`) with a strong prose synthesizer (`claude-opus-4.6`), and runs 3 distinct model families (`claude-opus-4.6`, `composer-2`, `gpt-5.4`) in Critique mode to reduce single-model blind spots. | Hardcodes vendor/Cursor-specific model IDs directly in `SKILL.md` (drifts across providers/environments); Critique mode can spawn up to 8 subagent runs (4 explorers + 1 explainer + 3 critics) with no token or turn budget cap. | [`08 · Providers`](../docs/syllabus.md#08--providers), [`09 · Composition`](../docs/syllabus.md#09--composition) |
| **Harness-enforced `readonly: true` on every subagent** (`SKILL.md:49,68,80,123`) | Hard guardrail at the tool layer: explorers, explainers, and critics cannot accidentally mutate the repo, avoiding write conflicts entirely (pure readers, single lead presenter). | Depends on the host harness actually honoring `readonly: true`; read-only agents cannot run repro scripts or tests to verify dynamic runtime behavior. | [`06 · Control`](../docs/guides/control.md), [`09 · Composition`](../docs/syllabus.md#09--composition) |
| **Synthesizer retains read-only code access to resolve explorer contradictions** (`explainer-prompt.md:19,23`) | Mitigates handoff loss and contradictory summaries between parallel explorers by letting the synthesizer verify disputed facts directly in code (`"resolve contradictions by checking the code yourself"`). | Reintroduces some exploration cost into the synthesizer's context; if explorers omit a key file, the synthesizer may not know what it doesn't know. | [`07 · Evals`](../docs/guides/evals.md) (`07d`), [`09 · Composition`](../docs/syllabus.md#09--composition) |
| **Explain-first before multi-model Critique + independent code verification** (`SKILL.md:106-129`, `critic-prompt.md:23`) | Saves critics from redoing broad discovery by handing them the explanation and file paths, while warning them `"the explanation might miss things or frame them charitably"` so they verify against real code. | Anchoring bias: critics reading a polished explanation first may inherit its framing or stay inside the listed `{FILE_PATHS}`, missing architectural issues outside the explainer's slice. | [`07 · Evals`](../docs/guides/evals.md), [`09 · Composition`](../docs/syllabus.md#09--composition) |
| **Pragmatic lead judgment over mechanical consensus** (`SKILL.md:130-139`) | Lead categorizes critic outputs into `Act on` / `Consider` / `Noted` / `Dismissed` rather than voting or dumping raw lists, filtering out style nitpicks and false positives (`"You're a pragmatic lead, not an aggregator"`, `SKILL.md:132`). | No explicit rubric for resolving disagreements between critics or verifying critic citations; puts final judgment back on a single lead model. | [`09 · Composition`](../docs/syllabus.md#09--composition) |
| **Sanctioned way out at every stage** (`explorer-prompt.md:30,51-52`, `explainer-prompt.md:55`, `critic-prompt.md:44`) | Explicitly permits explorers to report `Open Questions`, explainers to surface gaps honestly, and critics to return an empty critique (`"An empty critique is a valid outcome"`), countering confabulation and forced nitpicking. | Soft prompt instruction only; no eval measures false-empty vs. false-positive critique rates or how often gaps are actually admitted. | [`07 · Evals`](../docs/guides/evals.md) (`07g`), [`09 · Composition`](../docs/syllabus.md#09--composition) |

---

## Architecture & Concrete Mechanisms

### 1. Two-Mode Routing (`skills/how/SKILL.md`)
- **Explain Mode (default):**
  1. **Complexity gate (`SKILL.md:17-34`):** Classifies the question as **Simple** (single module/utility → 1 direct `claude-opus-4.6` `readonly: true` explainer) or **Complex** (multi-file subsystem → 2–4 parallel `gpt-5.4` `readonly: true` explorers spawned in one turn, then 1 `claude-opus-4.6` `readonly: true` synthesizer). Does not ask clarifying questions up front (`SKILL.md:26`).
  2. **Structured handoffs:** Explorers return 6 fixed sections (`Components Found`, `Flow`, `Files Read`, `Boundaries`, `Non-Obvious Things`, `Open Questions`; `explorer-prompt.md:32-52`). The synthesizer reconciles overlaps, checks contradictions directly in code (`explainer-prompt.md:19,23`), and writes a 5-section onboarding guide (`Overview`, `Key Concepts`, `How It Works`, `Where Things Live`, `Gotchas`), which the lead presents with minimal editing (`SKILL.md:84-87`).
- **Critique Mode (`SKILL.md:104-140`):** Always runs Explain Mode first, then spawns 3 parallel `readonly: true` critics (`claude-opus-4.6`, `composer-2`, `gpt-5.4`) with `{EXPLANATION}`, `{FILE_PATHS}`, and a 6-lens architectural rubric (`critique-rubric.md:1-58`: `Abstraction Fit`, `Data Model`, `Boundary Discipline`, `Evolution Readiness`, `Complexity vs. Value`, `Consistency`). Critics tag findings `structural` | `concern` | `observation` (with `"An empty critique is a valid outcome"`, `critic-prompt.md:44`), and the lead triages them into `Act on` / `Consider` / `Noted` / `Dismissed`.

---

## Tests, Benchmarks & Verified Limitations

- **Zero code, tests, or benchmarks:** Pure Markdown skill/plugin package; no measurements of single-agent vs. 2–4 explorer fan-out or 3-model critic signal-to-noise.
- **No deterministic citation verification:** Exact file/symbol/line citations are prompt-only.
- **Unbounded cost in Critique mode:** Up to 8 subagent runs (4 explorers + 1 explainer + 3 critics) with no turn or token budget.
- **Hardcoded Cursor model IDs (`SKILL.md:48,67,79,116-118`):** `gpt-5.4`, `claude-opus-4.6`, `composer-2` reduce portability.
- **Anchoring & guess-then-explore risk:** Critics receive `{EXPLANATION}` + `{FILE_PATHS}` first (risking shared blind spots), and skipping upfront clarification multiplies wasted work on ambiguous complex queries.

---

## How It Expands Harness Lab's Tradeoff Map

1. **Parallel readers + code-verifying synthesizer ([`09 · Composition`](../docs/syllabus.md#09--composition)):** Sits between Anthropic's parallel-reader research system and Cognition's warning about summary handoff loss: enforces `readonly: true` on all workers, passes a `Files Read` manifest + `Open Questions`, and lets the synthesizer check disputed claims directly in code.
2. **Heterogeneous multi-model composition ([`08 · Providers`](../docs/syllabus.md#08--providers), [`09 · Composition`](../docs/syllabus.md#09--composition)):** Separates two reasons to mix models—role specialization (`gpt-5.4` tracers + `claude-opus-4.6` synthesizer) vs. cross-model critique diversity (`claude-opus-4.6` + `composer-2` + `gpt-5.4`) with pragmatic lead triage rather than mechanical consensus voting ([`Quorum`](../docs/sources.md#alexey-fateev-quorum)).
3. **Complexity-gated composition ([`09 · Composition`](../docs/syllabus.md#09--composition)):** Makes "don't compose when one agent suffices" an explicit routing decision (`Step 1` Simple vs. Complex).
4. **Sanctioned way out in multi-agent handoffs ([`07 · Evals`](../docs/guides/evals.md), [`09 · Composition`](../docs/syllabus.md#09--composition)):** Operationalizes `07g`/`09`'s worker way-out via `Open Questions` and valid empty critiques.

---

## Related Repos, Papers & Tools Referenced

- Built as a Cursor plugin (`.cursor-plugin/plugin.json`).
- Shares author (`Lauren Tan` / `@poteto`) and architectural vocabulary (`Boundary Discipline`) with [`poteto/brainmaxxing`](brainmaxxing-harness.md) and [`poteto/verification-skill-example`](verification-skill-example-harness.md).
