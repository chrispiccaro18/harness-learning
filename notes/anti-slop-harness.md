# `dmmulroy/anti-slop`: First-Hand Harness Analysis

- **Repository:** [`dmmulroy/anti-slop`](https://github.com/dmmulroy/anti-slop) (`oxlint-plugin-anti-slop`, v0.1.2, MIT)
- **Pinned commit:** `63dbb09f73438e550a6991dc6d778f979ffbf183` (`63dbb09`, committed `2026-11-20`, `docs: recommend cloudflare/oxlint-config over anti-slop`)
- **Read first-hand:** `2026-11-30` (all 97 tracked files: 18 generic rules, 5 Effect rules, 7 shared helpers, vendored ESLint Stylistic adapter, `skills/install-anti-slop/`, and all 24 test files)
- **Evidence kind:** *described* / *argued* (outside, Dillon Mulroy; working Oxlint JS plugin + `RuleTester` & CLI tests; no agent-run benchmarks measuring defect reduction or false-positive rates)

## Tradeoffs Summary (Through the Lens of Harness Lab)

| Design Choice | What It Buys | What It Costs / Open Tension | Related Lesson |
|---|---|---|---|
| **ESTree + lexical-scope Oxlint JS plugin (no TypeScript type-checker)** (`README.md:141-143`, `src/shared/type-alias-resolution.ts:116-250`) | Sub-second single-pass linting without running `tsc`; resolves same-file block-scoped aliases, forward references, and transparent generic aliases. | Cannot see imported type definitions, cross-file call signatures, or inferred types of unannotated bindings (`README.md:143,168,354`); accepts deliberate cross-file false negatives to keep false positives low. | [`04 · Tool design`](../docs/guides/tool-design.md) (`04b`), [`06 · Control`](../docs/guides/control.md) (`06b`) |
| **Domain-teaching diagnostics with zero autofix on semantic rules** (`src/rules/*.ts`, `README.md:117,168,195`) | Every diagnostic tells the coding agent *why* a pattern erodes type/runtime evidence and *what* to write instead (`satisfies`, boundary parsing, `// SAFETY:`, lazy `.values()`), avoiding unsafe mechanical rewrites. | Higher edit cost per violation; only `require-readable-spacing` autofixes (whitespace-only, `README.md:402-404`). | [`04 · Tool design`](../docs/guides/tool-design.md) (`04b`), [`06 · Control`](../docs/guides/control.md) (`06b`) |
| **Vendored code + agent-skill distribution (`npx skills add`) + 3-way merge (`UPSTREAM.md`)** (`README.md:12-27`, `skills/install-anti-slop/SKILL.md`, `references/update.md`) | Teams own and customize rules/diagnostics in-repo (`tools/oxlint/anti-slop/`) and port upstream fixes without clobbering local policy. | Maintenance burden falls on each adopting repo (including exact `oxlint` / `@oxlint/plugins` version pinning, `README.md:36`), directly motivating commit `63dbb09`'s recommendation of `cloudflare/oxlint-config`. | [`06 · Control`](../docs/guides/control.md) (`06b`, `06c`) |
| **Evidence-preservation type rules + `// SAFETY:` comment gate** (`src/rules/require-safety-comment-for-type-assertion.ts:42,81-131`) | Permits necessary single assertions when justified by a nearby `// SAFETY: <reason>` while blocking cast chains (`as object as User`) and widen-then-assert laundering. | Rule checks only syntax (`/SAFETY\s*:\s*\S/u`), so a coding agent can rubber-stamp a low-effort platitude unless human or model review audits the stated invariant. | [`06 · Control`](../docs/guides/control.md) (`06b`), [`07 · Evals`](../docs/guides/evals.md) |
| **Separate opt-in Effect plugin (`anti-slop-effect`)** (`README.md:87-108`, `src/effect/index.ts`) | Keeps framework-specific policy (`Effect.catchTag`, `Match`, Layer DI) out of non-Effect repos; skill checks direct `effect` dependency. | Syntactic identifier matching (`Effect.catch*`, `^make[A-Z]`) does not follow aliased imports or path aliases (`README.md:138,354`). | [`06 · Control`](../docs/guides/control.md) (`06b`) |
| **Recommending `cloudflare/oxlint-config` over `anti-slop` (commit `63dbb09`)** (`README.md:7-8`, `SKILL.md:10-11`) | Steers most teams to an actively maintained upstream config (Cloudflare + Vite team) that adopted most of `anti-slop`'s rules, eliminating solo-maintainer and vendoring overhead. | Leaves `anti-slop` as a narrower option for teams wanting vendored customization or specific rules not yet adopted upstream. | [`06 · Control`](../docs/guides/control.md) (`06b`) |

---

## Architecture & Concrete Mechanisms

- **23 custom Oxlint JS rules + 1 native companion (`oxc/no-accumulating-spread`):**
  - *10 type-evidence rules:* `no-chained-type-assertions`, `no-known-value-widening` (415 lines), `no-widen-then-assert` (366 lines), `no-unsafe-dictionary-type`, `no-unknown-parameters`, `no-unknown-returns`, `no-unknown-type-aliases`, `no-object-parameters`, `no-runtime-typeof`, `require-safety-comment-for-type-assertion`.
  - *3 reflection/test rules:* `no-reflect-get`, `no-reflect-apply`, `no-module-mocking` (bans `vi.mock`/`jest.mock` in favor of real dependency seams).
  - *2 allocation rules:* `no-array-filter-map`, `no-reduce-accumulator-copy`.
  - *3 clarity/formatting rules:* `no-conditional-empty-object-spread`, `no-shape-in-symbol-names`, `require-readable-spacing` (vendored ESLint Stylistic `padding-line-between-statements`).
  - *5 opt-in Effect rules:* `no-manual-effect-error-tag`, `no-manual-tag-comparison`, `no-manual-tagged-construction`, `no-service-constructor-imports`, `prefer-effect-match`.
- **Why commit `63dbb09` recommends `cloudflare/oxlint-config`:**
  > `**Prefer [cloudflare/oxlint-config](https://github.com/cloudflare/oxlint-config) over anti-slop.** It has adopted most of anti-slop's rules and is actively maintained by Cloudflare and the Vite team. Use anti-slop only if you specifically need something that config doesn't cover.` (`README.md:8`)
- **Skill-driven vendoring & 3-way merge (`scripts/sync-skill-assets.mjs`, `skills/install-anti-slop/`):** Mirrors `src/` into skill assets (verified byte-for-byte in CI), ignores `.claude/**`/`.agents/**`/`.pi/**`/`.gemini/**`, forbids weakening rules or laundering types (`SKILL.md:122`), and records provenance in `UPSTREAM.md` for three-way merges (`references/update.md`).

---

## Tests, Benchmarks & Verified Limitations

- **Tests:** 24 test files (1,190 lines; `oxlint/plugins-dev` `RuleTester` + CLI `--fix` idempotency test + `sync-skill-assets --check`). Depth is uneven (`no-known-value-widening.test.ts` is 166 lines, while 366-line `no-widen-then-assert` has a 19-line test file). Zero agent-run benchmarks.
- **Verified tradeoffs/limitations:** Intentional AST-only cross-file false negatives; ergonomics friction on `no-shape-in-symbol-names`, `no-runtime-typeof`, and `^make[A-Z]` non-service factories; `// SAFETY:` checks syntax only, not invariant truth.

---

## How It Expands Harness Lab's Tradeoff Map

1. **AST/scope-only lint guardrails vs. type-checked rules vs. prose ([`06 · Control`](../docs/guides/control.md)):** Concrete implementation of Lauren Tan's "lint diagnostics at the point of violation"—sub-second feedback and domain-teaching errors at the cost of cross-file false negatives.
2. **Vendored skill-installed rules vs. maintained upstream config:** Vendoring fits rapidly evolving local taste; graduating to a maintained shared config (`cloudflare/oxlint-config`) avoids per-repo drift and version-pinning work.
3. **Syntax-gated escape hatches (`// SAFETY:`) vs. blanket bans:** Prevents worse workarounds (like `Reflect.get`), shifting verification from syntax checking to review of whether the stated invariant holds.

---

## Related Repos, Papers & Tools Referenced

- **[`cloudflare/oxlint-config`](https://github.com/cloudflare/oxlint-config)** (recommended successor), **Oxlint** / **Vite+**, **ESLint Stylistic**, **Effect**, and **`skills.sh`**.
