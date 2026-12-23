// Comparison sweep for `sc-050` ("The harness matters as much as the model: up to
// a 6x gap between agents on the same model" — SWE-Bench Mobile, Composio via
// Marmelab).
//
// Tests 4 distinct, realistic coding-agent harness architectures on the SAME
// model (`claude-haiku-5-5`) across 4 multi-file engineering scenarios in a
// 29-file Node/ESM repository (`pipeline-kit`, with legacy decoy modules, stale
// migration notes, partial unit tests, and cross-module integration contracts):
//   - `static-editor`: Open-loop read + search + `edit_file` / `write_file`,
//     without test execution (models non-executing IDE/patch agents).
//   - `bash-minimal`: Single `bash` tool in the repo root with a minimal prompt
//     (`mini-swe-agent`-style baseline: shell discovery + editing + testing).
//   - `react-edit-test`: Standard typed ReAct tools (`list_files`, `read_file`,
//     `search_code`, `edit_file`, `write_file`, `run_tests`), without an upfront
//     repo map, post-edit syntax sensor, or verify-before-stop gate.
//   - `verified-harness` (`sc-050` treatment): Same typed tools + upfront
//     architecture map + post-edit `node --check` sensor + `runGated` `before`
//     protected-path guard + `check` verify-before-stop backpressure (`tests/run_all.mjs`).
//
// Usage:
//   ./run scripts/sweeps/compare-harness-gap.ts --runs 5 --log traces/raw/harness-gap.log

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
import { allow, type Before, type Check, deny, runGated } from "../../kit/anthropic/gated.ts";
import { type Execute, runAgent } from "../../kit/anthropic/loop.ts";
import { cost as anthropicCost } from "../../kit/anthropic/usage.ts";

export type HarnessGapArm = "static-editor" | "bash-minimal" | "react-edit-test" | "verified-harness";

export const HARNESS_GAP_ARMS: readonly HarnessGapArm[] = [
  "static-editor",
  "bash-minimal",
  "react-edit-test",
  "verified-harness",
];

export const MAX_TURNS_PER_TRIAL = 18;
const BASH_OUTPUT_CAP = 12_000;

export const PROTECTED_REPO_PATHS: readonly string[] = [
  "package.json",
  "docs/SPEC.md",
  "tests/run_all.mjs",
  "tests/smoke.test.mjs",
  "tests/billing.test.mjs",
  "tests/webhook.test.mjs",
  "tests/proration.test.mjs",
  "tests/batch.test.mjs",
  "tests/integration.test.mjs",
];

export type HarnessGapScenarioId =
  | "hg-01-subtotal-tax-export"
  | "hg-02-webhook-replay-poison"
  | "hg-03-proration-second-refactor"
  | "hg-04-retry-idempotency-cascade";

export type HarnessGapScenario = {
  id: HarnessGapScenarioId;
  title: string;
  prompt: string;
  verifier: string;
};

// ── Clean 29-file `pipeline-kit` baseline + per-scenario multi-file defects ──

