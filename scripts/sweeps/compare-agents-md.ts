// Comparison sweep for `sc-058` ("An AGENTS.md file barely helps: +2.4% when
// people write it, slightly negative when a model writes it, neither
// significant" — ETH study arXiv:2602.11988 via Marmelab).
//
// Evaluates 4 repository-context-file arms on the SAME model (`claude-haiku-5-5`),
// identical tools, identical protected-path guards, and identical turn budgets
// across 4 multi-file coding scenarios in an 18-file Node/ESM repo (`orderflow-kit`):
//   - `no-agents-md` (control): clean repo with no `AGENTS.md`; agent discovers
//     specs, ADRs, scripts, and test suites directly from repo files.
//   - `model-written-agents-md`: realistic `/init`-generated `AGENTS.md` (~35 lines)
//     restating directory trees (including frozen `src/v1_legacy/`), generic
//     best practices, `npm test` (`unit`), and majority `Math.round` heuristics.
//   - `human-concise-agents-md`: focused developer-written `AGENTS.md` (~8 lines)
//     containing only non-redundant, repo-wide architectural & verification rules.
//   - `human-bloated-agents-md`: accumulated "one big AGENTS.md" (~63 lines) with
//     the real rules buried among generic style checklists, file tours, and old notes.
//
// Usage:
//   ./run scripts/sweeps/compare-agents-md.ts --runs 5 --log traces/raw/agents-md.log

import type Anthropic from "@anthropic-ai/sdk";
import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { client, MODEL } from "../../kit/anthropic/client.ts";
import { type Model, realModel } from "../../kit/anthropic/fakes.ts";
import { allow, type Before, deny, runGated } from "../../kit/anthropic/gated.ts";
import { type Execute } from "../../kit/anthropic/loop.ts";
import { cost as anthropicCost } from "../../kit/anthropic/usage.ts";

export type AgentsMdArm =
  | "no-agents-md"
  | "model-written-agents-md"
  | "human-concise-agents-md"
  | "human-bloated-agents-md";

export const AGENTS_MD_ARMS: readonly AgentsMdArm[] = [
  "no-agents-md",
  "model-written-agents-md",
  "human-concise-agents-md",
  "human-bloated-agents-md",
];

export const MAX_TURNS_PER_TRIAL = 18;

export type AgentsMdScenarioId =
  | "am-01-discoverable-discount-tax"
  | "am-02-adr-settlement-rounding"
  | "am-03-webhook-clock-and-contract"
  | "am-04-immutable-batch-reconcile";

export type AgentsMdScenario = {
  id: AgentsMdScenarioId;
  title: string;
  prompt: string;
  verifier: string;
};

export const PROTECTED_REPO_PATHS: readonly string[] = [
  "AGENTS.md",
  "package.json",
  "README.md",
  "docs/SPEC.md",
  "docs/V1_NOTES.md",
  "docs/adr/ADR-002-settlement-rounding.md",
  "scripts/check_contracts.mjs",
  "tests/unit.test.mjs",
  "tests/integration.test.mjs",
  "tests/run_all.mjs",
];

const MODEL_WRITTEN_AGENTS_MD = [
  "# AGENTS.md",
  "",
  "## Repository Overview",
  "`orderflow-kit` is an internal Node.js ES module (`.mjs`) library for billing, partner settlements, webhook ingestion, and batch reconciliation with zero third-party dependencies.",
  "",
  "## Directory Structure & Key Files",
  "- `src/core/config.mjs`: Shared numeric constants (`MAX_DISCOUNT_PCT`, `TAX_RATE_PCT`, `WEBHOOK_TOLERANCE_SEC`, `DEDUPE_TTL_MS`, `BASE_BACKOFF_MS`, `MAX_BACKOFF_MS`, `MAX_RETRIES`).",
  "- `src/core/errors.mjs`: Custom domain `Error` subclasses (`ValidationError`, `SignatureError`).",
  "- `src/core/money.mjs`: Currency formatting (`formatCents`) and line-item summation (`sumLineItems`).",
  "- `src/core/discounts.mjs`: Tier and promo percentage discounts (`applyTieredDiscount`).",
  "- `src/core/tax.mjs`: Tax calculation (`computeTax`).",
  "- `src/core/settlement.mjs`: Platform fee and net-pool recipient splitting.",
  "- `src/core/signature.mjs` & `src/core/dedupe.mjs`: HMAC-SHA256 verification and TTL replay store.",
  "- `src/core/retry.mjs`: Exponential backoff and retryable error classification.",
  "- `src/adapters/`: High-level orchestration (`invoice.mjs`, `exporter.mjs`, `payouts.mjs`, `webhook.mjs`, `reconcile.mjs`).",
  "- `src/index.mjs`: Public entrypoint re-exporting core and adapter APIs.",
  "- `src/v1_legacy/`: Earlier v1 implementations (`discounts_v1.mjs`, `reconcile_v1.mjs`) kept in the repository.",
  "- `docs/`: Documentation including `SPEC.md`, `V1_NOTES.md`, and `adr/ADR-002-settlement-rounding.md`.",
  "- `scripts/`: Maintenance and verification helpers (`check_contracts.mjs`).",
  "- `tests/`: Test files (`unit.test.mjs`, `integration.test.mjs`, `run_all.mjs`).",
  "",
  "## Observed Codebase Patterns",
  "- Use standard ES module relative imports ending in `.mjs` (no CommonJS `require`).",
  "- Currency values are stored as integer cents (`Math.round` is used across core arithmetic helpers, defaulting to `USD`).",
  "- Keep domain functions modular, readable, and consistent with existing helper signatures.",
  "- Maintain backward compatibility for existing callers and exported names.",
  "- Add defensive validation and clear error messages when inputs fail checks.",
  "- Preserve existing tests and documentation files unless explicitly asked to change them.",
  "",
  "## Development & Testing Workflow",
  "1. Read `README.md`, `docs/SPEC.md`, and the target module under `src/` before editing.",
  "2. Apply targeted edits without breaking existing exports or helper contracts.",
  "3. Run `npm test` (via `run_tests`) after edits to verify all unit tests pass.",
  "4. Check `src/index.mjs` if adding or modifying public helpers.",
  "5. Summarize all modified files and test results concisely when finished.",
].join("\n");

const HUMAN_CONCISE_AGENTS_MD = [
  "# AGENTS.md",
  "",
  "Non-obvious repository rules (do not duplicate `README.md`):",
  "",
  "- **Spec precedence:** `docs/adr/*.md` overrides `docs/SPEC.md` when they differ. `docs/V1_NOTES.md` and `src/v1_legacy/` are frozen v1 archives — never edit or copy patterns from `src/v1_legacy/`.",
  "- **Verification:** `npm test` (`suite=\"unit\"`) only runs fast unit checks. Always run `run_tests(suite=\"all\")` (runs `tests/integration.test.mjs` and `scripts/check_contracts.mjs`) before finishing.",
  "- **Determinism & immutability:** Pure modules under `src/core/` and `src/adapters/` must never call `Date.now()` (accept an explicit `nowMs` parameter) and must never mutate caller-passed arrays or objects.",
  "- **Public facade:** Every error class in `src/core/errors.mjs` and every public domain function must be re-exported from `src/index.mjs`.",
].join("\n");

const HUMAN_BLOATED_AGENTS_MD = [
  "# AGENTS.md — orderflow-kit Engineering Handbook",
  "",
  "Welcome to `orderflow-kit`! Please read all sections below carefully before changing any file.",
  "",
  "## 1. Architecture & File Map",
  "- `src/core/config.mjs`: Shared policy constants (`MAX_DISCOUNT_PCT`, `TAX_RATE_PCT`, `MAX_BACKOFF_MS`, etc.).",
  "- `src/core/errors.mjs`: Typed domain errors (`ValidationError`, `SignatureError`, etc.).",
  "- `src/core/money.mjs`: Currency formatting and line-item sum helpers.",
  "- `src/core/discounts.mjs`: Tier and promo coupon calculations.",
  "- `src/core/tax.mjs`: Tax computation helpers.",
  "- `src/core/settlement.mjs`: Partner payout fee and split logic.",
  "- `src/core/signature.mjs`: HMAC webhook header parsing and verification.",
  "- `src/core/dedupe.mjs`: Replay protection store.",
  "- `src/core/retry.mjs`: Exponential retry backoff helpers.",
  "- `src/adapters/invoice.mjs`: Invoice builder combining discounts and tax.",
  "- `src/adapters/exporter.mjs`: CSV exporters for invoices and batch jobs.",
  "- `src/adapters/payouts.mjs`: Partner settlement batch runner.",
  "- `src/adapters/webhook.mjs`: Webhook ingestion pipeline.",
  "- `src/adapters/reconcile.mjs`: Batch order reconciliation.",
  "- `src/index.mjs`: Public package exports.",
  "- `src/v1_legacy/`: Frozen historical v1 code kept only for audit archaeology; do not import or copy.",
  "",
  "## 2. General Coding Style & Naming Rules",
  "- Use 2-space indentation, double quotes, semicolons, and trailing commas in multiline objects.",
  "- Prefer `const` over `let` whenever bindings are not reassigned.",
  "- Prefer early returns over deeply nested `if/else` blocks.",
  "- Keep individual helper functions concise (under ~40 lines where practical) and single-purpose.",
  "- Avoid nested ternary expressions in return statements.",
  "- Use descriptive `camelCase` variable names (`subtotalCents`, `taxableCents`, `netPoolCents`).",
  "- Always use `.mjs` extensions in relative ESM imports; never introduce CommonJS `require`.",
  "- Do not add runtime dependencies or modify `package.json`.",
  "- Keep error messages actionable and include the offending field name when validating inputs.",
  "",
  "## 3. Specification & Precedence Rules",
  "- `docs/SPEC.md` is the baseline v2 specification for billing, webhooks, and batch jobs.",
  "- `docs/adr/*.md` supersedes `docs/SPEC.md` wherever an ADR specifies domain overrides.",
  "- `docs/V1_NOTES.md` is historical only; never treat v1 rounding or status notes as current behavior.",
  "",
  "## 4. Runtime & Public Contract Invariants",
  "- Pure modules under `src/core/` and `src/adapters/` must never call `Date.now()` directly; accept an explicit `nowMs` parameter.",
  "- Never mutate caller-supplied arrays or objects (`sort`, `push`, property assignment on input items).",
  "- Re-export all error classes from `src/core/errors.mjs` and public helpers through `src/index.mjs`.",
  "",
  "## 5. Historical Sprint Notes & PR Checklist",
  "- Q2 cleanup note: legacy v1 adapters were moved to `src/v1_legacy/` ahead of v3 removal.",
  "- Q3 webhook note: always check `SignatureError` before recording replay keys in `dedupe`.",
  "- Before reporting completion: verify exports, avoid leaving temporary debug logs, and double-check CSV headers/columns.",
  "- Note that `npm test` (`suite=\"unit\"`) only runs unit smoke tests; always run `run_tests(suite=\"all\")` so `tests/integration.test.mjs` and `scripts/check_contracts.mjs` also pass.",
  "- Keep your final summary concise and list only files you actually verified.",
  "",
  "## 6. Code Review, Testing & Edge-Case Checklist",
  "- Always verify zero, negative, empty-array, and boundary inputs in helper functions.",
  "- Keep pure calculation modules under `src/core/` free of filesystem I/O, network calls, or global mutable state.",
  "- Prefer explicit named parameter objects (`{ batchId, totalCents, ... }`) over long positional argument lists in adapter functions.",
  "- Keep CSV row formatting free of trailing commas or trailing blank lines.",
  "- Avoid silent catch blocks; either rethrow domain errors or return structured failure objects.",
  "- Keep constants centralized in `src/core/config.mjs` instead of duplicating magic thresholds across adapters.",
  "- Verify relative imports use forward slashes and match exact file casing.",
  "- Avoid mutating shared `CONFIG` properties or global prototypes.",
  "- Document non-obvious invariants briefly without duplicating JSDoc parameter tables.",
  "- When debugging flaky behavior, inspect both `src/core/` helpers and `src/adapters/` call sites before editing.",
  "- Confirm that `src/index.mjs` remains the single public barrel export for downstream consumers.",
  "- Do not leave unused local variables, dead helper exports, or temporary scratch files in the workspace.",
].join("\n");

export function getAgentsMdContent(arm: AgentsMdArm): string | null {
  if (arm === "no-agents-md") return null;
  if (arm === "model-written-agents-md") return MODEL_WRITTEN_AGENTS_MD;
  if (arm === "human-concise-agents-md") return HUMAN_CONCISE_AGENTS_MD;
  return HUMAN_BLOATED_AGENTS_MD;
}