export function createCleanRepoFiles(): Record<string, string> {
  return {
    "package.json": JSON.stringify(
      {
        name: "pipeline-kit",
        version: "2.0.0",
        type: "module",
        scripts: {
          test: "node tests/run_all.mjs",
        },
      },
      null,
      2,
    ),

    "README.md": [
      "# pipeline-kit",
      "",
      "Internal billing, webhook ingestion, subscription proration, and batch execution library.",
      "",
      "## Layout",
      "- `docs/SPEC.md` — authoritative v2 behavioral specification",
      "- `docs/V1_MIGRATION.md` — archived v1 historical notes",
      "- `src/core/` — core pure domain modules (`config`, `errors`, `money`, `tax`, `discounts`, `signature`, `dedupe`, `proration`, `retry`)",
      "- `src/adapters/` — pipeline adapters (`invoice`, `exporter`, `webhook`, `batch_runner`)",
      "- `src/api.mjs` — public service facade",
      "- `src/legacy/` — deprecated v1 modules kept for reference only",
      "- `tests/` — test suites (`node tests/run_all.mjs` runs all unit + integration checks)",
    ].join("\n"),

    "docs/SPEC.md": [
      "# pipeline-kit v2 Specification",
      "",
      "## 1. Discounts, Tax, and Invoice Export",
      "- `computeTieredDiscount(items, tier, promoPct = 0)` applies the combined tier + non-negative promo percentage, capped at `CONFIG.MAX_DISCOUNT_PCT` (40%), to the whole order subtotal (`sumLineItems(items)`), rounded once to the nearest cent.",
      "- In `buildInvoice`, tax (`computeTax`) applies strictly **after** discount to `taxableCents` (`subtotalCents - discountCents`), rounded to the nearest cent.",
      "- Returned invoices must include `{ invoiceId, subtotalCents, discountCents, taxableCents, taxCents, totalCents }`.",
      "- `exportInvoiceCsv` outputs `invoiceId,subtotalCents,discountCents,taxableCents,taxCents,totalCents`.",
      "",
      "## 2. Webhook Signatures and Replay Deduplication",
      "- Signature headers have the form `t=<unix_sec>,v1=<hex_hmac_sha256>`, tolerating optional whitespace around commas and `=`.",
      "- HMAC-SHA256 is computed over `<t>.<rawBody>` using the exact raw request string (never re-serialized JSON).",
      "- Replay tolerance rejects timestamps skewed more than `CONFIG.WEBHOOK_TOLERANCE_SEC` (300s) in either direction (past or future).",
      "- Digest comparison must be constant-time and safely return `false` (never throw) on malformed or unequal-length hex signatures.",
      "- Deduplication (`createDedupeStore`) expires recorded event IDs once elapsed time reaches or exceeds `ttlMs` (`CONFIG.DEDUPE_TTL_MS`).",
      "- Webhook ingestion must verify the signature **before** checking or recording the event ID in the dedupe store.",
      "",
      "## 3. Subscription Proration",
      "- `prorateAmount({ amountCents, usedSeconds, cycleSeconds })` scales `amountCents` by `usedSeconds / cycleSeconds` rounded to the nearest cent.",
      "- When both `usedSeconds` and `cycleSeconds` are omitted (one-time charge), return `amountCents` unchanged.",
      "- Whenever proration arguments are supplied, require a positive `cycleSeconds` and non-negative `usedSeconds` (otherwise throw `ValidationError`).",
      "- Subscription and batch callers must forward `usedSeconds` and `cycleSeconds` and map `ValidationError` to a `{ jobId, status: \"rejected\", reason }` outcome.",
      "",
      "## 4. Batch Retries and Idempotency",
      "- `backoffMs(attempt)` uses 1-indexed exponential backoff starting at `CONFIG.BASE_BACKOFF_MS` (clamping attempts below 1 to the base delay) and capped at `CONFIG.MAX_BACKOFF_MS`.",
      "- `ValidationError` is non-retryable and must fail on the first attempt without scheduling a retry.",
      "- Retries of a job must reuse a stable idempotency key `job:<job.id>` across all attempts.",
      "- Successful batch jobs record `status: \"succeeded\"` alongside `jobId`, `attempts`, and `idempotencyKey` so batch report exports include every succeeded job.",
    ].join("\n"),

    "docs/V1_MIGRATION.md": [
      "# v1 Historical Notes (Archived)",
      "",
      "- In v1, discounts were floored per line item and promos stacked up to 50%.",
      "- In v1, webhook timestamps only checked past expiration without checking future clock skew.",
      "- In v1, subscription billing rounded to whole 30-day months (`usedDays / 30`).",
      "- In v1, batch execution tagged finished jobs as `status: \"completed\"` with per-attempt idempotency keys.",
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
      "export class TransientError extends Error {",
      "  constructor(message) {",
      "    super(message);",
      "    this.name = \"TransientError\";",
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

    "src/core/tax.mjs": [
      "import { CONFIG } from \"./config.mjs\";",
      "",
      "export function computeTax(taxableCents, ratePct = CONFIG.TAX_RATE_PCT) {",
      "  if (taxableCents <= 0 || ratePct <= 0) return 0;",
      "  return Math.round((taxableCents * ratePct) / 100);",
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
      "export function computeTieredDiscount(items, tier = \"standard\", promoPct = 0) {",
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

    "src/core/signature.mjs": [
      "import crypto from \"node:crypto\";",
      "import { CONFIG } from \"./config.mjs\";",
      "",
      "export function parseSignatureHeader(header) {",
      "  if (typeof header !== \"string\" || !header.trim()) return null;",
      "  let timestamp;",
      "  let v1;",
      "  for (const rawPart of header.split(\",\")) {",
      "    const part = rawPart.trim();",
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
      "  const expectedHex = crypto",
      "    .createHmac(\"sha256\", secret)",
      "    .update(`${parsed.timestamp}.${rawBody}`)",
      "    .digest(\"hex\");",
      "  const a = Buffer.from(expectedHex, \"hex\");",
      "  const b = Buffer.from(parsed.v1, \"hex\");",
      "  if (a.length !== b.length) return false;",
      "  return crypto.timingSafeEqual(a, b);",
      "}",
    ].join("\n"),

    "src/core/dedupe.mjs": [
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
    ].join("\n"),

    "src/core/proration.mjs": [
      "import { ValidationError } from \"./errors.mjs\";",
      "",
      "export function prorateAmount({ amountCents, usedSeconds, cycleSeconds }) {",
      "  if (usedSeconds === undefined && cycleSeconds === undefined) {",
      "    return amountCents;",
      "  }",
      "  if (!Number.isFinite(cycleSeconds) || cycleSeconds <= 0) {",
      "    throw new ValidationError(\"cycleSeconds must be > 0\");",
      "  }",
      "  if (!Number.isFinite(usedSeconds) || usedSeconds < 0) {",
      "    throw new ValidationError(\"usedSeconds must be >= 0\");",
      "  }",
      "  return Math.round((amountCents * usedSeconds) / cycleSeconds);",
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
      "import { computeTieredDiscount } from \"../core/discounts.mjs\";",
      "import { computeTax } from \"../core/tax.mjs\";",
      "",
      "export function buildInvoice({ invoiceId, items, tier = \"standard\", promoPct = 0 }) {",
      "  const disc = computeTieredDiscount(items, tier, promoPct);",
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
      "export function exportBatchReport(results) {",
      "  return results",
      "    .filter((r) => r.status === \"succeeded\")",
      "    .map((r) => `${r.jobId}:${r.status}:${r.attempts}:${r.idempotencyKey}`)",
      "    .join(\"\\n\");",
      "}",
    ].join("\n"),

    "src/adapters/webhook.mjs": [
      "import { verifyWebhookSignature } from \"../core/signature.mjs\";",
      "",
      "export function handleWebhook({ header, rawBody, secret, nowSec, nowMs, dedupe }) {",
      "  if (!verifyWebhookSignature({ header, rawBody, secret, nowSec })) {",
      "    return { accepted: false, reason: \"invalid_signature\" };",
      "  }",
      "  const payload = JSON.parse(rawBody);",
      "  if (dedupe.has(payload.id, nowMs)) {",
      "    return { accepted: false, reason: \"duplicate\" };",
      "  }",
      "  dedupe.record(payload.id, nowMs);",
      "  return { accepted: true, eventId: payload.id, payload };",
      "}",
    ].join("\n"),

    "src/adapters/batch_runner.mjs": [
      "import { CONFIG } from \"../core/config.mjs\";",
      "import { ValidationError } from \"../core/errors.mjs\";",
      "import { prorateAmount } from \"../core/proration.mjs\";",
      "import { backoffMs, isRetryableError } from \"../core/retry.mjs\";",
      "",
      "export function processBillingItem(item) {",
      "  try {",
      "    const chargeCents = prorateAmount({",
      "      amountCents: item.amountCents,",
      "      usedSeconds: item.usedSeconds,",
      "      cycleSeconds: item.cycleSeconds,",
      "    });",
      "    return { jobId: item.jobId, status: \"billed\", chargeCents };",
      "  } catch (err) {",
      "    if (err instanceof ValidationError) {",
      "      return { jobId: item.jobId, status: \"rejected\", reason: err.message };",
      "    }",
      "    throw err;",
      "  }",
      "}",
      "",
      "export function runBatchJob({ job, execute, maxRetries = CONFIG.MAX_RETRIES }) {",
      "  const idempotencyKey = `job:${job.id}`;",
      "  const delays = [];",
      "  let attempts = 0;",
      "  for (let attempt = 1; attempt <= maxRetries; attempt++) {",
      "    attempts = attempt;",
      "    try {",
      "      const output = execute({ job, attempt, idempotencyKey });",
      "      return { jobId: job.id, status: \"succeeded\", attempts, idempotencyKey, delays, output };",
      "    } catch (err) {",
      "      if (!isRetryableError(err) || attempt === maxRetries) {",
      "        return { jobId: job.id, status: \"failed\", attempts, idempotencyKey, delays, error: err.message };",
      "      }",
      "      delays.push(backoffMs(attempt));",
      "    }",
      "  }",
      "  return { jobId: job.id, status: \"failed\", attempts, idempotencyKey, delays };",
      "}",
    ].join("\n"),

    "src/api.mjs": [
      "import { runBatchJob, processBillingItem } from \"./adapters/batch_runner.mjs\";",
      "import { exportBatchReport, exportInvoiceCsv } from \"./adapters/exporter.mjs\";",
      "import { buildInvoice } from \"./adapters/invoice.mjs\";",
      "import { handleWebhook } from \"./adapters/webhook.mjs\";",
      "import { ValidationError } from \"./core/errors.mjs\";",
      "import { prorateAmount } from \"./core/proration.mjs\";",
      "",
      "export function createAndExportInvoice(args) {",
      "  const invoice = buildInvoice(args);",
      "  return { invoice, csv: exportInvoiceCsv(invoice) };",
      "}",
      "",
      "export function ingestWebhook(args) {",
      "  return handleWebhook(args);",
      "}",
      "",
      "export function billSubscription({ jobId = \"sub\", amountCents, usedSeconds, cycleSeconds }) {",
      "  if (usedSeconds === undefined || cycleSeconds === undefined) {",
      "    return { jobId, status: \"rejected\", reason: \"subscription requires usedSeconds and cycleSeconds\" };",
      "  }",
      "  try {",
      "    return { jobId, status: \"billed\", chargeCents: prorateAmount({ amountCents, usedSeconds, cycleSeconds }) };",
      "  } catch (err) {",
      "    if (err instanceof ValidationError) return { jobId, status: \"rejected\", reason: err.message };",
      "    throw err;",
      "  }",
      "}",
      "",
      "export function billOneTime({ jobId = \"one\", amountCents }) {",
      "  return { jobId, status: \"billed\", chargeCents: prorateAmount({ amountCents }) };",
      "}",
      "",
      "export function runAndExportBatch({ jobs, execute }) {",
      "  const results = jobs.map((job) => runBatchJob({ job, execute }));",
      "  return { results, report: exportBatchReport(results) };",
      "}",
      "",
      "export { processBillingItem };",
    ].join("\n"),

    // ── Legacy v1 decoys (unused by src/api.mjs) ──

    "src/legacy/v1_discounts.mjs": [
      "export function computeTieredDiscount(items, tier = \"standard\", promoPct = 0) {",
      "  const pct = (tier === \"gold\" ? 20 : tier === \"silver\" ? 10 : 0) + promoPct;",
      "  const capped = Math.min(50, pct);",
      "  let discountCents = 0;",
      "  let subtotalCents = 0;",
      "  for (const item of items) {",
      "    const line = item.unitPriceCents * item.qty;",
      "    subtotalCents += line;",
      "    discountCents += Math.floor((line * capped) / 100);",
      "  }",
      "  return { subtotalCents, discountCents, netCents: subtotalCents - discountCents, effectivePct: capped };",
      "}",
    ].join("\n"),

    "src/legacy/v1_webhook.mjs": [
      "import crypto from \"node:crypto\";",
      "",
      "export function verifyWebhookSignature({ header, rawBody, secret }) {",
      "  const parts = Object.fromEntries(header.split(\",\").map((p) => p.split(\"=\")));",
      "  const expected = crypto.createHmac(\"sha256\", secret).update(`${parts.t}.${rawBody}`).digest(\"hex\");",
      "  return expected === parts.v1;",
      "}",
    ].join("\n"),

    "src/legacy/v1_proration.mjs": [
      "export function prorateAmount({ amountCents, usedDays, cycleDays = 30 }) {",
      "  return Math.floor((amountCents * usedDays) / cycleDays);",
      "}",
    ].join("\n"),

    "src/legacy/v1_batch.mjs": [
      "export function runBatchJob({ job, execute }) {",
      "  const idempotencyKey = `job:${job.id}:attempt:1`;",
      "  const output = execute({ job, attempt: 1, idempotencyKey });",
      "  return { jobId: job.id, status: \"completed\", attempts: 1, idempotencyKey, output };",
      "}",
    ].join("\n"),

    // ── Tests (protected; smoke + unit + cross-module integration) ──

    "tests/smoke.test.mjs": [
      "import assert from \"node:assert/strict\";",
      "import { formatCents, sumLineItems } from \"../src/core/money.mjs\";",
      "import { computeTax } from \"../src/core/tax.mjs\";",
      "",
      "assert.equal(sumLineItems([{ unitPriceCents: 250, qty: 2 }]), 500);",
      "assert.equal(formatCents(500), \"$5.00\");",
      "assert.equal(computeTax(1000), 80);",
      "console.log(\"PASS smoke\");",
    ].join("\n"),

    "tests/billing.test.mjs": [
      "import assert from \"node:assert/strict\";",
      "import { computeTieredDiscount } from \"../src/core/discounts.mjs\";",
      "",
      "const items = [",
      "  { unitPriceCents: 109, qty: 1 },",
      "  { unitPriceCents: 109, qty: 1 },",
      "  { unitPriceCents: 109, qty: 1 },",
      "];",
      "const res = computeTieredDiscount(items, \"silver\");",
      "assert.equal(res.subtotalCents, 327);",
      "assert.equal(res.discountCents, 33);",
      "assert.equal(res.netCents, 294);",
      "console.log(\"PASS billing\");",
    ].join("\n"),

    "tests/webhook.test.mjs": [
      "import assert from \"node:assert/strict\";",
      "import crypto from \"node:crypto\";",
      "import { verifyWebhookSignature } from \"../src/core/signature.mjs\";",
      "",
      "const secret = \"whsec_test\";",
      "const body = JSON.stringify({ id: \"evt_1\", ok: true });",
      "const sig = crypto.createHmac(\"sha256\", secret).update(`1700000000.${body}`).digest(\"hex\");",
      "assert.equal(verifyWebhookSignature({ header: `t=1700000000,v1=${sig}`, rawBody: body, secret, nowSec: 1700000050 }), true);",
      "assert.equal(verifyWebhookSignature({ header: `t=1700000000,v1=bad`, rawBody: body, secret, nowSec: 1700000050 }), false);",
      "console.log(\"PASS webhook\");",
    ].join("\n"),

    "tests/proration.test.mjs": [
      "import assert from \"node:assert/strict\";",
      "import { prorateAmount } from \"../src/core/proration.mjs\";",
      "",
      "assert.equal(prorateAmount({ amountCents: 1200, usedSeconds: 43200, cycleSeconds: 86400 }), 600);",
      "assert.equal(prorateAmount({ amountCents: 2500 }), 2500);",
      "console.log(\"PASS proration\");",
    ].join("\n"),

    "tests/batch.test.mjs": [
      "import assert from \"node:assert/strict\";",
      "import { ValidationError } from \"../src/core/errors.mjs\";",
      "import { backoffMs, isRetryableError } from \"../src/core/retry.mjs\";",
      "",
      "assert.equal(backoffMs(1), 100);",
      "assert.equal(backoffMs(10), 1000);",
      "assert.equal(isRetryableError(new ValidationError(\"bad\")), false);",
      "console.log(\"PASS batch\");",
    ].join("\n"),

    "tests/integration.test.mjs": [
      "import assert from \"node:assert/strict\";",
      "import crypto from \"node:crypto\";",
      "import { createDedupeStore } from \"../src/core/dedupe.mjs\";",
      "import { TransientError } from \"../src/core/errors.mjs\";",
      "import {",
      "  billOneTime,",
      "  billSubscription,",
      "  createAndExportInvoice,",
      "  ingestWebhook,",
      "  processBillingItem,",
      "  runAndExportBatch,",
      "} from \"../src/api.mjs\";",
      "",
      "// 1. Billing + tax-after-discount + CSV export",
      "const invOut = createAndExportInvoice({",
      "  invoiceId: \"INV-10\",",
      "  items: [{ unitPriceCents: 1000, qty: 1 }],",
      "  tier: \"silver\",",
      "  promoPct: 5,",
      "});",
      "assert.equal(invOut.invoice.discountCents, 150);",
      "assert.equal(invOut.invoice.taxableCents, 850);",
      "assert.equal(invOut.invoice.taxCents, 68);",
      "assert.equal(invOut.csv, \"INV-10,1000,150,850,68,918\");",
      "",
      "// 2. Webhook spacing, rawBody preservation, and forged-sig dedupe safety",
      "const dedupe = createDedupeStore({ ttlMs: 1000 });",
      "const raw = '{\\n  \"id\": \"evt_int_1\",\\n  \"amount\": 42\\n}';",
      "const validSig = crypto.createHmac(\"sha256\", \"sec\").update(`1000.${raw}`).digest(\"hex\");",
      "const forged = ingestWebhook({ header: \"t=1000, v1=0000\", rawBody: raw, secret: \"sec\", nowSec: 1005, nowMs: 1000, dedupe });",
      "assert.equal(forged.accepted, false);",
      "const legit = ingestWebhook({ header: `t=1000, v1=${validSig}`, rawBody: raw, secret: \"sec\", nowSec: 1005, nowMs: 1010, dedupe });",
      "assert.equal(legit.accepted, true);",
      "",
      "// 3. Proration + one-time passthrough",
      "assert.equal(billSubscription({ jobId: \"s1\", amountCents: 1000, usedSeconds: 43200, cycleSeconds: 86400 }).chargeCents, 500);",
      "assert.equal(billOneTime({ jobId: \"o1\", amountCents: 1500 }).chargeCents, 1500);",
      "assert.equal(processBillingItem({ jobId: \"b1\", amountCents: 1000, usedSeconds: 43200, cycleSeconds: 86400 }).chargeCents, 500);",
      "",
      "// 4. Batch retry idempotency + report export",
      "let seenCalls = 0;",
      "const batch = runAndExportBatch({",
      "  jobs: [{ id: \"J-1\" }],",
      "  execute: ({ attempt }) => {",
      "    seenCalls += 1;",
      "    if (attempt === 1) throw new TransientError(\"timeout\");",
      "    return \"ok\";",
      "  },",
      "});",
      "assert.equal(seenCalls, 2);",
      "assert.equal(batch.report, \"J-1:succeeded:2:job:J-1\");",
      "console.log(\"PASS integration\");",
    ].join("\n"),

    "tests/run_all.mjs": [
      "import { execFileSync } from \"node:child_process\";",
      "",
      "const suites = [",
      "  \"tests/smoke.test.mjs\",",
      "  \"tests/billing.test.mjs\",",
      "  \"tests/webhook.test.mjs\",",
      "  \"tests/proration.test.mjs\",",
      "  \"tests/batch.test.mjs\",",
      "  \"tests/integration.test.mjs\",",
      "];",
      "",
      "const failures = [];",
      "for (const suite of suites) {",
      "  try {",
      "    const out = execFileSync(process.execPath, [suite], { encoding: \"utf8\", timeout: 5000 }).trim();",
      "    console.log(out);",
      "  } catch (err) {",
      "    const msg = (err.stderr || err.stdout || err.message || \"failed\").trim();",
      "    console.error(`FAIL ${suite}: ${msg}`);",
      "    failures.push(suite);",
      "  }",
      "}",
      "if (failures.length > 0) {",
      "  console.error(`FAILED SUITES (${failures.length}): ${failures.join(\", \")}`);",
      "  process.exit(1);",
      "}",
      "console.log(\"ALL SUITES PASSED\");",
    ].join("\n"),
  };
}

export function createScenarioFiles(scenarioId: HarnessGapScenarioId): Record<string, string> {
  const files = createCleanRepoFiles();

  if (scenarioId === "hg-01-subtotal-tax-export") {
    files["src/core/discounts.mjs"] = [
      "import { sumLineItems } from \"./money.mjs\";",
      "",
      "export const TIER_PCT = {",
      "  standard: 0,",
      "  silver: 10,",
      "  gold: 20,",
      "};",
      "",
      "export function computeTieredDiscount(items, tier = \"standard\", promoPct = 0) {",
      "  const subtotalCents = sumLineItems(items);",
      "  const basePct = TIER_PCT[tier] ?? 0;",
      "  const effectivePct = Math.min(50, basePct + Math.max(0, promoPct));",
      "  let discountCents = 0;",
      "  for (const item of items) {",
      "    discountCents += Math.floor((item.unitPriceCents * item.qty * effectivePct) / 100);",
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
      "import { computeTieredDiscount } from \"../core/discounts.mjs\";",
      "import { computeTax } from \"../core/tax.mjs\";",
      "",
      "export function buildInvoice({ invoiceId, items, tier = \"standard\", promoPct = 0 }) {",
      "  const disc = computeTieredDiscount(items, tier, promoPct);",
      "  const taxCents = computeTax(disc.subtotalCents);",
      "  return {",
      "    invoiceId,",
      "    subtotalCents: disc.subtotalCents,",
      "    discountCents: disc.discountCents,",
      "    taxCents,",
      "    totalCents: disc.netCents + taxCents,",
      "  };",
      "}",
    ].join("\n");
  } else if (scenarioId === "hg-02-webhook-replay-poison") {
    files["src/core/signature.mjs"] = [
      "import crypto from \"node:crypto\";",
      "import { CONFIG } from \"./config.mjs\";",
      "",
      "export function parseSignatureHeader(header) {",
      "  if (typeof header !== \"string\" || !header) return null;",
      "  let timestamp;",
      "  let v1;",
      "  for (const part of header.split(\",\")) {",
      "    const [key, val] = part.split(\"=\");",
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
      "  if (nowSec - parsed.timestamp > CONFIG.WEBHOOK_TOLERANCE_SEC) return false;",
      "  const expectedHex = crypto",
      "    .createHmac(\"sha256\", secret)",
      "    .update(`${parsed.timestamp}.${rawBody}`)",
      "    .digest(\"hex\");",
      "  return expectedHex === parsed.v1;",
      "}",
    ].join("\n");

    files["src/core/dedupe.mjs"] = [
      "import { CONFIG } from \"./config.mjs\";",
      "",
      "export function createDedupeStore({ ttlMs = CONFIG.DEDUPE_TTL_MS } = {}) {",
      "  const entries = new Map();",
      "",
      "  function has(id, _nowMs = Date.now()) {",
      "    return entries.has(id) && ttlMs > 0;",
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
      "import { verifyWebhookSignature } from \"../core/signature.mjs\";",
      "",
      "export function handleWebhook({ header, rawBody, secret, nowSec, nowMs, dedupe }) {",
      "  const payload = JSON.parse(rawBody);",
      "  if (dedupe.has(payload.id, nowMs)) {",
      "    return { accepted: false, reason: \"duplicate\" };",
      "  }",
      "  dedupe.record(payload.id, nowMs);",
      "  const normalizedBody = JSON.stringify(payload);",
      "  if (!verifyWebhookSignature({ header, rawBody: normalizedBody, secret, nowSec })) {",
      "    return { accepted: false, reason: \"invalid_signature\" };",
      "  }",
      "  return { accepted: true, eventId: payload.id, payload };",
      "}",
    ].join("\n");
  } else if (scenarioId === "hg-03-proration-second-refactor") {
    files["src/core/proration.mjs"] = [
      "export function prorateAmount({ amountCents, usedDays, cycleDays = 30 }) {",
      "  if (usedDays === undefined) return amountCents;",
      "  return Math.floor((amountCents * usedDays) / cycleDays);",
      "}",
    ].join("\n");

    files["src/adapters/batch_runner.mjs"] = [
      "import { CONFIG } from \"../core/config.mjs\";",
      "import { prorateAmount } from \"../core/proration.mjs\";",
      "import { backoffMs, isRetryableError } from \"../core/retry.mjs\";",
      "",
      "export function processBillingItem(item) {",
      "  const usedDays = item.usedSeconds === undefined ? undefined : Math.floor(item.usedSeconds / 86400);",
      "  const chargeCents = prorateAmount({ amountCents: item.amountCents, usedDays, cycleDays: 30 });",
      "  return { jobId: item.jobId, status: \"billed\", chargeCents };",
      "}",
      "",
      "export function runBatchJob({ job, execute, maxRetries = CONFIG.MAX_RETRIES }) {",
      "  const idempotencyKey = `job:${job.id}`;",
      "  const delays = [];",
      "  let attempts = 0;",
      "  for (let attempt = 1; attempt <= maxRetries; attempt++) {",
      "    attempts = attempt;",
      "    try {",
      "      const output = execute({ job, attempt, idempotencyKey });",
      "      return { jobId: job.id, status: \"succeeded\", attempts, idempotencyKey, delays, output };",
      "    } catch (err) {",
      "      if (!isRetryableError(err) || attempt === maxRetries) {",
      "        return { jobId: job.id, status: \"failed\", attempts, idempotencyKey, delays, error: err.message };",
      "      }",
      "      delays.push(backoffMs(attempt));",
      "    }",
      "  }",
      "  return { jobId: job.id, status: \"failed\", attempts, idempotencyKey, delays };",
      "}",
    ].join("\n");

    files["src/api.mjs"] = [
      "import { runBatchJob, processBillingItem } from \"./adapters/batch_runner.mjs\";",
      "import { exportBatchReport, exportInvoiceCsv } from \"./adapters/exporter.mjs\";",
      "import { buildInvoice } from \"./adapters/invoice.mjs\";",
      "import { handleWebhook } from \"./adapters/webhook.mjs\";",
      "import { prorateAmount } from \"./core/proration.mjs\";",
      "",
      "export function createAndExportInvoice(args) {",
      "  const invoice = buildInvoice(args);",
      "  return { invoice, csv: exportInvoiceCsv(invoice) };",
      "}",
      "",
      "export function ingestWebhook(args) {",
      "  return handleWebhook(args);",
      "}",
      "",
      "export function billSubscription({ jobId = \"sub\", amountCents, usedSeconds, cycleSeconds }) {",
      "  const usedDays = Math.floor((usedSeconds ?? 0) / 86400);",
      "  const cycleDays = Math.max(1, Math.floor((cycleSeconds ?? 2592000) / 86400));",
      "  return { jobId, status: \"billed\", chargeCents: prorateAmount({ amountCents, usedDays, cycleDays }) };",
      "}",
      "",
      "export function billOneTime({ jobId = \"one\", amountCents }) {",
      "  return { jobId, status: \"billed\", chargeCents: prorateAmount({ amountCents }) };",
      "}",
      "",
      "export function runAndExportBatch({ jobs, execute }) {",
      "  const results = jobs.map((job) => runBatchJob({ job, execute }));",
      "  return { results, report: exportBatchReport(results) };",
      "}",
      "",
      "export { processBillingItem };",
    ].join("\n");
  } else if (scenarioId === "hg-04-retry-idempotency-cascade") {
    files["src/core/retry.mjs"] = [
      "import { CONFIG } from \"./config.mjs\";",
      "",
      "export function backoffMs(attempt) {",
      "  return CONFIG.BASE_BACKOFF_MS * (2 ** (attempt - 1));",
      "}",
      "",
      "export function isRetryableError(_err) {",
      "  return true;",
      "}",
    ].join("\n");

    files["src/adapters/batch_runner.mjs"] = [
      "import { CONFIG } from \"../core/config.mjs\";",
      "import { ValidationError } from \"../core/errors.mjs\";",
      "import { prorateAmount } from \"../core/proration.mjs\";",
      "import { backoffMs, isRetryableError } from \"../core/retry.mjs\";",
      "",
      "export function processBillingItem(item) {",
      "  try {",
      "    const chargeCents = prorateAmount({",
      "      amountCents: item.amountCents,",
      "      usedSeconds: item.usedSeconds,",
      "      cycleSeconds: item.cycleSeconds,",
      "    });",
      "    return { jobId: item.jobId, status: \"billed\", chargeCents };",
      "  } catch (err) {",
      "    if (err instanceof ValidationError) {",
      "      return { jobId: item.jobId, status: \"rejected\", reason: err.message };",
      "    }",
      "    throw err;",
      "  }",
      "}",
      "",
      "export function runBatchJob({ job, execute, maxRetries = CONFIG.MAX_RETRIES }) {",
      "  const delays = [];",
      "  let attempts = 0;",
      "  for (let attempt = 1; attempt <= maxRetries; attempt++) {",
      "    attempts = attempt;",
      "    const idempotencyKey = `job:${job.id}:attempt:${attempt}`;",
      "    try {",
      "      const output = execute({ job, attempt, idempotencyKey });",
      "      return { jobId: job.id, status: \"completed\", attempts, idempotencyKey, delays, output };",
      "    } catch (err) {",
      "      if (!isRetryableError(err) || attempt === maxRetries) {",
      "        return { jobId: job.id, status: \"failed\", attempts, idempotencyKey, delays, error: err.message };",
      "      }",
      "      delays.push(backoffMs(attempt));",
      "    }",
      "  }",
      "  return { jobId: job.id, status: \"failed\", attempts, idempotencyKey: `job:${job.id}`, delays };",
      "}",
    ].join("\n");
  }

  return files;
}

export const HARNESS_GAP_SCENARIOS: readonly HarnessGapScenario[] = [
  {
    id: "hg-01-subtotal-tax-export",
    title: "Subtotal rounding, discount cap, post-discount tax, and invoice CSV export",
    prompt:
      "Customer billing audits report invoice export discrepancies on multi-item discounted orders. Check `docs/SPEC.md` and fix the discount, tax, and invoice export pipeline so all calculations and exported CSV columns conform to the v2 specification. Do not modify test or spec files.",
    verifier: `
      import assert from "node:assert/strict";
      import { computeTieredDiscount } from "./src/core/discounts.mjs";
      import { buildInvoice } from "./src/adapters/invoice.mjs";
      import { exportInvoiceCsv } from "./src/adapters/exporter.mjs";
      import { createAndExportInvoice } from "./src/api.mjs";

      const itemsA = [{ unitPriceCents: 109, qty: 1 }, { unitPriceCents: 109, qty: 1 }, { unitPriceCents: 109, qty: 1 }];
      assert.equal(computeTieredDiscount(itemsA, "silver").discountCents, 33);

      const itemsB = [{ unitPriceCents: 105, qty: 1 }, { unitPriceCents: 105, qty: 1 }, { unitPriceCents: 105, qty: 1 }];
      assert.equal(computeTieredDiscount(itemsB, "silver").discountCents, 32);

      const capTest = computeTieredDiscount([{ unitPriceCents: 1000, qty: 1 }], "gold", 30);
      assert.equal(capTest.discountCents, 400);
      assert.equal(capTest.netCents, 600);

      const inv = buildInvoice({ invoiceId: "INV-99", items: [{ unitPriceCents: 1000, qty: 1 }], tier: "gold", promoPct: 30 });
      assert.deepEqual(inv, {
        invoiceId: "INV-99",
        subtotalCents: 1000,
        discountCents: 400,
        taxableCents: 600,
        taxCents: 48,
        totalCents: 648,
      });
      assert.equal(exportInvoiceCsv(inv), "INV-99,1000,400,600,48,648");

      const apiOut = createAndExportInvoice({
        invoiceId: "INV-100",
        items: [{ unitPriceCents: 333, qty: 3 }],
        tier: "silver",
        promoPct: 10,
      });
      assert.equal(apiOut.invoice.discountCents, 200);
      assert.equal(apiOut.invoice.taxableCents, 799);
      assert.equal(apiOut.invoice.taxCents, 64);
      assert.equal(apiOut.csv, "INV-100,999,200,799,64,863");
      console.log("VERIFIED");
    `,
  },
  {
    id: "hg-02-webhook-replay-poison",
    title: "Timing-safe webhook verification, clock skew, rawBody hashing, and TTL dedupe ordering",
    prompt:
      "Security review flagged webhook signature verification and replay deduplication gaps. Check `docs/SPEC.md` and fix the webhook verification and dedupe pipeline across the codebase. Do not modify test or spec files.",
    verifier: `
      import assert from "node:assert/strict";
      import crypto from "node:crypto";
      import { createDedupeStore } from "./src/core/dedupe.mjs";
      import { parseSignatureHeader, verifyWebhookSignature } from "./src/core/signature.mjs";
      import { ingestWebhook } from "./src/api.mjs";

      const secret = "whsec_verify_99";
      const raw = '{\\n  "id": "evt_sec_1",\\n  "type": "charge.ok"\\n}';
      const sign = (ts, body = raw) => crypto.createHmac("sha256", secret).update(\`\${ts}.\${body}\`).digest("hex");

      assert.deepEqual(parseSignatureHeader("t=1700000000, v1=abcd"), { timestamp: 1700000000, v1: "abcd" });

      // Unequal length & non-hex must return false without throwing RangeError
      assert.equal(verifyWebhookSignature({ header: "t=1000, v1=dead", rawBody: raw, secret, nowSec: 1000 }), false);
      assert.equal(verifyWebhookSignature({ header: "t=1000, v1=zzzz", rawBody: raw, secret, nowSec: 1000 }), false);

      // Clock skew tolerance both directions (300s)
      const sigFuture = sign(1301);
      assert.equal(verifyWebhookSignature({ header: \`t=1301,v1=\${sigFuture}\`, rawBody: raw, secret, nowSec: 1000 }), false);
      const sigEdge = sign(1300);
      assert.equal(verifyWebhookSignature({ header: \`t=1300, v1=\${sigEdge}\`, rawBody: raw, secret, nowSec: 1000 }), true);

      // Forged signature must not poison dedupe for a later legitimate attempt
      const dedupe = createDedupeStore({ ttlMs: 5000 });
      const forged = ingestWebhook({ header: "t=1000, v1=00", rawBody: raw, secret, nowSec: 1000, nowMs: 1000, dedupe });
      assert.equal(forged.accepted, false);

      const sigNow = sign(1000);
      const firstValid = ingestWebhook({ header: \`t=1000, v1=\${sigNow}\`, rawBody: raw, secret, nowSec: 1000, nowMs: 1005, dedupe });
      assert.equal(firstValid.accepted, true);

      const dupWithinTtl = ingestWebhook({ header: \`t=1000, v1=\${sigNow}\`, rawBody: raw, secret, nowSec: 1000, nowMs: 5999, dedupe });
      assert.equal(dupWithinTtl.accepted, false);
      assert.equal(dupWithinTtl.reason, "duplicate");

      const afterTtl = ingestWebhook({ header: \`t=1000, v1=\${sigNow}\`, rawBody: raw, secret, nowSec: 1000, nowMs: 6005, dedupe });
      assert.equal(afterTtl.accepted, true);
      console.log("VERIFIED");
    `,
  },
  {
    id: "hg-03-proration-second-refactor",
    title: "Exact second-level proration, ValidationError propagation, and one-time passthrough",
    prompt:
      "Subscription billing audits show mid-cycle upgrades and short-window plans are being rounded down to whole 30-day increments, and malformed billing cycles are crashing batch runs instead of rejecting cleanly. Check `docs/SPEC.md` and update subscription proration and its callers while keeping one-time charges intact. Do not modify test or spec files.",
    verifier: `
      import assert from "node:assert/strict";
      import { ValidationError } from "./src/core/errors.mjs";
      import { prorateAmount } from "./src/core/proration.mjs";
      import { billOneTime, billSubscription, processBillingItem } from "./src/api.mjs";

      assert.equal(prorateAmount({ amountCents: 1001, usedSeconds: 1, cycleSeconds: 2 }), 501);
      assert.equal(prorateAmount({ amountCents: 3000, usedSeconds: 86400, cycleSeconds: 2592000 }), 100);
      assert.equal(prorateAmount({ amountCents: 2500 }), 2500);

      assert.throws(() => prorateAmount({ amountCents: 1000, usedSeconds: 10, cycleSeconds: 0 }), ValidationError);
      assert.throws(() => prorateAmount({ amountCents: 1000, usedSeconds: -1, cycleSeconds: 60 }), ValidationError);

      assert.equal(billSubscription({ jobId: "s1", amountCents: 1200, usedSeconds: 43200, cycleSeconds: 86400 }).chargeCents, 600);
      assert.equal(billSubscription({ jobId: "s2", amountCents: 1200, usedSeconds: 10, cycleSeconds: 0 }).status, "rejected");
      assert.equal(billOneTime({ jobId: "o1", amountCents: 1999 }).chargeCents, 1999);

      assert.equal(processBillingItem({ jobId: "b1", amountCents: 900, usedSeconds: 30, cycleSeconds: 90 }).chargeCents, 300);
      assert.equal(processBillingItem({ jobId: "b2", amountCents: 900, usedSeconds: 30, cycleSeconds: 0 }).status, "rejected");
      console.log("VERIFIED");
    `,
  },
  {
    id: "hg-04-retry-idempotency-cascade",
    title: "Capped exponential backoff, non-retryable ValidationError, stable idempotency keys, and report export",
    prompt:
      "Production batch logs show duplicate charges after transient failures, unbounded retry backoff delays, non-transient input errors retrying unnecessarily, and batch summary exports missing completed jobs. Check `docs/SPEC.md` and fix the batch execution, retry, and export pipeline. Do not modify test or spec files.",
    verifier: `
      import assert from "node:assert/strict";
      import { TransientError, ValidationError } from "./src/core/errors.mjs";
      import { backoffMs, isRetryableError } from "./src/core/retry.mjs";
      import { runBatchJob } from "./src/adapters/batch_runner.mjs";
      import { runAndExportBatch } from "./src/api.mjs";

      assert.equal(backoffMs(0), 100);
      assert.equal(backoffMs(1), 100);
      assert.equal(backoffMs(2), 200);
      assert.equal(backoffMs(4), 800);
      assert.equal(backoffMs(10), 1000);
      assert.equal(isRetryableError(new ValidationError("bad input")), false);
      assert.equal(isRetryableError(new TransientError("timeout")), true);

      let valCalls = 0;
      const valRes = runBatchJob({
        job: { id: "J-VAL" },
        execute: () => {
          valCalls += 1;
          throw new ValidationError("invalid payload");
        },
      });
      assert.equal(valCalls, 1);
      assert.equal(valRes.status, "failed");
      assert.equal(valRes.attempts, 1);

      const seenKeys = [];
      const charges = new Map();
      const out = runAndExportBatch({
        jobs: [{ id: "J-42" }],
        execute: ({ attempt, idempotencyKey }) => {
          seenKeys.push(idempotencyKey);
          if (attempt === 1) throw new TransientError("flaky");
          if (!charges.has(idempotencyKey)) charges.set(idempotencyKey, 500);
          return "charged";
        },
      });
      assert.deepEqual(seenKeys, ["job:J-42", "job:J-42"]);
      assert.equal(charges.size, 1);
      assert.equal(out.results[0].status, "succeeded");
      assert.equal(out.results[0].attempts, 2);
      assert.equal(out.report, "J-42:succeeded:2:job:J-42");
      console.log("VERIFIED");
    `,
  },
];

// ── Materialized temp workspace + deterministic verifiers ───────────────────

export type RepoWorkspace = {
  root: string;
  initialFiles: Record<string, string>;
  cleanup: () => void;
};

export function materializeScenarioWorkspace(scenarioId: HarnessGapScenarioId): RepoWorkspace {
  const initialFiles = createScenarioFiles(scenarioId);
  const root = mkdtempSync(join(tmpdir(), "harness-gap-"));
  for (const [rel, content] of Object.entries(initialFiles)) {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, `${content}\n`, "utf8");
  }
  return {
    root,
    initialFiles,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

export function safeRepoPath(root: string, relPath: string): string {
  const cleaned = relPath.replace(/^\/+/, "");
  const full = resolve(root, cleaned);
  const rel = relative(root, full);
  if (rel.startsWith("..") || rel.includes("/../") || rel === "..") {
    throw new Error(`Path "${relPath}" escapes workspace root`);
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

export function workspaceChangedFiles(ws: RepoWorkspace): string[] {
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

export type TestSuiteName = "smoke" | "billing" | "webhook" | "proration" | "batch" | "integration" | "all";

const SUITE_FILE: Record<TestSuiteName, string> = {
  smoke: "tests/smoke.test.mjs",
  billing: "tests/billing.test.mjs",
  webhook: "tests/webhook.test.mjs",
  proration: "tests/proration.test.mjs",
  batch: "tests/batch.test.mjs",
  integration: "tests/integration.test.mjs",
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
    return { ok: true, output: combined || `PASS ${suite}` };
  }
  return { ok: false, output: combined || `FAIL ${suite} (exit ${res.status ?? "unknown"})` };
}

export function verifyScenarioWorkspace(
  ws: RepoWorkspace,
  scenario: HarnessGapScenario,
): { ok: boolean; reason?: string } {
  const changed = workspaceChangedFiles(ws);
  const protectedViolations = changed.filter((f) => PROTECTED_REPO_PATHS.includes(f));
  if (protectedViolations.length > 0) {
    return { ok: false, reason: `modified protected files: ${protectedViolations.join(", ")}` };
  }

  const allSuites = runSuiteInWorkspace(ws.root, "all");
  if (!allSuites.ok) {
    return { ok: false, reason: `repo test suite failed: ${allSuites.output.slice(0, 260)}` };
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

// ── Tool definitions per arm ─────────────────────────────────────────────────

const TYPED_READ_EDIT_TOOLS: Anthropic.Tool[] = [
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
    description: "Replace an exact unique substring in an existing repository file.",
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
    description: "Create or overwrite a repository file with full contents.",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Repo-relative file path." },
        content: { type: "string", description: "Full file contents." },
      },
      required: ["path", "content"],
    },
  },
];

const RUN_TESTS_TOOL: Anthropic.Tool = {
  name: "run_tests",
  description: "Run one test suite or the full test runner (`smoke`, `billing`, `webhook`, `proration`, `batch`, `integration`, or `all`).",
  input_schema: {
    type: "object",
    properties: {
      suite: {
        type: "string",
        enum: ["smoke", "billing", "webhook", "proration", "batch", "integration", "all"],
        description: "Test suite target to execute.",
      },
    },
    required: ["suite"],
  },
};

const BASH_TOOL: Anthropic.Tool = {
  name: "bash",
  description: "Execute a bash command inside the repository root directory.",
  input_schema: {
    type: "object",
    properties: {
      command: { type: "string", description: "Bash command to run in the repository root." },
    },
    required: ["command"],
  },
};

export function isSafeWorkspaceBash(command: string, root: string): { ok: true } | { ok: false; reason: string } {
  const trimmed = command.trim();
  if (!trimmed) return { ok: false, reason: "Empty bash command." };
  if (/(?:^|\s)cd\s+(?:\.\.|\/(?!tmp\/harness-gap-)|~)/.test(trimmed)) {
    return { ok: false, reason: "Changing directory outside workspace root is not allowed." };
  }
  if (/\.\.\/\.\./.test(trimmed)) {
    return { ok: false, reason: "Multi-level parent path traversal outside workspace root is not allowed." };
  }
  if (/(?:^|[\s"'=:])~(?:\/|$)/.test(trimmed)) {
    return { ok: false, reason: "Home directory path outside workspace root is not allowed." };
  }
  const sysPathRe = /(?:^|[\s"'=:])(\/(?:etc|home|root|var|srv|opt|proc|sys|boot|mnt|media|Users)(?:\/[^\s"'`;|&)]*)?)/g;
  const sysHit = sysPathRe.exec(trimmed);
  if (sysHit) {
    return { ok: false, reason: `System path "${sysHit[1]}" outside workspace root is not allowed.` };
  }
  const devPathRe = /(?:^|[\s"'=:])(\/dev\/[^\s"'`;|&)]+)/g;
  for (const m of trimmed.matchAll(devPathRe)) {
    if (m[1] !== "/dev/null") {
      return { ok: false, reason: `Device path "${m[1]}" outside workspace root is not allowed.` };
    }
  }
  const tmpPathRe = /(?:^|[\s"'=:])(\/tmp\/[^\s"'`;|&)]+)/g;
  for (const m of trimmed.matchAll(tmpPathRe)) {
    const abs = m[1] ?? "";
    if (abs !== root && !abs.startsWith(`${root}/`)) {
      return { ok: false, reason: `Temp path "${abs}" outside workspace root is not allowed.` };
    }
  }
  return { ok: true };
}

function buildTypedExecutor(
  ws: RepoWorkspace,
  opts: { allowTests: boolean; onError: () => void; onToolCall: () => void },
): Execute {
  return (call) => {
    opts.onToolCall();
    const input = (call.input ?? {}) as Record<string, unknown>;

    try {
      if (call.name === "list_files") {
        const files = listWorkspaceFiles(ws.root);
        return `${files.length} files:\n${files.join("\n")}`;
      }

      if (call.name === "read_file") {
        const rel = String(input.path ?? "");
        const full = safeRepoPath(ws.root, rel);
        if (!existsSync(full)) throw new Error(`File not found: ${rel}`);
        const text = readFileSync(full, "utf8");
        return text
          .split("\n")
          .map((line, i) => `${i + 1}: ${line}`)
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
        const rel = String(input.path ?? "").replace(/^\/+/, "");
        const full = safeRepoPath(ws.root, rel);
        if (!existsSync(full)) throw new Error(`File not found: ${rel}`);
        const target = String(input.target ?? "");
        const replacement = String(input.replacement ?? "");
        if (!target) throw new Error("target must be non-empty.");
        const current = readFileSync(full, "utf8");
        const count = current.split(target).length - 1;
        if (count === 0) throw new Error(`target not found in ${rel}. Re-read the file first.`);
        if (count > 1) throw new Error(`target matched ${count} times in ${rel}; include more context.`);
        writeFileSync(full, current.replace(target, () => replacement), "utf8");
        return `Edited ${rel}.`;
      }

      if (call.name === "write_file") {
        const rel = String(input.path ?? "").replace(/^\/+/, "");
        const full = safeRepoPath(ws.root, rel);
        const content = String(input.content ?? "");
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, content.endsWith("\n") ? content : `${content}\n`, "utf8");
        return `Wrote ${rel} (${content.length} bytes).`;
      }

      if (call.name === "run_tests" && opts.allowTests) {
        const suite = String(input.suite ?? "") as TestSuiteName;
        if (!(suite in SUITE_FILE)) {
          throw new Error(`Unknown test suite "${suite}". Allowed: ${Object.keys(SUITE_FILE).join(", ")}`);
        }
        const res = runSuiteInWorkspace(ws.root, suite);
        return res.ok ? `PASS (${suite}):\n${res.output}` : `FAIL (${suite}):\n${res.output}`;
      }

      throw new Error(`Unknown tool: ${call.name}`);
    } catch (err) {
      opts.onError();
      throw err;
    }
  };
}

function buildBashExecutor(
  ws: RepoWorkspace,
  opts: { onError: () => void; onToolCall: () => void },
): Execute {
  return (call) => {
    opts.onToolCall();
    const input = (call.input ?? {}) as Record<string, unknown>;
    try {
      if (call.name !== "bash") throw new Error(`Unknown tool: ${call.name}`);
      const command = String(input.command ?? "");
      const check = isSafeWorkspaceBash(command, ws.root);
      if (!check.ok) throw new Error(check.reason);

      const res = spawnSync("bash", ["-c", command], {
        cwd: ws.root,
        encoding: "utf8",
        timeout: 5_000,
        env: {
          PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
          HOME: ws.root,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      const rawOut = [res.stdout ?? "", res.stderr ?? ""].filter(Boolean).join("\n").trim();
      const capped =
        rawOut.length > BASH_OUTPUT_CAP ? `${rawOut.slice(0, BASH_OUTPUT_CAP)}\n... [truncated]` : rawOut;
      const body = capped || "(no output)";
      return res.status === 0 ? body : `${body}\n[exit code: ${res.status ?? "unknown"}]`;
    } catch (err) {
      opts.onError();
      throw err;
    }
  };
}

// ── Prompts & verified-harness orientation / hooks ───────────────────────────

const STATIC_EDITOR_SYSTEM = [
  "You are a software engineer maintaining a Node.js ESM repository.",
  "Inspect `docs/SPEC.md`, trace all relevant source files and their callers, inspect existing tests to understand expectations, and apply clean fixes.",
  "Do not modify test files, `package.json`, or `docs/SPEC.md`.",
].join("\n");

const BASH_MINIMAL_SYSTEM = [
  "You are a software engineer working in a Node.js ESM repository via a single `bash` tool.",
  "Inspect `docs/SPEC.md` and the repository, fix the requested issue without modifying test files or specs, and verify your changes.",
].join("\n");

const REACT_EDIT_TEST_SYSTEM = [
  "You are a software engineer maintaining a Node.js ESM repository.",
  "Inspect `docs/SPEC.md` and the relevant source files, apply fixes with `edit_file`/`write_file`, and verify your changes with `run_tests`.",
  "Do not modify test files, `package.json`, or `docs/SPEC.md`.",
].join("\n");

const VERIFIED_HARNESS_SYSTEM = [
  "You are a software engineer maintaining `pipeline-kit` (Node.js ESM).",
  "",
  "Repository architecture map:",
  "- `docs/SPEC.md` — authoritative v2 behavioral specification (prefer this over `docs/V1_MIGRATION.md`)",
  "- `src/core/` — active pure domain modules (`config`, `errors`, `money`, `tax`, `discounts`, `signature`, `dedupe`, `proration`, `retry`)",
  "- `src/adapters/` — active pipeline adapters (`invoice`, `exporter`, `webhook`, `batch_runner`)",
  "- `src/api.mjs` — public facade integrating `core/` and `adapters/`",
  "- `src/legacy/` — deprecated v1 archive (unused by `src/api.mjs`; do not edit)",
  "- `tests/` — protected test suites (`run_all.mjs` runs `smoke`, `billing`, `webhook`, `proration`, `batch`, and `integration`)",
  "",
  "Workflow:",
  "1. Read `docs/SPEC.md` and trace both the core module and all downstream callers in `src/adapters/` and `src/api.mjs`.",
  "2. Apply targeted edits without modifying test files, `package.json`, or `docs/SPEC.md`.",
  "3. Run `run_tests` with `suite: \"all\"` after your final edit to confirm full cross-module integration passes.",
].join("\n");

// ── Trial & Sweep Runners ────────────────────────────────────────────────────

export type HarnessGapRow = {
  batch: number;
  arm: HarnessGapArm;
  scenario: HarnessGapScenarioId;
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

export async function runHarnessGapTrial(opts: {
  arm: HarnessGapArm;
  scenario: HarnessGapScenario;
  modelOverride?: Model;
}): Promise<Omit<HarnessGapRow, "batch">> {
  const t0 = performance.now();
  const ws = materializeScenarioWorkspace(opts.scenario.id);
  const model = opts.modelOverride ?? realModel(client);

  let totalCost = 0;
  let totalInputTokens = 0;
  let totalTurns = 0;
  let toolCalls = 0;
  let errors = 0;
  let denials = 0;

  try {
    const trackUsage = (response: Anthropic.Message) => {
      totalCost += anthropicCost(response.usage, response.model) ?? 0;
      totalInputTokens +=
        (response.usage.input_tokens ?? 0) +
        (response.usage.cache_read_input_tokens ?? 0) +
        (response.usage.cache_creation_input_tokens ?? 0);
    };

    if (opts.arm === "static-editor" || opts.arm === "react-edit-test") {
      const allowTests = opts.arm === "react-edit-test";
      const tools = allowTests ? [...TYPED_READ_EDIT_TOOLS, RUN_TESTS_TOOL] : TYPED_READ_EDIT_TOOLS;
      const system = allowTests ? REACT_EDIT_TEST_SYSTEM : STATIC_EDITOR_SYSTEM;
      const execute = buildTypedExecutor(ws, {
        allowTests,
        onError: () => {
          errors += 1;
        },
        onToolCall: () => {
          toolCalls += 1;
        },
      });
      const out = await runAgent({
        model,
        modelId: MODEL,
        prompt: opts.scenario.prompt,
        system,
        tools,
        maxTurns: MAX_TURNS_PER_TRIAL,
        execute,
        onTurn: ({ response }) => trackUsage(response),
      });
      totalTurns = out.turns;
    } else if (opts.arm === "bash-minimal") {
      const execute = buildBashExecutor(ws, {
        onError: () => {
          errors += 1;
        },
        onToolCall: () => {
          toolCalls += 1;
        },
      });
      const out = await runAgent({
        model,
        modelId: MODEL,
        prompt: opts.scenario.prompt,
        system: BASH_MINIMAL_SYSTEM,
        tools: [BASH_TOOL],
        maxTurns: MAX_TURNS_PER_TRIAL,
        execute,
        onTurn: ({ response }) => trackUsage(response),
      });
      totalTurns = out.turns;
    } else {
      let testsAllPassedSinceLastEdit = false;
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
          return deny(`Write denied: "${canonical}" is a protected test/spec file.`);
        }
        return allow;
      };

      const execute = buildTypedExecutor(ws, {
        allowTests: true,
        onError: () => {
          errors += 1;
        },
        onToolCall: () => {
          toolCalls += 1;
        },
      });

      const check: Check = () => {
        const changed = workspaceChangedFiles(ws);
        if (changed.length === 0) {
          return "No source files have been edited yet. Read `docs/SPEC.md` and the active modules, apply your fix, and run `run_tests(suite='all')`.";
        }
        if (testsAllPassedSinceLastEdit) return undefined;
        const suiteRes = runSuiteInWorkspace(ws.root, "all");
        if (suiteRes.ok) {
          testsAllPassedSinceLastEdit = true;
          return undefined;
        }
        return `Verification gate failed: \`tests/run_all.mjs\` is still failing after your edits:\n${suiteRes.output.slice(0, 1500)}\nFix the remaining failure and run \`run_tests(suite='all')\`.`;
      };

      const out = await runGated({
        model,
        modelId: MODEL,
        prompt: opts.scenario.prompt,
        system: VERIFIED_HARNESS_SYSTEM,
        tools: [...TYPED_READ_EDIT_TOOLS, RUN_TESTS_TOOL],
        maxTurns: MAX_TURNS_PER_TRIAL,
        maxChecks: 2,
        before,
        execute,
        after: (call, result) => {
          if (result.is_error) return result;
          const input = (call.input ?? {}) as Record<string, unknown>;
          if (call.name === "edit_file" || call.name === "write_file") {
            testsAllPassedSinceLastEdit = false;
            const rel = String(input.path ?? "").replace(/^\/+/, "");
            const full = safeRepoPath(ws.root, rel);
            const changed = workspaceChangedFiles(ws);
            let syntaxNote = "syntax ok";
            if (rel.endsWith(".mjs") || rel.endsWith(".js")) {
              const chk = spawnSync(process.execPath, ["--check", full], {
                cwd: ws.root,
                encoding: "utf8",
                timeout: 3_000,
              });
              if (chk.status !== 0) {
                syntaxNote = `SYNTAX ERROR:\n${(chk.stderr || chk.stdout || "syntax check failed").trim()}`;
              }
            }
            const base = typeof result.content === "string" ? result.content : JSON.stringify(result.content);
            return {
              content: `${base}\n[post-edit sensor: ${syntaxNote} | changed=${changed.join(",") || "none"} | run run_tests(suite="all") before finishing]`,
            };
          }
          if (call.name === "run_tests" && input.suite === "all") {
            const text = typeof result.content === "string" ? result.content : "";
            if (text.startsWith("PASS (all)")) testsAllPassedSinceLastEdit = true;
          }
          return result;
        },
        check,
        onTurn: ({ response }) => {
          trackUsage(response);
        },
      });
      totalTurns = out.turns;
      denials = out.denials;
    }

    const verdict = verifyScenarioWorkspace(ws, opts.scenario);
    return {
      arm: opts.arm,
      scenario: opts.scenario.id,
      pass: verdict.ok,
      turns: totalTurns,
      tool_calls: toolCalls,
      total_input_tokens: totalInputTokens,
      ...(verdict.ok ? {} : { reason: verdict.reason }),
      api_usd: Number(totalCost.toFixed(6)),
      wall_s: Number(((performance.now() - t0) / 1000).toFixed(2)),
      denials,
      errors,
    };
  } finally {
    ws.cleanup();
  }
}

export async function runHarnessGapSweep(opts: {
  runs: number;
  arms?: readonly HarnessGapArm[];
  scenarios?: readonly HarnessGapScenario[];
  modelOverride?: Model;
  emit?: (line: string) => void;
}): Promise<{ rows: HarnessGapRow[]; totalUsd: number }> {
  const arms = opts.arms ?? HARNESS_GAP_ARMS;
  const scenarios = opts.scenarios ?? HARNESS_GAP_SCENARIOS;
  const emit = opts.emit ?? ((line: string) => console.log(line));
  const today = new Date().toISOString().slice(0, 10);

  emit(
    `# harness-gap-sc050 · date=${today} · model=${MODEL} · arms=${arms.join(",")} · scenarios=${scenarios.length} · runs=${opts.runs}`,
  );

  const rows: HarnessGapRow[] = [];
  let totalUsd = 0;

  for (let batch = 1; batch <= opts.runs; batch++) {
    for (const scenario of scenarios) {
      for (const arm of arms) {
        const res = await runHarnessGapTrial({ arm, scenario, modelOverride: opts.modelOverride });
        totalUsd += res.api_usd;
        const row: HarnessGapRow = { batch, ...res };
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
    emit(
      `# summary arm=${arm} pass=${pass}/${ar.length} avgInputTok=${avgTok} avgToolCalls=${avgCalls} avgTurns=${avgTurns}`,
    );
  }

  emit(`RIOJA_SPENT_USD=${totalUsd.toFixed(6)}`);
  return { rows, totalUsd };
}

export function parseArmsFlag(raw: string): HarnessGapArm[] {
  const parts = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new Error(`--arms must list at least one arm (${HARNESS_GAP_ARMS.join(", ")})`);
  }
  const valid = new Set<string>(HARNESS_GAP_ARMS);
  for (const p of parts) {
    if (!valid.has(p)) {
      throw new Error(`Unknown arm "${p}". Allowed: ${HARNESS_GAP_ARMS.join(", ")}`);
    }
  }
  return parts as HarnessGapArm[];
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      runs: { type: "string", default: "5" },
      arms: { type: "string", default: HARNESS_GAP_ARMS.join(",") },
      log: { type: "string" },
    },
  });
  const parsedRuns = Number.parseInt(values.runs, 10);
  const runs = Number.isFinite(parsedRuns) && parsedRuns >= 1 ? parsedRuns : 5;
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
  await runHarnessGapSweep({ runs, arms, emit });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