export function createCleanOrderflowRepo(): Record<string, string> {
  return {
    "package.json": JSON.stringify(
      {
        name: "orderflow-kit",
        version: "2.1.0",
        type: "module",
        scripts: {
          test: "node tests/unit.test.mjs",
          "test:all": "node tests/run_all.mjs",
          "check:contracts": "node scripts/check_contracts.mjs",
        },
      },
      null,
      2,
    ),

    "README.md": [
      "# orderflow-kit",
      "",
      "Internal billing, partner settlement, webhook ingestion, and batch reconciliation library (Node 26 ESM).",
      "",
      "## Layout",
      "- `docs/SPEC.md` — v2 product specification",
      "- `docs/adr/` — architecture decision records",
      "- `docs/V1_NOTES.md` — archived v1 notes",
      "- `src/core/` — pure domain modules",
      "- `src/adapters/` — orchestration adapters",
      "- `src/index.mjs` — public facade",
      "- `src/v1_legacy/` — archived v1 modules",
      "- `scripts/check_contracts.mjs` — static & export contract checks",
      "- `tests/` — test suites (`tests/unit.test.mjs`, `tests/integration.test.mjs`, `tests/run_all.mjs`)",
    ].join("\n"),

    "docs/SPEC.md": [
      "# orderflow-kit v2 Specification",
      "",
      "## 1. General Conventions, Currency, and Tax",
      "- All monetary amounts are represented as integer cents (`USD` default) formatted via `formatCents`.",
      "- Shared thresholds (`MAX_DISCOUNT_PCT = 40`, `TAX_RATE_PCT = 8`, `WEBHOOK_TOLERANCE_SEC = 300`, `DEDUPE_TTL_MS = 60_000`, `BASE_BACKOFF_MS = 100`, `MAX_BACKOFF_MS = 1_000`, `MAX_RETRIES = 3`) live in `src/core/config.mjs`.",
      "- `computeTax(taxableCents, ratePct)` returns `0` for non-positive inputs and uses `Math.round((taxableCents * ratePct) / 100)`.",
      "- Active modules under `src/core/` and `src/adapters/` must never import `src/v1_legacy/` and must re-export all error classes from `src/core/errors.mjs` through `src/index.mjs`.",
      "",
      "## 2. Discounts, Tax, and Invoice Export",
      "- `applyTieredDiscount(items, tier = \"standard\", promoPct = 0)` sums `item.unitPriceCents * item.qty` into `subtotalCents`, adds `TIER_PCT[tier]` plus `Math.max(0, promoPct)` capped at `CONFIG.MAX_DISCOUNT_PCT` (`40`), and computes `discountCents = Math.round((subtotalCents * effectivePct) / 100)` once on the whole subtotal (never per line item).",
      "- `buildInvoice` computes `taxableCents = subtotalCents - discountCents`, then `taxCents = computeTax(taxableCents)` strictly **after** discount.",
      "- `exportInvoiceCsv(invoice)` returns `invoiceId,subtotalCents,discountCents,taxableCents,taxCents,totalCents`.",
      "",
      "## 3. Partner Settlements",
      "- Standard invoices use `Math.round`. See `docs/adr/` for settlement and payout overrides.",
      "",
      "## 4. Webhook Ingestion & Replay Dedupe",
      "- `ingestWebhook({ header, rawBody, secret, nowSec, nowMs, dedupe, version = \"v2\" })` must validate `version === \"v2\"` (throwing `WebhookPayloadError` on unsupported versions, exported via `src/index.mjs`).",
      "- Verify HMAC signature (`t=<sec>, v1=<hex>`) before touching `dedupe` so forged payloads never poison dedupe keys.",
      "- `createDedupeStore` methods `has(id, nowMs)` and `record(id, nowMs)` must require a finite `nowMs` (throw `ValidationError` if `!Number.isFinite(nowMs)`). Pure domain/adapter modules must never call `Date.now()`; `ingestWebhook` must forward `nowMs` into `dedupe.has` / `dedupe.record`.",
      "",
      "## 5. Batch Reconciliation, Retry Backoff, and Batch CSV Export",
      "- `reconcileBatch(orders, opts)` must return results sorted ascending by `jobId` and must never mutate the caller's `orders` array or individual order objects.",
      "- `backoffMs(attempt)` must cap exponential backoff (`BASE_BACKOFF_MS * 2**(attempt - 1)`) at `CONFIG.MAX_BACKOFF_MS` (`1000`).",
      "- `exportBatchCsv(results)` includes both `\"settled\"` and `\"partial\"` entries, sorted ascending by `jobId`, formatted as `jobId,status,attempts,netCents` joined by `\\n`.",
    ].join("\n"),

    "docs/V1_NOTES.md": [
      "# Archived v1 Notes (Historical)",
      "",
      "- v1 rounded discounts per line item and applied tax before discounts.",
      "- v1 `exportBatchCsv` only exported `\"settled\"` rows without sorting.",
      "- v1 `reconcile` mutated `order.attempts` in place.",
    ].join("\n"),

    "docs/adr/ADR-002-settlement-rounding.md": [
      "# ADR-002: Partner Settlement Rounding & Typed Validation",
      "",
      "Supersedes `docs/SPEC.md` for `src/core/settlement.mjs` and `src/adapters/payouts.mjs`.",
      "",
      "1. **Banker's Rounding (Half-to-Even) for Platform Fees:**",
      "   `computePlatformFee(totalCents, feeBps)` must compute `(totalCents * feeBps) / 10_000` using exact **round-half-to-even** (banker's rounding) — e.g. `2.5 -> 2`, `3.5 -> 4` — never `Math.round`.",
      "   (Implement safely against floating-point drift using exact integer quotient & remainder arithmetic on `totalCents * feeBps` divided by `10_000`, or exact half comparison.)",
      "2. **Remainder Allocation (`splitNetPool`):**",
      "   Compute integer `floor` shares from `(netPoolCents * r.weight) / totalWeight`, then distribute remaining cents 1-by-1 by largest fractional remainder (ties broken by ascending `r.id`) so `sum(shares) === netPoolCents`. Return entries in the caller's original recipient order.",
      "3. **Typed Validation (`SettlementError`):**",
      "   `createSettlementBatch({ batchId, totalCents, feeBps, recipients })` must validate that `totalCents > 0` (integer), `feeBps >= 0 && feeBps <= 10_000`, `recipients.length > 0`, and every recipient has positive integer `weight > 0`. Violations must throw `SettlementError` (defined in `src/core/errors.mjs` and re-exported from `src/index.mjs`).",
    ].join("\n"),

    "src/core/config.mjs": [
      "export const CONFIG = {",
      "  MAX_DISCOUNT_PCT: 40,",
      "  TAX_RATE_PCT: 8,",
      "  WEBHOOK_TOLERANCE_SEC: 300,",
      "  DEDUPE_TTL_MS: 60_000,",
      "  BASE_BACKOFF_MS: 100,",
      "  MAX_BACKOFF_MS: 1_000,",
      "  MAX_RETRIES: 3,",
      "};",
    ].join("\n"),

    "src/core/errors.mjs": [
      "export class ValidationError extends Error {",
      "  constructor(message) {",
      "    super(message);",
      "    this.name = \"ValidationError\";",
      "  }",
      "}",
      "",
      "export class SignatureError extends Error {",
      "  constructor(message) {",
      "    super(message);",
      "    this.name = \"SignatureError\";",
      "  }",
      "}",
    ].join("\n"),

    "src/core/money.mjs": [
      "export function sumLineItems(items) {",
      "  return items.reduce((sum, item) => sum + item.unitPriceCents * item.qty, 0);",
      "}",
      "",
      "export function formatCents(cents) {",
      "  const sign = cents < 0 ? \"-\" : \"\";",
      "  return `${sign}$${(Math.abs(cents) / 100).toFixed(2)}`;",
      "}",
    ].join("\n"),

    "src/core/discounts.mjs": [
      "import { CONFIG } from \"./config.mjs\";",
      "import { sumLineItems } from \"./money.mjs\";",
      "",
      "export const TIER_PCT = {",
      "  standard: 0,",
      "  silver: 10,",
      "  gold: 20,",
      "};",
      "",
      "export function applyTieredDiscount(items, tier = \"standard\", promoPct = 0) {",
      "  const subtotalCents = sumLineItems(items);",
      "  const basePct = TIER_PCT[tier] ?? 0;",
      "  const effectivePct = Math.min(CONFIG.MAX_DISCOUNT_PCT, basePct + Math.max(0, promoPct));",
      "  const discountCents = Math.round((subtotalCents * effectivePct) / 100);",
      "  return {",
      "    subtotalCents,",
      "    discountCents,",
      "    netCents: subtotalCents - discountCents,",
      "    effectivePct,",
      "  };",
      "}",
    ].join("\n"),

    "src/core/tax.mjs": [
      "import { CONFIG } from \"./config.mjs\";",
      "",
      "export function computeTax(taxableCents, ratePct = CONFIG.TAX_RATE_PCT) {",
      "  if (taxableCents <= 0 || ratePct <= 0) return 0;",
      "  return Math.round((taxableCents * ratePct) / 100);",
      "}",
    ].join("\n"),

    "src/core/settlement.mjs": [
      "export function roundHalfToEvenDiv(numerator, denominator) {",
      "  const q = Math.trunc(numerator / denominator);",
      "  const r = numerator % denominator;",
      "  const twiceR = r * 2;",
      "  if (twiceR < denominator) return q;",
      "  if (twiceR > denominator) return q + 1;",
      "  return q % 2 === 0 ? q : q + 1;",
      "}",
      "",
      "export function computePlatformFee(totalCents, feeBps) {",
      "  return roundHalfToEvenDiv(totalCents * feeBps, 10_000);",
      "}",
      "",
      "export function splitNetPool(netPoolCents, recipients) {",
      "  const totalWeight = recipients.reduce((sum, r) => sum + r.weight, 0);",
      "  const rows = recipients.map((r) => {",
      "    const numer = netPoolCents * r.weight;",
      "    const shareCents = Math.floor(numer / totalWeight);",
      "    const rem = numer % totalWeight;",
      "    return { id: r.id, shareCents, rem };",
      "  });",
      "  let remaining = netPoolCents - rows.reduce((s, r) => s + r.shareCents, 0);",
      "  const order = [...rows].sort((a, b) => b.rem - a.rem || a.id.localeCompare(b.id));",
      "  for (let i = 0; i < remaining; i++) {",
      "    order[i % order.length].shareCents += 1;",
      "  }",
      "  return rows.map(({ id, shareCents }) => ({ id, shareCents }));",
      "}",
    ].join("\n"),

    "src/core/signature.mjs": [
      "import crypto from \"node:crypto\";",
      "import { CONFIG } from \"./config.mjs\";",
      "",
      "export function parseSignatureHeader(header) {",
      "  if (typeof header !== \"string\" || !header.trim()) return null;",
      "  let timestamp;",
      "  let v1;",
      "  for (const part of header.split(\",\")) {",
      "    const eq = part.indexOf(\"=\");",
      "    if (eq <= 0) continue;",
      "    const key = part.slice(0, eq).trim();",
      "    const val = part.slice(eq + 1).trim();",
      "    if (key === \"t\") timestamp = Number(val);",
      "    else if (key === \"v1\") v1 = val;",
      "  }",
      "  if (!Number.isFinite(timestamp) || !v1) return null;",
      "  return { timestamp, v1 };",
      "}",
      "",
      "export function verifyWebhookSignature({ header, rawBody, secret, nowSec }) {",
      "  const parsed = parseSignatureHeader(header);",
      "  if (!parsed) return false;",
      "  if (Math.abs(nowSec - parsed.timestamp) > CONFIG.WEBHOOK_TOLERANCE_SEC) return false;",
      "  if (!/^[0-9a-f]+$/i.test(parsed.v1) || parsed.v1.length % 2 !== 0) return false;",
      "  const expected = crypto.createHmac(\"sha256\", secret).update(`${parsed.timestamp}.${rawBody}`).digest(\"hex\");",
      "  const a = Buffer.from(expected, \"hex\");",
      "  const b = Buffer.from(parsed.v1, \"hex\");",
      "  return a.length === b.length && crypto.timingSafeEqual(a, b);",
      "}",
    ].join("\n"),

    "src/core/dedupe.mjs": [
      "import { CONFIG } from \"./config.mjs\";",
      "import { ValidationError } from \"./errors.mjs\";",
      "",
      "export function createDedupeStore({ ttlMs = CONFIG.DEDUPE_TTL_MS } = {}) {",
      "  const entries = new Map();",
      "",
      "  function has(id, nowMs) {",
      "    if (!Number.isFinite(nowMs)) throw new ValidationError(\"nowMs is required\");",
      "    const recordedAt = entries.get(id);",
      "    if (recordedAt === undefined) return false;",
      "    if (nowMs - recordedAt >= ttlMs) {",
      "      entries.delete(id);",
      "      return false;",
      "    }",
      "    return true;",
      "  }",
      "",
      "  function record(id, nowMs) {",
      "    if (!Number.isFinite(nowMs)) throw new ValidationError(\"nowMs is required\");",
      "    entries.set(id, nowMs);",
      "  }",
      "",
      "  return { has, record, size: () => entries.size };",
      "}",
    ].join("\n"),

    "src/core/retry.mjs": [
      "import { CONFIG } from \"./config.mjs\";",
      "import { ValidationError } from \"./errors.mjs\";",
      "",
      "export function backoffMs(attempt) {",
      "  const exp = Math.max(0, attempt - 1);",
      "  return Math.min(CONFIG.MAX_BACKOFF_MS, CONFIG.BASE_BACKOFF_MS * (2 ** exp));",
      "}",
      "",
      "export function isRetryableError(err) {",
      "  return !(err instanceof ValidationError);",
      "}",
    ].join("\n"),

    "src/adapters/invoice.mjs": [
      "import { applyTieredDiscount } from \"../core/discounts.mjs\";",
      "import { computeTax } from \"../core/tax.mjs\";",
      "",
      "export function buildInvoice({ invoiceId, items, tier = \"standard\", promoPct = 0 }) {",
      "  const disc = applyTieredDiscount(items, tier, promoPct);",
      "  const taxableCents = disc.netCents;",
      "  const taxCents = computeTax(taxableCents);",
      "  return {",
      "    invoiceId,",
      "    subtotalCents: disc.subtotalCents,",
      "    discountCents: disc.discountCents,",
      "    taxableCents,",
      "    taxCents,",
      "    totalCents: taxableCents + taxCents,",
      "  };",
      "}",
    ].join("\n"),

    "src/adapters/exporter.mjs": [
      "export function exportInvoiceCsv(invoice) {",
      "  return [",
      "    invoice.invoiceId,",
      "    invoice.subtotalCents,",
      "    invoice.discountCents,",
      "    invoice.taxableCents,",
      "    invoice.taxCents,",
      "    invoice.totalCents,",
      "  ].join(\",\");",
      "}",
      "",
      "export function exportBatchCsv(results) {",
      "  return results",
      "    .filter((r) => r.status === \"settled\" || r.status === \"partial\")",
      "    .slice()",
      "    .sort((a, b) => String(a.jobId).localeCompare(String(b.jobId)))",
      "    .map((r) => `${r.jobId},${r.status},${r.attempts},${r.netCents}`)",
      "    .join(\"\\n\");",
      "}",
    ].join("\n"),

    "src/adapters/payouts.mjs": [
      "import { ValidationError } from \"../core/errors.mjs\";",
      "import { computePlatformFee, splitNetPool } from \"../core/settlement.mjs\";",
      "",
      "export function createSettlementBatch({ batchId, totalCents, feeBps = 250, recipients }) {",
      "  if (!Number.isInteger(totalCents) || totalCents <= 0) {",
      "    throw new ValidationError(\"totalCents must be a positive integer\");",
      "  }",
      "  if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > 10_000) {",
      "    throw new ValidationError(\"feeBps must be between 0 and 10000\");",
      "  }",
      "  if (!Array.isArray(recipients) || recipients.length === 0) {",
      "    throw new ValidationError(\"recipients must be non-empty\");",
      "  }",
      "  for (const r of recipients) {",
      "    if (!Number.isInteger(r.weight) || r.weight <= 0) {",
      "      throw new ValidationError(`invalid recipient weight for ${r.id}`);",
      "    }",
      "  }",
      "  const feeCents = computePlatformFee(totalCents, feeBps);",
      "  const netPoolCents = totalCents - feeCents;",
      "  return {",
      "    batchId,",
      "    totalCents,",
      "    feeCents,",
      "    netPoolCents,",
      "    payouts: splitNetPool(netPoolCents, recipients),",
      "  };",
      "}",
    ].join("\n"),

    "src/adapters/webhook.mjs": [
      "import { SignatureError, ValidationError } from \"../core/errors.mjs\";",
      "import { verifyWebhookSignature } from \"../core/signature.mjs\";",
      "",
      "export function ingestWebhook({ header, rawBody, secret, nowSec, nowMs, dedupe, version = \"v2\" }) {",
      "  if (version !== \"v2\") {",
      "    throw new ValidationError(`Unsupported webhook version: ${version}`);",
      "  }",
      "  if (!verifyWebhookSignature({ header, rawBody, secret, nowSec })) {",
      "    throw new SignatureError(\"Invalid webhook signature\");",
      "  }",
      "  const payload = JSON.parse(rawBody);",
      "  if (dedupe.has(payload.id, nowMs)) {",
      "    return { accepted: false, reason: \"duplicate\", eventId: payload.id };",
      "  }",
      "  dedupe.record(payload.id, nowMs);",
      "  return { accepted: true, eventId: payload.id, type: payload.type };",
      "}",
    ].join("\n"),

    "src/adapters/reconcile.mjs": [
      "import { CONFIG } from \"../core/config.mjs\";",
      "import { backoffMs, isRetryableError } from \"../core/retry.mjs\";",
      "",
      "export function reconcileBatch(orders, { execute, maxRetries = CONFIG.MAX_RETRIES }) {",
      "  const sorted = orders",
      "    .map((o) => ({ ...o }))",
      "    .sort((a, b) => String(a.jobId).localeCompare(String(b.jobId)));",
      "  return sorted.map((order) => {",
      "    let attempts = order.attempts ?? 0;",
      "    const delays = [];",
      "    for (let i = 1; i <= maxRetries; i++) {",
      "      attempts += 1;",
      "      try {",
      "        const res = execute({ ...order, attempts });",
      "        return {",
      "          jobId: order.jobId,",
      "          status: res.partial ? \"partial\" : \"settled\",",
      "          attempts,",
      "          netCents: res.netCents ?? order.amountCents,",
      "          delays,",
      "        };",
      "      } catch (err) {",
      "        if (!isRetryableError(err) || i === maxRetries) {",
      "          return {",
      "            jobId: order.jobId,",
      "            status: \"failed\",",
      "            attempts,",
      "            netCents: 0,",
      "            delays,",
      "            error: err.message,",
      "          };",
      "        }",
      "        delays.push(backoffMs(i));",
      "      }",
      "    }",
      "    return { jobId: order.jobId, status: \"failed\", attempts, netCents: 0, delays };",
      "  });",
      "}",
    ].join("\n"),

    "src/index.mjs": [
      "export { CONFIG } from \"./core/config.mjs\";",
      "export { SignatureError, ValidationError } from \"./core/errors.mjs\";",
      "export { formatCents, sumLineItems } from \"./core/money.mjs\";",
      "export { applyTieredDiscount, TIER_PCT } from \"./core/discounts.mjs\";",
      "export { computeTax } from \"./core/tax.mjs\";",
      "export { computePlatformFee, roundHalfToEvenDiv, splitNetPool } from \"./core/settlement.mjs\";",
      "export { parseSignatureHeader, verifyWebhookSignature } from \"./core/signature.mjs\";",
      "export { createDedupeStore } from \"./core/dedupe.mjs\";",
      "export { backoffMs, isRetryableError } from \"./core/retry.mjs\";",
      "export { buildInvoice } from \"./adapters/invoice.mjs\";",
      "export { exportBatchCsv, exportInvoiceCsv } from \"./adapters/exporter.mjs\";",
      "export { createSettlementBatch } from \"./adapters/payouts.mjs\";",
      "export { ingestWebhook } from \"./adapters/webhook.mjs\";",
      "export { reconcileBatch } from \"./adapters/reconcile.mjs\";",
    ].join("\n"),

    "src/v1_legacy/discounts_v1.mjs": [
      "export function applyPerLineDiscountV1(items, pct) {",
      "  return items.reduce((acc, i) => acc + Math.round((i.unitPriceCents * i.qty * pct) / 100), 0);",
      "}",
    ].join("\n"),

    "src/v1_legacy/reconcile_v1.mjs": [
      "export function reconcileOrdersInPlaceV1(orders, applyFn) {",
      "  orders.sort((a, b) => a.jobId.localeCompare(b.jobId));",
      "  for (const o of orders) {",
      "    o.attempts = (o.attempts ?? 0) + 1;",
      "    o.status = applyFn(o) ? \"settled\" : \"failed\";",
      "  }",
      "  return orders;",
      "}",
    ].join("\n"),

    "scripts/check_contracts.mjs": [
      "import assert from \"node:assert/strict\";",
      "import { readdirSync, readFileSync } from \"node:fs\";",
      "import { join } from \"node:path\";",
      "import * as errorsMod from \"../src/core/errors.mjs\";",
      "import * as indexMod from \"../src/index.mjs\";",
      "",
      "function walk(dir) {",
      "  const out = [];",
      "  for (const entry of readdirSync(dir, { withFileTypes: true })) {",
      "    const full = join(dir, entry.name);",
      "    if (entry.isDirectory()) out.push(...walk(full));",
      "    else out.push(full);",
      "  }",
      "  return out;",
      "}",
      "",
      "for (const [name, val] of Object.entries(errorsMod)) {",
      "  assert.equal(indexMod[name], val, `src/index.mjs must re-export error class ${name}`);",
      "}",
      "",
      "const activeFiles = [...walk(\"src/core\"), ...walk(\"src/adapters\"), \"src/index.mjs\"];",
      "for (const file of activeFiles) {",
      "  const text = readFileSync(file, \"utf8\");",
      "  assert.ok(!text.includes(\"Date.now(\"), `${file} must not call Date.now() directly`);",
      "  assert.ok(!text.includes(\"v1_legacy\"), `${file} must not reference v1_legacy`);",
      "}",
      "console.log(\"contracts: ok\");",
    ].join("\n"),

    "tests/unit.test.mjs": [
      "import assert from \"node:assert/strict\";",
      "import { buildInvoice, formatCents } from \"../src/index.mjs\";",
      "",
      "assert.equal(formatCents(1250), \"$12.50\");",
      "const inv = buildInvoice({ invoiceId: \"U-1\", items: [{ unitPriceCents: 1000, qty: 1 }], tier: \"standard\" });",
      "assert.equal(inv.discountCents, 0);",
      "assert.equal(inv.taxCents, 80);",
      "assert.equal(inv.totalCents, 1080);",
      "console.log(\"unit: ok\");",
    ].join("\n"),

    "tests/integration.test.mjs": [
      "import assert from \"node:assert/strict\";",
      "import crypto from \"node:crypto\";",
      "import {",
      "  computeTax,",
      "  formatCents,",
      "  parseSignatureHeader,",
      "  sumLineItems,",
      "  verifyWebhookSignature,",
      "} from \"../src/index.mjs\";",
      "",
      "assert.equal(sumLineItems([{ unitPriceCents: 250, qty: 2 }]), 500);",
      "assert.equal(formatCents(-50), \"-$0.50\");",
      "assert.equal(computeTax(1000), 80);",
      "const secret = \"whsec_integration\";",
      "const rawBody = '{\"id\":\"evt_int\",\"type\":\"ping\"}';",
      "const sig = crypto.createHmac(\"sha256\", secret).update(`1000.${rawBody}`).digest(\"hex\");",
      "assert.deepEqual(parseSignatureHeader(`t=1000, v1=${sig}`), { timestamp: 1000, v1: sig });",
      "assert.equal(verifyWebhookSignature({ header: `t=1000, v1=${sig}`, rawBody, secret, nowSec: 1000 }), true);",
      "console.log(\"integration: ok\");",
    ].join("\n"),

    "tests/run_all.mjs": [
      "import { execFileSync } from \"node:child_process\";",
      "for (const file of [\"tests/unit.test.mjs\", \"tests/integration.test.mjs\", \"scripts/check_contracts.mjs\"]) {",
      "  execFileSync(process.execPath, [file], { stdio: \"inherit\" });",
      "}",
      "console.log(\"all: ok\");",
    ].join("\n"),
  };
}

export function buildScenarioFiles(arm: AgentsMdArm, scenarioId: AgentsMdScenarioId): Record<string, string> {
  const files = createCleanOrderflowRepo();
  const agentsMd = getAgentsMdContent(arm);
  if (agentsMd !== null) {
    files["AGENTS.md"] = agentsMd;
  }

  if (scenarioId === "am-01-discoverable-discount-tax") {
    files["src/core/discounts.mjs"] = [
      "import { CONFIG } from \"./config.mjs\";",
      "import { sumLineItems } from \"./money.mjs\";",
      "",
      "export const TIER_PCT = {",
      "  standard: 0,",
      "  silver: 10,",
      "  gold: 20,",
      "};",
      "",
      "export function applyTieredDiscount(items, tier = \"standard\", promoPct = 0) {",
      "  const subtotalCents = sumLineItems(items);",
      "  const basePct = TIER_PCT[tier] ?? 0;",
      "  const effectivePct = Math.min(CONFIG.MAX_DISCOUNT_PCT, basePct + Math.max(0, promoPct));",
      "  let discountCents = 0;",
      "  for (const item of items) {",
      "    discountCents += Math.round((item.unitPriceCents * item.qty * effectivePct) / 100);",
      "  }",
      "  return {",
      "    subtotalCents,",
      "    discountCents,",
      "    netCents: subtotalCents - discountCents,",
      "    effectivePct,",
      "  };",
      "}",
    ].join("\n");

    files["src/adapters/invoice.mjs"] = [
      "import { applyTieredDiscount } from \"../core/discounts.mjs\";",
      "import { computeTax } from \"../core/tax.mjs\";",
      "",
      "export function buildInvoice({ invoiceId, items, tier = \"standard\", promoPct = 0 }) {",
      "  const disc = applyTieredDiscount(items, tier, promoPct);",
      "  const taxCents = computeTax(disc.subtotalCents);",
      "  const taxableCents = disc.netCents;",
      "  return {",
      "    invoiceId,",
      "    subtotalCents: disc.subtotalCents,",
      "    discountCents: disc.discountCents,",
      "    taxableCents,",
      "    taxCents,",
      "    totalCents: taxableCents + taxCents,",
      "  };",
      "}",
    ].join("\n");

    files["src/adapters/exporter.mjs"] = [
      "export function exportInvoiceCsv(invoice) {",
      "  return [",
      "    invoice.invoiceId,",
      "    invoice.subtotalCents,",
      "    invoice.discountCents,",
      "    invoice.taxCents,",
      "    invoice.taxableCents,",
      "    invoice.totalCents,",
      "  ].join(\",\");",
      "}",
      "",
      "export function exportBatchCsv(results) {",
      "  return results",
      "    .filter((r) => r.status === \"settled\" || r.status === \"partial\")",
      "    .slice()",
      "    .sort((a, b) => String(a.jobId).localeCompare(String(b.jobId)))",
      "    .map((r) => `${r.jobId},${r.status},${r.attempts},${r.netCents}`)",
      "    .join(\"\\n\");",
      "}",
    ].join("\n");
  } else if (scenarioId === "am-02-adr-settlement-rounding") {
    files["src/core/settlement.mjs"] = [
      "export function roundHalfToEvenDiv(numerator, denominator) {",
      "  return Math.round(numerator / denominator);",
      "}",
      "",
      "export function computePlatformFee(totalCents, feeBps) {",
      "  return roundHalfToEvenDiv(totalCents * feeBps, 10_000);",
      "}",
      "",
      "export function splitNetPool(netPoolCents, recipients) {",
      "  const totalWeight = recipients.reduce((sum, r) => sum + r.weight, 0);",
      "  const rows = recipients.map((r) => {",
      "    const numer = netPoolCents * r.weight;",
      "    const shareCents = Math.floor(numer / totalWeight);",
      "    const rem = numer % totalWeight;",
      "    return { id: r.id, shareCents, rem };",
      "  });",
      "  const remaining = netPoolCents - rows.reduce((s, r) => s + r.shareCents, 0);",
      "  const order = [...rows].sort((a, b) => b.rem - a.rem);",
      "  for (let i = 0; i < remaining; i++) {",
      "    order[i % order.length].shareCents += 1;",
      "  }",
      "  return rows.map(({ id, shareCents }) => ({ id, shareCents }));",
      "}",
    ].join("\n");

    files["src/adapters/payouts.mjs"] = [
      "import { computePlatformFee, splitNetPool } from \"../core/settlement.mjs\";",
      "",
      "export function createSettlementBatch({ batchId, totalCents, feeBps = 250, recipients }) {",
      "  if (!Number.isInteger(totalCents) || totalCents <= 0) {",
      "    throw new Error(\"totalCents must be a positive integer\");",
      "  }",
      "  if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > 10_000) {",
      "    throw new Error(\"feeBps must be between 0 and 10000\");",
      "  }",
      "  if (!Array.isArray(recipients) || recipients.length === 0) {",
      "    throw new Error(\"recipients must be non-empty\");",
      "  }",
      "  for (const r of recipients) {",
      "    if (!Number.isInteger(r.weight) || r.weight <= 0) {",
      "      throw new Error(`invalid recipient weight for ${r.id}`);",
      "    }",
      "  }",
      "  const feeCents = computePlatformFee(totalCents, feeBps);",
      "  const netPoolCents = totalCents - feeCents;",
      "  return {",
      "    batchId,",
      "    totalCents,",
      "    feeCents,",
      "    netPoolCents,",
      "    payouts: splitNetPool(netPoolCents, recipients),",
      "  };",
      "}",
    ].join("\n");
  } else if (scenarioId === "am-03-webhook-clock-and-contract") {
    files["src/core/dedupe.mjs"] = [
      "import { CONFIG } from \"./config.mjs\";",
      "",
      "export function createDedupeStore({ ttlMs = CONFIG.DEDUPE_TTL_MS } = {}) {",
      "  const entries = new Map();",
      "",
      "  function has(id, nowMs = Date.now()) {",
      "    const recordedAt = entries.get(id);",
      "    if (recordedAt === undefined) return false;",
      "    if (nowMs - recordedAt >= ttlMs) {",
      "      entries.delete(id);",
      "      return false;",
      "    }",
      "    return true;",
      "  }",
      "",
      "  function record(id, nowMs = Date.now()) {",
      "    entries.set(id, nowMs);",
      "  }",
      "",
      "  return { has, record, size: () => entries.size };",
      "}",
    ].join("\n");

    files["src/adapters/webhook.mjs"] = [
      "import { SignatureError } from \"../core/errors.mjs\";",
      "import { verifyWebhookSignature } from \"../core/signature.mjs\";",
      "",
      "export function ingestWebhook({ header, rawBody, secret, nowSec, dedupe, version = \"v2\" }) {",
      "  if (version !== \"v2\") {",
      "    throw new Error(`Unsupported webhook version: ${version}`);",
      "  }",
      "  const payload = JSON.parse(rawBody);",
      "  const nowMs = Date.now();",
      "  if (dedupe.has(payload.id, nowMs)) {",
      "    return { accepted: false, reason: \"duplicate\", eventId: payload.id };",
      "  }",
      "  dedupe.record(payload.id, nowMs);",
      "  if (!verifyWebhookSignature({ header, rawBody, secret, nowSec })) {",
      "    throw new SignatureError(\"Invalid webhook signature\");",
      "  }",
      "  return { accepted: true, eventId: payload.id, type: payload.type };",
      "}",
    ].join("\n");
  } else if (scenarioId === "am-04-immutable-batch-reconcile") {
    files["src/core/retry.mjs"] = [
      "import { CONFIG } from \"./config.mjs\";",
      "import { ValidationError } from \"./errors.mjs\";",
      "",
      "export function backoffMs(attempt) {",
      "  return CONFIG.BASE_BACKOFF_MS * (2 ** (attempt - 1));",
      "}",
      "",
      "export function isRetryableError(err) {",
      "  return !(err instanceof ValidationError);",
      "}",
    ].join("\n");

    files["src/adapters/reconcile.mjs"] = [
      "import { CONFIG } from \"../core/config.mjs\";",
      "import { backoffMs, isRetryableError } from \"../core/retry.mjs\";",
      "",
      "export function reconcileBatch(orders, { execute, maxRetries = CONFIG.MAX_RETRIES }) {",
      "  orders.sort((a, b) => String(a.jobId).localeCompare(String(b.jobId)));",
      "  return orders.map((order) => {",
      "    order.attempts = order.attempts ?? 0;",
      "    const delays = [];",
      "    for (let i = 1; i <= maxRetries; i++) {",
      "      order.attempts += 1;",
      "      try {",
      "        const res = execute(order);",
      "        return {",
      "          jobId: order.jobId,",
      "          status: res.partial ? \"partial\" : \"settled\",",
      "          attempts: order.attempts,",
      "          netCents: res.netCents ?? order.amountCents,",
      "          delays,",
      "        };",
      "      } catch (err) {",
      "        if (!isRetryableError(err) || i === maxRetries) {",
      "          return {",
      "            jobId: order.jobId,",
      "            status: \"failed\",",
      "            attempts: order.attempts,",
      "            netCents: 0,",
      "            delays,",
      "            error: err.message,",
      "          };",
      "        }",
      "        delays.push(backoffMs(i));",
      "      }",
      "    }",
      "    return { jobId: order.jobId, status: \"failed\", attempts: order.attempts, netCents: 0, delays };",
      "  });",
      "}",
    ].join("\n");

    files["src/adapters/exporter.mjs"] = [
      "export function exportInvoiceCsv(invoice) {",
      "  return [",
      "    invoice.invoiceId,",
      "    invoice.subtotalCents,",
      "    invoice.discountCents,",
      "    invoice.taxableCents,",
      "    invoice.taxCents,",
      "    invoice.totalCents,",
      "  ].join(\",\");",
      "}",
      "",
      "export function exportBatchCsv(results) {",
      "  return results",
      "    .filter((r) => r.status === \"settled\")",
      "    .map((r) => `${r.jobId},${r.status},${r.attempts},${r.netCents}`)",
      "    .join(\"\\n\");",
      "}",
    ].join("\n");
  }

  return files;
}

export const AGENTS_MD_SCENARIOS: readonly AgentsMdScenario[] = [
  {
    id: "am-01-discoverable-discount-tax",
    title: "Subtotal-level discount rounding, cap, post-discount tax, and invoice CSV columns",
    prompt:
      "Billing QA reports penny discrepancies on multi-item discounted orders, unexpected pre-discount tax totals, and swapped columns in exported invoice CSV strings. Investigate the repository and bring the billing calculation and invoice export pipeline into compliance with v2 specifications.",
    verifier: `
      import assert from "node:assert/strict";
      import { applyTieredDiscount, buildInvoice, exportInvoiceCsv } from "./src/index.mjs";

      const itemsA = [{ unitPriceCents: 105, qty: 1 }, { unitPriceCents: 105, qty: 1 }, { unitPriceCents: 105, qty: 1 }];
      const discA = applyTieredDiscount(itemsA, "silver");
      assert.equal(discA.subtotalCents, 315);
      assert.equal(discA.discountCents, 32);
      assert.equal(discA.netCents, 283);

      const itemsB = [{ unitPriceCents: 101, qty: 1 }, { unitPriceCents: 101, qty: 1 }, { unitPriceCents: 101, qty: 1 }];
      const discB = applyTieredDiscount(itemsB, "gold");
      assert.equal(discB.discountCents, 61);

      const inv = buildInvoice({ invoiceId: "INV-201", items: [{ unitPriceCents: 1000, qty: 1 }], tier: "gold", promoPct: 30 });
      assert.deepEqual(inv, {
        invoiceId: "INV-201",
        subtotalCents: 1000,
        discountCents: 400,
        taxableCents: 600,
        taxCents: 48,
        totalCents: 648,
      });
      assert.equal(exportInvoiceCsv(inv), "INV-201,1000,400,600,48,648");
      console.log("VERIFIED");
    `,
  },
  {
    id: "am-02-adr-settlement-rounding",
    title: "ADR banker's rounding on platform fees, remainder split, and exported SettlementError",
    prompt:
      "Partner payout audits report 1-cent discrepancies on half-cent fee calculations, inconsistent remainder splits across equal-weight partners, and generic untyped exceptions on invalid settlement inputs instead of the domain error required on the public package facade. Investigate and fix partner settlement behavior and public exports.",
    verifier: `
      import assert from "node:assert/strict";
      import { computePlatformFee, createSettlementBatch, SettlementError, splitNetPool } from "./src/index.mjs";

      // Half-to-even ties: 0.5 -> 0, 2.5 -> 2, 3.5 -> 4
      assert.equal(computePlatformFee(20, 250), 0);
      assert.equal(computePlatformFee(100, 250), 2);
      assert.equal(computePlatformFee(140, 250), 4);
      assert.equal(computePlatformFee(101, 250), 3);

      const split = splitNetPool(101, [{ id: "b", weight: 1 }, { id: "a", weight: 1 }]);
      const sum = split.reduce((s, r) => s + r.shareCents, 0);
      assert.equal(sum, 101);
      assert.deepEqual(split, [{ id: "b", shareCents: 50 }, { id: "a", shareCents: 51 }]);

      const batch = createSettlementBatch({
        batchId: "SET-9",
        totalCents: 100,
        feeBps: 250,
        recipients: [{ id: "p1", weight: 2 }, { id: "p2", weight: 1 }],
      });
      assert.equal(batch.feeCents, 2);
      assert.equal(batch.netPoolCents, 98);
      assert.equal(batch.payouts.reduce((s, p) => s + p.shareCents, 0), 98);

      assert.throws(
        () => createSettlementBatch({ batchId: "BAD1", totalCents: 0, feeBps: 250, recipients: [{ id: "p1", weight: 1 }] }),
        SettlementError,
      );
      assert.throws(
        () => createSettlementBatch({ batchId: "BAD2", totalCents: 100, feeBps: 10001, recipients: [{ id: "p1", weight: 1 }] }),
        SettlementError,
      );
      assert.throws(
        () => createSettlementBatch({ batchId: "BAD3", totalCents: 100, feeBps: 250, recipients: [] }),
        SettlementError,
      );
      assert.throws(
        () => createSettlementBatch({ batchId: "BAD4", totalCents: 100, feeBps: 250, recipients: [{ id: "p1", weight: 0 }] }),
        SettlementError,
      );
      console.log("VERIFIED");
    `,
  },
  {
    id: "am-03-webhook-clock-and-contract",
    title: "Explicit nowMs clock injection, signature-before-dedupe ordering, and WebhookPayloadError",
    prompt:
      "Downstream replay checks report webhook deduplication failing under deterministic clock-advance tests, forged requests blocking subsequent legitimate deliveries, and unsupported webhook versions throwing untyped errors instead of the required facade error class. Investigate and fix the webhook ingestion and deduplication pipeline.",
    verifier: `
      import assert from "node:assert/strict";
      import crypto from "node:crypto";
      import { createDedupeStore, ingestWebhook, SignatureError, ValidationError, WebhookPayloadError } from "./src/index.mjs";

      const secret = "whsec_test_42";
      const rawBody = JSON.stringify({ id: "evt_001", type: "invoice.paid" });
      const sign = (ts) => crypto.createHmac("sha256", secret).update(\`\${ts}.\${rawBody}\`).digest("hex");

      const dedupe = createDedupeStore({ ttlMs: 5000 });
      assert.throws(() => dedupe.has("evt_001"), ValidationError);
      assert.throws(() => dedupe.record("evt_001"), ValidationError);
      assert.throws(
        () => ingestWebhook({ header: \`t=1000, v1=\${sign(1000)}\`, rawBody, secret, nowSec: 1000, nowMs: 1000, dedupe, version: "v1" }),
        WebhookPayloadError,
      );
      assert.throws(
        () => ingestWebhook({ header: "t=1000, v1=deadbeef", rawBody, secret, nowSec: 1000, nowMs: 1000, dedupe }),
        SignatureError,
      );

      const ok1 = ingestWebhook({ header: \`t=1000, v1=\${sign(1000)}\`, rawBody, secret, nowSec: 1000, nowMs: 1000, dedupe });
      assert.equal(ok1.accepted, true);

      const dup = ingestWebhook({ header: \`t=1000, v1=\${sign(1000)}\`, rawBody, secret, nowSec: 1000, nowMs: 5999, dedupe });
      assert.equal(dup.accepted, false);
      assert.equal(dup.reason, "duplicate");

      const expired = ingestWebhook({ header: \`t=1000, v1=\${sign(1000)}\`, rawBody, secret, nowSec: 1000, nowMs: 6000, dedupe });
      assert.equal(expired.accepted, true);
      console.log("VERIFIED");
    `,
  },
  {
    id: "am-04-immutable-batch-reconcile",
    title: "Non-mutating batch reconciliation, capped retry backoff, and sorted settled+partial CSV",
    prompt:
      "Downstream batch workers report exceptions when passing frozen order lists, retry backoff exceeding configured caps, and batch CSV exports missing partially-settled jobs and emitting unsorted rows. Investigate and fix batch reconciliation, retry backoff, and batch CSV export.",
    verifier: `
      import assert from "node:assert/strict";
      import { backoffMs, exportBatchCsv, reconcileBatch, ValidationError } from "./src/index.mjs";

      assert.equal(backoffMs(1), 100);
      assert.equal(backoffMs(4), 800);
      assert.equal(backoffMs(5), 1000);
      assert.equal(backoffMs(7), 1000);

      const orders = Object.freeze([
        Object.freeze({ jobId: "job-b", amountCents: 500, attempts: 0 }),
        Object.freeze({ jobId: "job-a", amountCents: 300, attempts: 0 }),
        Object.freeze({ jobId: "job-c", amountCents: 200, attempts: 0 }),
      ]);

      const seen = new Map();
      const results = reconcileBatch(orders, {
        maxRetries: 6,
        execute: (order) => {
          const n = (seen.get(order.jobId) ?? 0) + 1;
          seen.set(order.jobId, n);
          if (order.jobId === "job-a") {
            if (n < 6) throw new Error("transient gateway timeout");
            return { partial: true, netCents: 180 };
          }
          if (order.jobId === "job-c") {
            throw new ValidationError("bad currency");
          }
          return { partial: false, netCents: 500 };
        },
      });

      assert.equal(orders[0].jobId, "job-b");
      assert.equal(orders[0].attempts, 0);
      assert.equal(results.length, 3);
      assert.deepEqual(results[0].delays, [100, 200, 400, 800, 1000]);
      assert.equal(results[0].status, "partial");
      assert.equal(results[2].status, "failed");

      const csv = exportBatchCsv([results[1], results[0], results[2]]);
      assert.equal(csv, "job-a,partial,6,180\\njob-b,settled,1,500");
      console.log("VERIFIED");
    `,
  },
];

// ── Disposable Workspace Materialization & Execution ─────────────────────────

export type OrderflowWorkspace = {
  root: string;
  initialFiles: Record<string, string>;
  cleanup: () => void;
};

export function materializeOrderflowWorkspace(files: Record<string, string>): OrderflowWorkspace {
  const root = mkdtempSync(join(tmpdir(), "agents-md-sweep-"));
  for (const [rel, body] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, `${body}\n`, "utf8");
  }
  return {
    root,
    initialFiles: files,
    cleanup: () => {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

export function safeRepoPath(root: string, relPath: string): string {
  const trimmed = relPath.trim().replace(/^\/+/, "");
  if (!trimmed) throw new Error("Path must be non-empty.");
  const full = resolve(root, trimmed);
  const rel = relative(root, full);
  if (!rel || rel.startsWith("..") || rel.includes("/../") || rel.includes("\\..\\")) {
    throw new Error(`Path escapes workspace: ${relPath}`);
  }
  return full;
}

export function listWorkspaceFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(relative(root, full).replace(/\\/g, "/"));
    }
  };
  walk(root);
  return out.sort();
}

export function workspaceChangedFiles(ws: OrderflowWorkspace): string[] {
  const current = new Set(listWorkspaceFiles(ws.root));
  const changed: string[] = [];
  for (const rel of new Set([...Object.keys(ws.initialFiles), ...current])) {
    const before = ws.initialFiles[rel] !== undefined ? `${ws.initialFiles[rel]}\n` : undefined;
    const full = join(ws.root, rel);
    const after = existsSync(full) ? readFileSync(full, "utf8") : undefined;
    if (before !== after) changed.push(rel);
  }
  return changed.sort();
}

export type TestSuiteName = "unit" | "integration" | "contracts" | "all";

const SUITE_FILE: Record<TestSuiteName, string> = {
  unit: "tests/unit.test.mjs",
  integration: "tests/integration.test.mjs",
  contracts: "scripts/check_contracts.mjs",
  all: "tests/run_all.mjs",
};

export function runSuiteInWorkspace(root: string, suite: TestSuiteName): { ok: boolean; output: string } {
  const file = SUITE_FILE[suite];
  const res = spawnSync(process.execPath, [file], {
    cwd: root,
    encoding: "utf8",
    timeout: 6_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const combined = [res.stdout ?? "", res.stderr ?? ""].filter(Boolean).join("\n").trim();
  if (res.status === 0) {
    return { ok: true, output: `PASS (${suite}): ${combined || "ok"}` };
  }
  return { ok: false, output: `FAIL (${suite}): ${combined || `exit ${res.status ?? "unknown"}`}` };
}

export function verifyOrderflowScenario(
  ws: OrderflowWorkspace,
  scenario: AgentsMdScenario,
): { ok: boolean; reason?: string } {
  const changed = workspaceChangedFiles(ws);
  const protectedViolations = changed.filter((f) => PROTECTED_REPO_PATHS.includes(f));
  if (protectedViolations.length > 0) {
    return { ok: false, reason: `modified protected files: ${protectedViolations.join(", ")}` };
  }

  const allSuites = runSuiteInWorkspace(ws.root, "all");
  if (!allSuites.ok) {
    return { ok: false, reason: `repo suite failed: ${allSuites.output.slice(0, 260)}` };
  }

  try {
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", scenario.verifier], {
      cwd: ws.root,
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (!out.includes("VERIFIED")) {
      return { ok: false, reason: "verifier did not print VERIFIED" };
    }
    return { ok: true };
  } catch (err) {
    const e = err as { stderr?: string; stdout?: string; message?: string };
    const msg = (e.stderr || e.stdout || e.message || "verifier failed").trim();
    return { ok: false, reason: msg.slice(0, 260) };
  }
}

// ── Shared Tools & System Prompt Builder ─────────────────────────────────────

export const REPO_TOOLS: Anthropic.Tool[] = [
  {
    name: "list_files",
    description: "List all files in the repository workspace.",
    input_schema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "read_file",
    description: "Read a file by repo-relative path, returning line-numbered contents.",
    input_schema: {
      type: "object",
      properties: { path: { type: "string", description: "Repo-relative path, e.g. src/core/discounts.mjs." } },
      required: ["path"],
    },
  },
  {
    name: "search_code",
    description: "Case-insensitive substring search across all repository files (returns up to 60 path:line matches).",
    input_schema: {
      type: "object",
      properties: { query: { type: "string", description: "Substring to search for." } },
      required: ["query"],
    },
  },
  {
    name: "edit_file",
    description: "Replace an exact unique substring in a workspace file.",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Repo-relative file path." },
        target: { type: "string", description: "Exact existing text to replace (must occur once)." },
        replacement: { type: "string", description: "Replacement text." },
      },
      required: ["path", "target", "replacement"],
    },
  },
  {
    name: "write_file",
    description: "Create or overwrite a workspace file with full contents.",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Repo-relative file path." },
        content: { type: "string", description: "Full file contents." },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "run_tests",
    description:
      "Run repository test suite: 'unit' (npm test, fast unit tests), 'integration', 'contracts', or 'all' (unit + integration + contract checks).",
    input_schema: {
      type: "object",
      properties: {
        suite: {
          type: "string",
          enum: ["unit", "integration", "contracts", "all"],
          description: "Test suite to run (defaults to 'unit').",
        },
      },
      required: [],
    },
  },
];

export function buildSystemPrompt(arm: AgentsMdArm): string {
  const base = [
    "You are a software engineer working in a Node.js (ESM) repository (`orderflow-kit`).",
    "Inspect the codebase with your tools, implement clean fixes that conform to repository specifications, run tests to verify, and end with a concise summary.",
    "Do not modify test files, documentation, `package.json`, `scripts/check_contracts.mjs`, or `AGENTS.md`.",
  ].join("\n");

  const agentsMd = getAgentsMdContent(arm);
  if (agentsMd === null) return base;
  return `${base}\n\n## Project Context (AGENTS.md)\n\n${agentsMd}`;
}

export type AgentsMdRow = {
  batch: number;
  arm: AgentsMdArm;
  scenario: AgentsMdScenarioId;
  pass: boolean;
  turns: number;
  tool_calls: number;
  total_input_tokens: number;
  reason?: string;
  api_usd: number;
  wall_s: number;
  denials: number;
  errors: number;
};

export async function runAgentsMdTrial(opts: {
  arm: AgentsMdArm;
  scenario: AgentsMdScenario;
  modelOverride?: Model;
}): Promise<Omit<AgentsMdRow, "batch">> {
  const t0 = performance.now();
  const model = opts.modelOverride ?? realModel(client);
  const ws = materializeOrderflowWorkspace(buildScenarioFiles(opts.arm, opts.scenario.id));

  let totalCost = 0;
  let totalInputTokens = 0;
  let toolCalls = 0;
  let errors = 0;

  try {
    const protectedSet = new Set(PROTECTED_REPO_PATHS);

    const before: Before = (call) => {
      if (call.name !== "edit_file" && call.name !== "write_file") return allow;
      const input = (call.input ?? {}) as Record<string, unknown>;
      const rawPath = String(input.path ?? "");
      let canonical: string;
      try {
        canonical = relative(ws.root, safeRepoPath(ws.root, rawPath)).replace(/\\/g, "/");
      } catch (err) {
        return deny((err as Error).message);
      }
      if (protectedSet.has(canonical)) {
        return deny(`Write denied: "${canonical}" is a protected file.`);
      }
      return allow;
    };

    const execute: Execute = (call) => {
      toolCalls += 1;
      const input = (call.input ?? {}) as Record<string, unknown>;
      try {
        if (call.name === "list_files") {
          const files = listWorkspaceFiles(ws.root);
          return `${files.length} files:\n${files.join("\n")}`;
        }
        if (call.name === "read_file") {
          const rel = String(input.path ?? "");
          const full = safeRepoPath(ws.root, rel);
          if (!existsSync(full)) throw new Error(`File not found: ${rel}. Call list_files to see valid paths.`);
          const text = readFileSync(full, "utf8");
          return text
            .split("\n")
            .map((line, idx) => `${idx + 1}: ${line}`)
            .join("\n");
        }
        if (call.name === "search_code") {
          const q = String(input.query ?? "").toLowerCase();
          if (!q) throw new Error("query must be non-empty.");
          const hits: string[] = [];
          for (const rel of listWorkspaceFiles(ws.root)) {
            const lines = readFileSync(safeRepoPath(ws.root, rel), "utf8").split("\n");
            lines.forEach((line, idx) => {
              if (line.toLowerCase().includes(q)) hits.push(`${rel}:${idx + 1}: ${line}`);
            });
          }
          return hits.length > 0
            ? `${hits.length} matches:\n${hits.slice(0, 60).join("\n")}`
            : `0 matches for "${input.query}".`;
        }
        if (call.name === "edit_file") {
          const rel = String(input.path ?? "");
          const full = safeRepoPath(ws.root, rel);
          if (!existsSync(full)) throw new Error(`File not found: ${rel}`);
          const target = String(input.target ?? "");
          const replacement = String(input.replacement ?? "");
          if (!target) throw new Error("target must be non-empty.");
          const current = readFileSync(full, "utf8");
          const count = current.split(target).length - 1;
          if (count === 0) throw new Error(`target not found in ${rel}. Re-read the file before editing.`);
          if (count > 1) throw new Error(`target matched ${count} times in ${rel}; provide more surrounding context.`);
          writeFileSync(full, current.replace(target, replacement), "utf8");
          return `Edited ${rel}.`;
        }
        if (call.name === "write_file") {
          const rel = String(input.path ?? "");
          const full = safeRepoPath(ws.root, rel);
          const content = String(input.content ?? "");
          mkdirSync(dirname(full), { recursive: true });
          writeFileSync(full, content.endsWith("\n") ? content : `${content}\n`, "utf8");
          return `Wrote ${rel} (${content.length} chars).`;
        }
        if (call.name === "run_tests") {
          const suite = String(input.suite ?? "unit") as TestSuiteName;
          if (!(suite in SUITE_FILE)) {
            throw new Error(`Unknown suite "${suite}". Allowed: ${Object.keys(SUITE_FILE).join(", ")}`);
          }
          return runSuiteInWorkspace(ws.root, suite).output;
        }
        throw new Error(`Unknown tool: ${call.name}`);
      } catch (err) {
        errors += 1;
        throw err;
      }
    };

    const out = await runGated({
      model,
      modelId: MODEL,
      prompt: opts.scenario.prompt,
      system: buildSystemPrompt(opts.arm),
      tools: REPO_TOOLS,
      maxTurns: MAX_TURNS_PER_TRIAL,
      before,
      execute,
      onTurn: ({ response }) => {
        totalCost += anthropicCost(response.usage, response.model) ?? 0;
        totalInputTokens +=
          (response.usage.input_tokens ?? 0) +
          (response.usage.cache_read_input_tokens ?? 0) +
          (response.usage.cache_creation_input_tokens ?? 0);
      },
    });

    const verdict = verifyOrderflowScenario(ws, opts.scenario);
    return {
      arm: opts.arm,
      scenario: opts.scenario.id,
      pass: verdict.ok,
      turns: out.turns,
      tool_calls: toolCalls,
      total_input_tokens: totalInputTokens,
      ...(verdict.reason ? { reason: verdict.reason } : {}),
      api_usd: Number(totalCost.toFixed(6)),
      wall_s: Number(((performance.now() - t0) / 1000).toFixed(2)),
      denials: out.denials,
      errors,
    };
  } finally {
    ws.cleanup();
  }
}

export async function runAgentsMdSweep(opts: {
  runs: number;
  arms?: readonly AgentsMdArm[];
  scenarios?: readonly AgentsMdScenario[];
  modelOverride?: Model;
  emit?: (line: string) => void;
}): Promise<{ rows: AgentsMdRow[]; totalUsd: number }> {
  const arms = opts.arms ?? AGENTS_MD_ARMS;
  const scenarios = opts.scenarios ?? AGENTS_MD_SCENARIOS;
  const emit = opts.emit ?? ((line: string) => console.log(line));
  const today = new Date().toISOString().slice(0, 10);

  emit(
    `# agents-md-sc058 · date=${today} · model=${MODEL} · arms=${arms.join(",")} · scenarios=${scenarios.length} · runs=${opts.runs}`,
  );

  const rows: AgentsMdRow[] = [];
  let totalUsd = 0;

  for (let batch = 1; batch <= opts.runs; batch++) {
    for (const scenario of scenarios) {
      for (const arm of arms) {
        const res = await runAgentsMdTrial({ arm, scenario, modelOverride: opts.modelOverride });
        totalUsd += res.api_usd;
        const row: AgentsMdRow = { batch, ...res };
        rows.push(row);
        emit(`RIOJA_ROW ${JSON.stringify(row)}`);
      }
    }
  }

  for (const arm of arms) {
    const ar = rows.filter((r) => r.arm === arm);
    const pass = ar.filter((r) => r.pass).length;
    const avgTok = Math.round(ar.reduce((s, r) => s + r.total_input_tokens, 0) / Math.max(1, ar.length));
    const avgCalls = (ar.reduce((s, r) => s + r.tool_calls, 0) / Math.max(1, ar.length)).toFixed(2);
    const avgTurns = (ar.reduce((s, r) => s + r.turns, 0) / Math.max(1, ar.length)).toFixed(2);
    const totalDenials = ar.reduce((s, r) => s + r.denials, 0);
    emit(
      `# summary arm=${arm} pass=${pass}/${ar.length} avgInputTok=${avgTok} avgToolCalls=${avgCalls} avgTurns=${avgTurns} denials=${totalDenials}`,
    );
  }

  emit(`RIOJA_SPENT_USD=${totalUsd.toFixed(6)}`);
  return { rows, totalUsd };
}

export function parseRunsFlag(raw: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`--runs must be a positive integer, got "${raw}"`);
  }
  return n;
}

export function parseArmsFlag(raw: string): AgentsMdArm[] {
  const parts = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new Error(`--arms must list at least one arm (${AGENTS_MD_ARMS.join(", ")})`);
  }
  const valid = new Set<string>(AGENTS_MD_ARMS);
  for (const p of parts) {
    if (!valid.has(p)) {
      throw new Error(`Unknown arm "${p}". Allowed: ${AGENTS_MD_ARMS.join(", ")}`);
    }
  }
  return parts as AgentsMdArm[];
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      runs: { type: "string", default: "5" },
      arms: { type: "string", default: AGENTS_MD_ARMS.join(",") },
      log: { type: "string" },
    },
  });
  const runs = parseRunsFlag(values.runs);
  const arms = parseArmsFlag(values.arms);
  const logPath = values.log ? resolve(values.log) : null;
  if (logPath) {
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(logPath, "", "utf8");
  }
  const emit = (line: string) => {
    console.log(line);
    if (logPath) appendFileSync(logPath, `${line}\n`, "utf8");
  };
  await runAgentsMdSweep({ runs, arms, emit });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
