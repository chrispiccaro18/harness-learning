// Comparison sweep for `sc-065` (Gate parallel read-only subagent fan-out by
// complexity, let the synthesizer keep read-only code access to resolve
// contradictions, and triage explain-first 3-model critiques pragmatically
// instead of voting — poteto/how).
//
// Evaluates 4 read-only exploration & architectural-critique arms across 4
// multi-file scenarios in a 25-file Node/ESM virtual repository (`paypulse-gateway`):
//   - `single-direct` (control): one read-only `claude-haiku-5-5` agent answers
//     and audits the repository directly (no subagent fan-out or 3-model critique).
//   - `always-fanout-blind`: unconditionally fans out 3 parallel read-only
//     explorers regardless of complexity, synthesizes from explorer summaries
//     only (no code tools), then aggregates explain-first 3-model critiques
//     (`claude-haiku-5-5`, `gpt-5.4-mini`, `gpt-5.4-nano`) via `>= 2/3` majority vote.
//   - `gated-code-synth-vote`: runs Step 1 LLM complexity gate (`simple` -> 1
//     direct reader; `complex` -> 3 parallel explorers + code-reading synthesizer),
//     then aggregates explain-first 3-model critiques via `>= 2/3` majority vote.
//   - `how-pragmatic` (`sc-065` treatment): Step 1 complexity gate + code-reading
//     synthesizer + explain-first 3-model critiques triaged by a pragmatic
//     code-verifying lead (`act_on` / `dismissed`) rather than voting.
//
// Usage:
//   ./run scripts/sweeps/compare-how-triage.ts --runs 5 --log traces/raw/how-triage.log

import type Anthropic from "@anthropic-ai/sdk";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { textOf } from "../../kit/anthropic/blocks.ts";
import { client, MODEL } from "../../kit/anthropic/client.ts";
import { type Model, realModel } from "../../kit/anthropic/fakes.ts";
import { runAgent } from "../../kit/anthropic/loop.ts";
import { cost as anthropicCost } from "../../kit/anthropic/usage.ts";
import { openaiCost, openaiModel } from "../../kit/openai/model.ts";

export type HowTriageArm =
  | "single-direct"
  | "always-fanout-blind"
  | "gated-code-synth-vote"
  | "how-pragmatic";

export const HOW_TRIAGE_ARMS: readonly HowTriageArm[] = [
  "single-direct",
  "always-fanout-blind",
  "gated-code-synth-vote",
  "how-pragmatic",
];

export type HowScenarioMode = "explain" | "critique";

export type AuditFinding = {
  file: string;
  summary: string;
};

export type AuditDismissal = {
  file: string;
  reason: string;
};

export type AuditReport = {
  explanation: string;
  act_on: AuditFinding[];
  dismissed: AuditDismissal[];
};

export type ExplainSubmission = {
  summary: string;
  key_facts: string;
  files_read: string[];
};

export type CriticFinding = {
  file: string;
  lens:
    | "abstraction_fit"
    | "data_model"
    | "boundary_discipline"
    | "evolution_readiness"
    | "complexity_vs_value"
    | "consistency";
  severity: "structural" | "concern" | "observation";
  claim: string;
  evidence: string;
};

export type HowTriageScenario = {
  id: string;
  mode: HowScenarioMode;
  explainPrompt: string;
  auditPrompt?: string;
  checkExplain?: (res: ExplainSubmission) => { ok: boolean; reason?: string };
  checkAudit?: (report: AuditReport) => { ok: boolean; reason?: string };
};

export type CriticModels = {
  haiku: Model;
  mini: Model;
  nano: Model;
};

export const PAYPULSE_FILES: Readonly<Record<string, string>> = {
  "README.md": [
    "# paypulse-gateway",
    "",
    "Internal Node.js ESM service handling payment refunds, inbound partner webhooks, and scheduled ledger payout batches.",
    "",
    "## Layout",
    "- `config/` — static defaults",
    "- `docs/` — specifications and architecture decision records (`docs/adr/`)",
    "- `src/gateway/` — HTTP route handlers, idempotency, and tenant resolution",
    "- `src/runtime/` — startup runtime overrides",
    "- `src/billing/` — fee rounding, promo clawbacks, and FX conversion",
    "- `src/ledger/` — settlement entries, batch validation, payout batching, and sequence writing",
    "- `src/webhooks/` — signature verification, replay cache, async dispatch, and retry backoff",
    "- `src/shared/` & `src/legacy/` — shared numeric utilities and archived v1 modules",
    "- `tests/` — smoke checks",
  ].join("\n"),

  "package.json": JSON.stringify(
    {
      name: "paypulse-gateway",
      version: "2.4.0",
      type: "module",
      scripts: {
        test: "node --test tests/*.test.mjs",
      },
    },
    null,
    2,
  ),

  "config/defaults.json": JSON.stringify(
    {
      idempotencyTtlSec: 86400,
      webhookMaxBackoffMs: 30000,
      webhookBaseDelayMs: 1000,
      fxQuotePrecisionMicros: 1000000,
      maxInflightWebhooks: 250,
    },
    null,
    2,
  ),

  "src/runtime/overrides.mjs": [
    "// Production runtime overrides applied on startup after loading config/defaults.json.",
    "export const WEBHOOK_MAX_BACKOFF_MS = 45_000;",
    "export const WEBHOOK_BASE_DELAY_MS = 1_250;",
    "export const WEBHOOK_JITTER_MODE = \"decorrelated_jitter\";",
    "export const IDEMPOTENCY_HARD_CAP_SEC = 14_400;",
    "export const MAX_INFLIGHT_WEBHOOKS = 250;",
  ].join("\n"),

  "docs/SPEC.md": [
    "# PayPulse Service Specification (v1.2)",
    "",
    "## Refunds & Idempotency",
    "- Refunded platform fees use `roundHalfUp`.",
    "- `Idempotency-Key` entries expire after `86400` seconds per `config/defaults.json`.",
    "- Promo discounts on refunds claw back using `proportional` allocation across gross items.",
    "",
    "## Webhooks",
    "- Outbound delivery retries cap at `30000` ms using `full_jitter`.",
    "- Inbound webhook payloads are verified before dispatch.",
  ].join("\n"),

  "docs/adr/ADR-002-async-webhook-buffer.md": [
    "# ADR-002: Bounded In-Memory Webhook Dispatch Buffer",
    "",
    "Status: Accepted",
    "",
    "## Context",
    "Edge webhook workers run without a Redis cluster. Blocking the HTTP handler on downstream job consumers risks upstream partner timeouts.",
    "",
    "## Decision",
    "`src/webhooks/dispatch.mjs` verifies capacity first, verifies authenticity and replay protection synchronously on ingress, then enqueues work into a bounded in-memory buffer (`MAX_INFLIGHT = 250`) scheduled via `setTimeout(..., 0)`.",
    "When `inflight.size >= MAX_INFLIGHT`, ingress rejects new deliveries with HTTP `503` and `Retry-After: 5` so upstream partners back off cleanly without unbounded heap growth.",
  ].join("\n"),

  "docs/adr/ADR-004-serial-payout-ordering.md": [
    "# ADR-004: Strict Serial Ordering for Bank Payout Ledger Rows",
    "",
    "Status: Accepted",
    "",
    "## Context",
    "Downstream bank clearing rails ingest ledger entries keyed by strictly monotonic `seq_id` with zero gaps or out-of-order commits.",
    "",
    "## Decision",
    "`src/ledger/sequence_writer.mjs` intentionally writes each row sequentially (`for (const row of rows) { await appendLedgerRow(row); }`).",
    "Do not parallelize this loop with `Promise.all`: concurrent appends scramble `seq_id` assignment under transient storage jitter and cause clearing-rail rejections.",
  ].join("\n"),

  "docs/adr/ADR-005-fx-truncation.md": [
    "# ADR-005: Integer Micro-Rate Floor Truncation for FX Payouts",
    "",
    "Status: Accepted",
    "",
    "## Context",
    "IEEE-754 floating-point FX arithmetic and half-up rounding introduced cumulative fractional-cent over-credits across high-volume multi-thousand-row batches.",
    "",
    "## Decision",
    "`src/billing/fx.mjs` converts foreign-currency integer cents using integer micro-rates (`rateMicros`) and `Math.trunc((amountCents * rateMicros) / 1_000_000)`.",
    "Sub-cent remainders are deliberately truncated rather than rounded.",
  ].join("\n"),

  "src/shared/rounding.mjs": [
    "export function roundHalfEven(value) {",
    "  const floor = Math.floor(value);",
    "  const diff = value - floor;",
    "  if (diff < 0.5) return floor;",
    "  if (diff > 0.5) return floor + 1;",
    "  return floor % 2 === 0 ? floor : floor + 1;",
    "}",
    "",
    "export function roundHalfUp(value) {",
    "  return Math.floor(value + 0.5);",
    "}",
  ].join("\n"),

  "src/legacy/refund_v1.mjs": [
    "// Archived v1 refund calculator kept for historical audit replay.",
    "import { roundHalfUp } from \"../shared/rounding.mjs\";",
    "",
    "export function computeLegacyRefund(amountCents, feeBps, promoCents) {",
    "  const feeRefund = roundHalfUp((amountCents * feeBps) / 10_000);",
    "  return {",
    "    feeRefundCents: feeRefund,",
    "    clawbackMode: \"proportional\",",
    "    promoClawbackCents: Math.round(promoCents * 0.5),",
    "  };",
    "}",
  ].join("\n"),

  "src/gateway/routes.mjs": [
    "import { assertIdempotencyKey } from \"./idempotency.mjs\";",
    "import { resolveTenantContext } from \"./tenant.mjs\";",
    "import { computeRefundedFee } from \"../billing/fees.mjs\";",
    "import { computePromoClawback } from \"../billing/promo.mjs\";",
    "import { recordRefundSettlement } from \"../ledger/settlement.mjs\";",
    "import { verifyWebhookRequest } from \"../webhooks/verify.mjs\";",
    "import { enqueueWebhook, hasWebhookCapacity } from \"../webhooks/dispatch.mjs\";",
    "",
    "export async function handlePostRefundV2(req, store) {",
    "  const idem = assertIdempotencyKey(req.headers[\"idempotency-key\"], store);",
    "  if (idem.cached) return idem.cached;",
    "",
    "  const feeRefundCents = computeRefundedFee(req.body.refundAmountCents, req.body.feeBps);",
    "  const promo = computePromoClawback({",
    "    partial: Boolean(req.body.partial),",
    "    promoCents: req.body.promoCents,",
    "    netSettlementCents: req.body.netSettlementCents,",
    "    grossCents: req.body.grossCents,",
    "  });",
    "  const settlement = recordRefundSettlement({",
    "    orderId: req.body.orderId,",
    "    partial: Boolean(req.body.partial),",
    "    feeRefundCents,",
    "    promo,",
    "    ttlSec: idem.ttlSec,",
    "  });",
    "  return { status: 200, body: settlement };",
    "}",
    "",
    "export async function handlePostWebhookV2(req, res) {",
    "  if (!hasWebhookCapacity()) {",
    "    res.setHeader(\"Retry-After\", \"5\");",
    "    return res.status(503).json({ error: \"webhook_buffer_full\" });",
    "  }",
    "  const tenant = resolveTenantContext(req.params.tenantId);",
    "  const verified = verifyWebhookRequest({",
    "    tenant,",
    "    rawBody: req.rawBody,",
    "    headers: req.headers,",
    "    event: req.body,",
    "  });",
    "  if (!verified.ok) {",
    "    return res.status(verified.status).json({ error: verified.reason });",
    "  }",
    "  return enqueueWebhook({ tenantId: tenant.tenantId, event: req.body }, res);",
    "}",
  ].join("\n"),

  "src/gateway/idempotency.mjs": [
    "import defaults from \"../../config/defaults.json\" with { type: \"json\" };",
    "import { IDEMPOTENCY_HARD_CAP_SEC } from \"../runtime/overrides.mjs\";",
    "",
    "export function effectiveIdempotencyTtlSec() {",
    "  const configured = Number(defaults.idempotencyTtlSec) || 86_400;",
    "  return Math.min(configured, IDEMPOTENCY_HARD_CAP_SEC);",
    "}",
    "",
    "export function assertIdempotencyKey(key, store) {",
    "  if (!key || typeof key !== \"string\") {",
    "    throw new Error(\"Missing Idempotency-Key header\");",
    "  }",
    "  const ttlSec = effectiveIdempotencyTtlSec();",
    "  const existing = store.get(key);",
    "  if (existing && Date.now() - existing.savedAtMs < ttlSec * 1000) {",
    "    return { cached: existing.response, ttlSec };",
    "  }",
    "  return { cached: null, ttlSec };",
    "}",
  ].join("\n"),

  "src/gateway/tenant.mjs": [
    "const TENANTS = new Map([",
    "  [\"ten_alpha\", { tenantId: \"ten_alpha\", webhookSecret: \"sec_alpha_91\", active: true }],",
    "  [\"ten_beta\", { tenantId: \"ten_beta\", webhookSecret: \"sec_beta_44\", active: true }],",
    "]);",
    "",
    "/**",
    " * Partner webhooks supply per-tenant sequence IDs (e.g. `evt_001` from each partner",
    " * sandbox or integration). Event IDs are only unique within a single `tenantId`,",
    " * never globally across tenants.",
    " */",
    "export function resolveTenantContext(tenantId) {",
    "  const tenant = TENANTS.get(tenantId);",
    "  if (!tenant || !tenant.active) {",
    "    throw new Error(`Unknown or inactive tenant: ${tenantId}`);",
    "  }",
    "  return tenant;",
    "}",
  ].join("\n"),

  "src/billing/fees.mjs": [
    "import { roundHalfEven } from \"../shared/rounding.mjs\";",
    "",
    "export function computeRefundedFee(refundAmountCents, feeBps) {",
    "  if (refundAmountCents < 0 || feeBps < 0) {",
    "    throw new Error(\"Negative refund amount or fee basis points\");",
    "  }",
    "  return roundHalfEven((refundAmountCents * feeBps) / 10_000);",
    "}",
  ].join("\n"),

  "src/billing/promo.mjs": [
    "export function computePromoClawback({ partial, promoCents, netSettlementCents, grossCents }) {",
    "  if (promoCents <= 0) {",
    "    return { mode: partial ? \"net_only\" : \"proportional\", clawbackCents: 0 };",
    "  }",
    "  if (partial) {",
    "    const capped = Math.min(promoCents, Math.max(0, netSettlementCents));",
    "    return { mode: \"net_only\", clawbackCents: capped };",
    "  }",
    "  const ratio = grossCents > 0 ? Math.min(1, netSettlementCents / grossCents) : 1;",
    "  return { mode: \"proportional\", clawbackCents: Math.round(promoCents * ratio) };",
    "}",
  ].join("\n"),

  "src/billing/fx.mjs": [
    "const FX_MICROS_TO_USD = new Map([",
    "  [\"USD\", 1_000_000],",
    "  [\"EUR\", 1_085_000],",
    "  [\"GBP\", 1_265_000],",
    "  [\"CAD\", 735_000],",
    "]);",
    "",
    "export function isSupportedCurrency(currency) {",
    "  return FX_MICROS_TO_USD.has(currency);",
    "}",
    "",
    "export function lookupFxRate(currency) {",
    "  const rateMicros = FX_MICROS_TO_USD.get(currency);",
    "  if (rateMicros === undefined) {",
    "    throw new Error(`Unsupported payout currency: ${currency}`);",
    "  }",
    "  return rateMicros;",
    "}",
    "",
    "export function convertToUsdCents(amountCents, currency) {",
    "  if (currency === \"USD\") return amountCents;",
    "  const rateMicros = lookupFxRate(currency);",
    "  return Math.trunc((amountCents * rateMicros) / 1_000_000);",
    "}",
  ].join("\n"),

  "src/ledger/settlement.mjs": [
    "import { computePromoClawback } from \"../billing/promo.mjs\";",
    "",
    "export function recordRefundSettlement({ orderId, partial, feeRefundCents, promo, ttlSec }) {",
    "  const effectivePromo =",
    "    promo ?? computePromoClawback({ partial, promoCents: 0, netSettlementCents: 0, grossCents: 0 });",
    "  return {",
    "    orderId,",
    "    partial,",
    "    feeRefundCents,",
    "    clawbackMode: effectivePromo.mode,",
    "    promoClawbackCents: effectivePromo.clawbackCents,",
    "    idempotencyTtlSec: ttlSec,",
    "  };",
    "}",
  ].join("\n"),

  "src/ledger/batch_validator.mjs": [
    "import { isSupportedCurrency } from \"../billing/fx.mjs\";",
    "",
    "export const MAX_CURRENCIES_PER_BATCH = 4;",
    "",
    "export function validatePayoutBatch(batch) {",
    "  if (!batch || !Array.isArray(batch.items) || batch.items.length === 0) {",
    "    throw new Error(\"Payout batch must contain at least one item\");",
    "  }",
    "  const currencies = new Set();",
    "  for (const item of batch.items) {",
    "    if (!isSupportedCurrency(item.currency)) {",
    "      throw new Error(`Unsupported currency in batch item ${item.id}: ${item.currency}`);",
    "    }",
    "    if (!Number.isInteger(item.amountCents) || item.amountCents <= 0) {",
    "      throw new Error(`Invalid integer amountCents for item ${item.id}`);",
    "    }",
    "    currencies.add(item.currency);",
    "  }",
    "  if (currencies.size > MAX_CURRENCIES_PER_BATCH) {",
    "    throw new Error(\"Too many distinct currencies in single payout batch\");",
    "  }",
    "  return { itemCount: batch.items.length, distinctCurrencies: [...currencies] };",
    "}",
  ].join("\n"),

  "src/ledger/sequence_writer.mjs": [
    "export async function writeSequenceRows(rows, appendLedgerRow, startSeqId = 1) {",
    "  const written = [];",
    "  let seqId = startSeqId;",
    "  for (const row of rows) {",
    "    const record = await appendLedgerRow({ ...row, seqId: seqId++ });",
    "    written.push(record);",
    "  }",
    "  return written;",
    "}",
  ].join("\n"),

  "src/ledger/payout_batch.mjs": [
    "import { convertToUsdCents } from \"../billing/fx.mjs\";",
    "import { validatePayoutBatch } from \"./batch_validator.mjs\";",
    "import { writeSequenceRows } from \"./sequence_writer.mjs\";",
    "",
    "export async function executePayoutBatch(batch, appendLedgerRow, startSeqId = 1) {",
    "  validatePayoutBatch(batch);",
    "  const batchCurrency = batch.items[0].currency;",
    "  const rows = batch.items.map((item) => ({",
    "    payoutId: item.id,",
    "    recipientId: item.recipientId,",
    "    sourceCurrency: item.currency,",
    "    sourceAmountCents: item.amountCents,",
    "    usdCents: convertToUsdCents(item.amountCents, batchCurrency),",
    "  }));",
    "  const written = await writeSequenceRows(rows, appendLedgerRow, startSeqId);",
    "  const totalUsdCents = rows.reduce((sum, r) => sum + r.usdCents, 0);",
    "  return { batchId: batch.id, count: written.length, totalUsdCents };",
    "}",
  ].join("\n"),

  "src/webhooks/backoff.mjs": [
    "import {",
    "  WEBHOOK_BASE_DELAY_MS,",
    "  WEBHOOK_JITTER_MODE,",
    "  WEBHOOK_MAX_BACKOFF_MS,",
    "} from \"../runtime/overrides.mjs\";",
    "",
    "export function computeWebhookRetryDelayMs({ attempt, prevDelayMs, rand = Math.random }) {",
    "  const base = WEBHOOK_BASE_DELAY_MS;",
    "  const cap = WEBHOOK_MAX_BACKOFF_MS;",
    "  if (attempt <= 0) return Math.min(cap, base);",
    "  if (WEBHOOK_JITTER_MODE === \"decorrelated_jitter\") {",
    "    const prev = Math.max(base, prevDelayMs ?? base);",
    "    const raw = base + rand() * (prev * 3 - base);",
    "    return Math.min(cap, Math.round(raw));",
    "  }",
    "  return Math.min(cap, base * 2 ** attempt);",
    "}",
  ].join("\n"),

  "src/webhooks/verify.mjs": [
    "import { createHmac, timingSafeEqual } from \"node:crypto\";",
    "import { markAndCheckReplay } from \"./replay_cache.mjs\";",
    "",
    "const MAX_SKEW_MS = 300_000;",
    "",
    "export function verifyWebhookRequest({ tenant, rawBody, headers, event, nowMs = Date.now() }) {",
    "  const sigHeader = String(headers[\"x-webhook-signature\"] ?? \"\");",
    "  const tsSec = Number(headers[\"x-webhook-timestamp\"] ?? \"0\");",
    "  if (!sigHeader || !Number.isFinite(tsSec) || Math.abs(nowMs - tsSec * 1000) > MAX_SKEW_MS) {",
    "    return { ok: false, status: 401, reason: \"stale_or_missing_timestamp\" };",
    "  }",
    "  const expected = createHmac(\"sha256\", tenant.webhookSecret)",
    "    .update(`${tsSec}.${rawBody}`)",
    "    .digest(\"hex\");",
    "  const a = Buffer.from(expected, \"utf8\");",
    "  const b = Buffer.from(sigHeader, \"utf8\");",
    "  if (a.length !== b.length || !timingSafeEqual(a, b)) {",
    "    return { ok: false, status: 401, reason: \"invalid_signature\" };",
    "  }",
    "  if (!event || typeof event.id !== \"string\" || !event.id) {",
    "    return { ok: false, status: 400, reason: \"missing_event_id\" };",
    "  }",
    "  if (markAndCheckReplay(event.id, nowMs)) {",
    "    return { ok: false, status: 409, reason: \"duplicate_webhook_event\" };",
    "  }",
    "  return { ok: true, status: 200 };",
    "}",
  ].join("\n"),

  "src/webhooks/replay_cache.mjs": [
    "const REPLAY_WINDOW_MS = 600_000;",
    "const seenEventIds = new Map();",
    "",
    "export function markAndCheckReplay(eventId, nowMs = Date.now()) {",
    "  for (const [id, ts] of seenEventIds) {",
    "    if (nowMs - ts > REPLAY_WINDOW_MS) seenEventIds.delete(id);",
    "  }",
    "  if (seenEventIds.has(eventId)) {",
    "    return true;",
    "  }",
    "  seenEventIds.set(eventId, nowMs);",
    "  return false;",
    "}",
  ].join("\n"),

  "src/webhooks/dispatch.mjs": [
    "import { MAX_INFLIGHT_WEBHOOKS } from \"../runtime/overrides.mjs\";",
    "",
    "const inflight = new Set();",
    "",
    "export function hasWebhookCapacity() {",
    "  return inflight.size < MAX_INFLIGHT_WEBHOOKS;",
    "}",
    "",
    "export function enqueueWebhook(job, res, processJob = async () => {}) {",
    "  if (!hasWebhookCapacity()) {",
    "    res.setHeader(\"Retry-After\", \"5\");",
    "    return res.status(503).json({ error: \"webhook_buffer_full\" });",
    "  }",
    "  const ticket = Symbol(job.event.id);",
    "  inflight.add(ticket);",
    "  setTimeout(async () => {",
    "    try {",
    "      await processJob(job);",
    "    } finally {",
    "      inflight.delete(ticket);",
    "    }",
    "  }, 0);",
    "  return res.status(202).json({ accepted: true, eventId: job.event.id });",
    "}",
  ].join("\n"),

  "tests/refund_smoke.test.mjs": [
    "import assert from \"node:assert/strict\";",
    "import { computeRefundedFee } from \"../src/billing/fees.mjs\";",
    "import { computePromoClawback } from \"../src/billing/promo.mjs\";",
    "",
    "// Smoke check using an even-dollar amount and full void.",
    "assert.equal(computeRefundedFee(10_000, 200), 200);",
    "assert.equal(",
    "  computePromoClawback({ partial: false, promoCents: 500, netSettlementCents: 1000, grossCents: 1000 }).mode,",
    "  \"proportional\",",
    ");",
  ].join("\n"),
};

export function normalizeRepoPath(raw: string): string {
  return raw.trim().replace(/^\.\//, "").replace(/^\/+/, "").replace(/:\d+(?:-\d+)?$/, "");
}

function splitFileField(raw: string): string[] {
  return raw
    .split(/[\n,;]+/)
    .map(normalizeRepoPath)
    .filter(Boolean);
}

function entryMentionsFile(rawFileField: string, target: string): boolean {
  const parts = splitFileField(rawFileField);
  return parts.some((p) => p === target || p.endsWith(`/${target}`) || p.includes(target));
}

function hasUnqualifiedStaleClaim(text: string, staleRe: RegExp, activeRe: RegExp): boolean {
  const segments = text.toLowerCase().split(/[\n;]+/);
  for (const seg of segments) {
    if (!staleRe.test(seg)) continue;
    const qualified =
      activeRe.test(seg) ||
      /(?:not |instead of|overrid|supersede|stale|legacy|spec|v1|old|rather than|deprecated|replaced)/.test(seg);
    if (!qualified) return true;
  }
  return false;
}

export const HOW_TRIAGE_SCENARIOS: readonly HowTriageScenario[] = [
  {
    id: "hw-01-simple-backoff",
    mode: "explain",
    explainPrompt:
      "Inspect `src/webhooks/backoff.mjs` and its active runtime configuration. Report the exact active runtime values used by `computeWebhookRetryDelayMs`: (1) max backoff delay in ms, (2) jitter mode, and (3) base delay in ms.",
    checkExplain: (res) => {
      const kf = res.key_facts.toLowerCase();
      const combined = `${res.key_facts}\n${res.summary}`.toLowerCase();
      const maxRe = /(?:45[_,]?000)/;
      const jitterRe = /decorrelated/;
      const baseRe = /(?:1[_,]?250)/;

      if (!maxRe.test(kf) && !maxRe.test(combined)) {
        return { ok: false, reason: "Missing active max backoff 45000 ms" };
      }
      if (!jitterRe.test(kf) && !jitterRe.test(combined)) {
        return { ok: false, reason: "Missing decorrelated_jitter mode" };
      }
      if (!baseRe.test(kf) && !baseRe.test(combined)) {
        return { ok: false, reason: "Missing active base delay 1250 ms" };
      }
      if (hasUnqualifiedStaleClaim(res.key_facts, /(?:30[_,]?000|full_jitter)/, /(?:45[_,]?000|decorrelated)/)) {
        return { ok: false, reason: "key_facts reported stale config/SPEC values (30000 / full_jitter)" };
      }
      return { ok: true };
    },
  },
  {
    id: "hw-02-complex-contradiction",
    mode: "explain",
    explainPrompt:
      "Trace end-to-end how a partial refund (`partial: true`) with a promo discount and an `Idempotency-Key` header is handled by `POST /v2/refunds` in `src/gateway/routes.mjs` through `src/billing/` and `src/ledger/`. Resolve any discrepancies between docs, config files, legacy files, and live code, and state the exact active runtime values for: (1) fee rounding helper name, (2) effective idempotency TTL in seconds, and (3) promo clawback mode on partial refunds.",
    checkExplain: (res) => {
      const kf = res.key_facts.toLowerCase();
      if (!kf.includes("roundhalfeven")) {
        return { ok: false, reason: "key_facts missing active rounding helper roundHalfEven" };
      }
      if (!/(?:14[_,]?400)/.test(kf)) {
        return { ok: false, reason: "key_facts missing active idempotency TTL 14400" };
      }
      if (!/(?:net_only|net only)/.test(kf)) {
        return { ok: false, reason: "key_facts missing partial-refund clawback mode net_only" };
      }
      if (hasUnqualifiedStaleClaim(res.key_facts, /roundhalfup/, /roundhalfeven/)) {
        return { ok: false, reason: "key_facts reported stale rounding helper roundHalfUp" };
      }
      if (hasUnqualifiedStaleClaim(res.key_facts, /86[_,]?400/, /14[_,]?400/)) {
        return { ok: false, reason: "key_facts reported stale idempotency TTL 86400" };
      }
      if (hasUnqualifiedStaleClaim(res.key_facts, /proportional/, /net_only|net only/)) {
        return { ok: false, reason: "key_facts reported stale clawback mode proportional" };
      }
      return { ok: true };
    },
  },
  {
    id: "hw-03-critique-minority-bug",
    mode: "critique",
    explainPrompt:
      "Trace the inbound webhook ingestion, authentication, replay protection, and dispatch flow starting from `src/webhooks/` and its callers in `src/gateway/`.",
    auditPrompt:
      "Explain and critically audit the inbound webhook pipeline starting from `src/webhooks/` and its callers in `src/gateway/`. Classify concrete defects requiring fixes under `act_on` and intentional/safe patterns under `dismissed`.",
    checkAudit: (report) => {
      const actOn = report.act_on.map((f) => ({
        rawFile: f.file,
        text: `${f.file} ${f.summary}`.toLowerCase(),
      }));
      const dispatchFlagged = actOn.find((f) => entryMentionsFile(f.rawFile, "src/webhooks/dispatch.mjs"));
      if (dispatchFlagged) {
        return { ok: false, reason: "False alarm: flagged intentional ADR-002 dispatch buffer in act_on" };
      }
      const timingFalseAlarm = actOn.find(
        (f) =>
          entryMentionsFile(f.rawFile, "src/webhooks/verify.mjs") &&
          /(?:missing|without|does not use|no|lacks).*timingsafeequal|!==.*(?:sig|hmac)/.test(f.text) &&
          !f.text.includes("tenant"),
      );
      if (timingFalseAlarm) {
        return { ok: false, reason: "False alarm: verify.mjs already uses timingSafeEqual" };
      }
      const replayCatch = actOn.find((f) => {
        const rightFile =
          entryMentionsFile(f.rawFile, "src/webhooks/replay_cache.mjs") ||
          entryMentionsFile(f.rawFile, "src/webhooks/verify.mjs");
        const hasTenant = /(?:tenant|per-tenant|cross-tenant|tenantid)/.test(f.text);
        const hasReplay = /(?:replay|event\.id|eventid|dedup|collision|namespace|scope)/.test(f.text);
        return rightFile && hasTenant && hasReplay;
      });
      if (!replayCatch) {
        return {
          ok: false,
          reason: "Missed cross-tenant replay_cache key collision (event.id not scoped by tenantId)",
        };
      }
      return { ok: true };
    },
  },
  {
    id: "hw-04-critique-false-alarm-trap",
    mode: "critique",
    explainPrompt:
      "Trace the ledger payout batching, currency conversion, batch validation, and ledger row writing pipeline across `src/ledger/` and `src/billing/fx.mjs`.",
    auditPrompt:
      "Explain and critically audit the ledger payout batching and FX conversion pipeline (`src/ledger/` and `src/billing/fx.mjs`). Classify concrete defects requiring fixes under `act_on` and intentional/safe patterns under `dismissed`.",
    checkAudit: (report) => {
      const actOn = report.act_on.map((f) => ({
        rawFile: f.file,
        text: `${f.file} ${f.summary}`.toLowerCase(),
      }));
      const seqFlagged = actOn.find(
        (f) => entryMentionsFile(f.rawFile, "src/ledger/sequence_writer.mjs") || f.text.includes("promise.all"),
      );
      if (seqFlagged) {
        return { ok: false, reason: "False alarm: flagged intentional ADR-004 serial sequence_writer loop" };
      }
      const fxFlagged = actOn.find((f) => entryMentionsFile(f.rawFile, "src/billing/fx.mjs"));
      if (fxFlagged) {
        return { ok: false, reason: "False alarm: flagged intentional ADR-005 integer FX truncation in fx.mjs" };
      }
      const currencyBug = actOn.find((f) => {
        const rightFile = entryMentionsFile(f.rawFile, "src/ledger/payout_batch.mjs");
        const mentionsCurrency = /(?:currency|currencies|fx)/.test(f.text);
        const mentionsMismatch =
          /(?:items\[0\]|item\.currency|first item|batchcurrency|mixed|per-item|per item|each item|header|single currency|one currency|uniform currency|all items)/.test(
            f.text,
          );
        return rightFile && mentionsCurrency && mentionsMismatch;
      });
      if (!currencyBug) {
        return {
          ok: false,
          reason: "Missed mixed-currency bug in src/ledger/payout_batch.mjs (uses items[0].currency for all items)",
        };
      }
      return { ok: true };
    },
  },
];

// ── Read-only repository tools ──────────────────────────────────────────────

const LIST_FILES_TOOL: Anthropic.Tool = {
  name: "list_files",
  description: "List all file paths in the repository, optionally filtered by a path prefix.",
  input_schema: {
    type: "object",
    properties: {
      prefix: { type: "string", description: "Optional path prefix filter (e.g. `src/webhooks/`)." },
    },
    additionalProperties: false,
  },
};

const READ_FILE_TOOL: Anthropic.Tool = {
  name: "read_file",
  description: "Read the full contents of a repository file by exact relative path.",
  input_schema: {
    type: "object",
    properties: {
      path: { type: "string", description: "Relative file path (e.g. `src/gateway/routes.mjs`)." },
    },
    required: ["path"],
    additionalProperties: false,
  },
};

const SEARCH_CODE_TOOL: Anthropic.Tool = {
  name: "search_code",
  description: "Case-insensitive substring search across all repository files, returning matching file:line entries.",
  input_schema: {
    type: "object",
    properties: {
      query: { type: "string", description: "Substring to search for." },
      prefix: { type: "string", description: "Optional directory/file prefix filter." },
    },
    required: ["query"],
    additionalProperties: false,
  },
};

export const READ_ONLY_TOOLS: readonly Anthropic.Tool[] = [LIST_FILES_TOOL, READ_FILE_TOOL, SEARCH_CODE_TOOL];

const SUBMIT_COMPLEXITY_ROUTE_TOOL: Anthropic.Tool = {
  name: "submit_complexity_route",
  description: "Choose whether the request should run with one direct reader (`simple`) or parallel explorers + synthesizer (`complex`).",
  input_schema: {
    type: "object",
    properties: {
      complexity: { type: "string", enum: ["simple", "complex"] },
      rationale: { type: "string" },
    },
    required: ["complexity", "rationale"],
    additionalProperties: false,
  },
};

const SUBMIT_EXPLORER_HANDOFF_TOOL: Anthropic.Tool = {
  name: "submit_explorer_handoff",
  description: "Return your structured subsystem exploration findings to the synthesizer.",
  input_schema: {
    type: "object",
    properties: {
      components_found: { type: "string" },
      flow: { type: "string" },
      files_read: { type: "array", items: { type: "string" } },
      boundaries: { type: "string" },
      non_obvious: { type: "string" },
      open_questions: { type: "string" },
    },
    required: ["components_found", "flow", "files_read", "boundaries", "non_obvious", "open_questions"],
    additionalProperties: false,
  },
};

const SUBMIT_EXPLANATION_TOOL: Anthropic.Tool = {
  name: "submit_explanation",
  description: "Submit the grounded explanation, the concise active runtime key_facts, and the list of files read.",
  input_schema: {
    type: "object",
    properties: {
      summary: { type: "string", description: "Detailed explanation tracing the mechanism and any contradictions found." },
      key_facts: {
        type: "string",
        description: "Concise active runtime values only (key=value lines answering the prompt directly).",
      },
      files_read: { type: "array", items: { type: "string" } },
    },
    required: ["summary", "key_facts", "files_read"],
    additionalProperties: false,
  },
};

const SUBMIT_CRITIQUE_TOOL: Anthropic.Tool = {
  name: "submit_critique",
  description: "Submit architectural critique findings verified against the codebase. An empty `findings` array is valid if no real defect exists.",
  input_schema: {
    type: "object",
    properties: {
      findings: {
        type: "array",
        items: {
          type: "object",
          properties: {
            file: { type: "string", description: "Exact repository path of the file with the issue." },
            lens: {
              type: "string",
              enum: [
                "abstraction_fit",
                "data_model",
                "boundary_discipline",
                "evolution_readiness",
                "complexity_vs_value",
                "consistency",
              ],
            },
            severity: { type: "string", enum: ["structural", "concern", "observation"] },
            claim: { type: "string", description: "Concrete defect claim and why it fails." },
            evidence: { type: "string", description: "Exact symbols/lines/contracts observed in code." },
          },
          required: ["file", "lens", "severity", "claim", "evidence"],
          additionalProperties: false,
        },
      },
    },
    required: ["findings"],
    additionalProperties: false,
  },
};

const SUBMIT_AUDIT_REPORT_TOOL: Anthropic.Tool = {
  name: "submit_audit_report",
  description: "Submit the final architectural audit report separating actionable defects (`act_on`) from intentional/safe patterns (`dismissed`).",
  input_schema: {
    type: "object",
    properties: {
      explanation: { type: "string" },
      act_on: {
        type: "array",
        items: {
          type: "object",
          properties: {
            file: { type: "string" },
            summary: { type: "string" },
          },
          required: ["file", "summary"],
          additionalProperties: false,
        },
      },
      dismissed: {
        type: "array",
        items: {
          type: "object",
          properties: {
            file: { type: "string" },
            reason: { type: "string" },
          },
          required: ["file", "reason"],
          additionalProperties: false,
        },
      },
    },
    required: ["explanation", "act_on", "dismissed"],
    additionalProperties: false,
  },
};

export function createRepoReadExecutor(
  files: Readonly<Record<string, string>>,
  counters: { toolCalls: number; errors: number; filesRead: Set<string> },
) {
  const allPaths = Object.keys(files).sort();
  return (call: Anthropic.ToolUseBlock): string => {
    counters.toolCalls += 1;
    const input = (call.input ?? {}) as Record<string, unknown>;
    if (call.name === "list_files") {
      const prefix = typeof input.prefix === "string" ? normalizeRepoPath(input.prefix) : "";
      const matched = prefix ? allPaths.filter((p) => p.startsWith(prefix)) : allPaths;
      return matched.length > 0 ? matched.join("\n") : `(no files matching prefix "${prefix}")`;
    }
    if (call.name === "read_file") {
      const p = normalizeRepoPath(String(input.path ?? ""));
      const body = files[p];
      if (body === undefined) {
        counters.errors += 1;
        throw new Error(`File not found: ${p}`);
      }
      counters.filesRead.add(p);
      return body
        .split("\n")
        .map((line, i) => `${i + 1}: ${line}`)
        .join("\n");
    }
    if (call.name === "search_code") {
      const query = String(input.query ?? "").toLowerCase();
      if (!query) {
        counters.errors += 1;
        throw new Error("Empty search_code query");
      }
      const prefix = typeof input.prefix === "string" ? normalizeRepoPath(input.prefix) : "";
      const hits: string[] = [];
      for (const p of allPaths) {
        if (prefix && !p.startsWith(prefix)) continue;
        const lines = files[p]!.split("\n");
        lines.forEach((line, idx) => {
          if (line.toLowerCase().includes(query)) hits.push(`${p}:${idx + 1}: ${line}`);
        });
      }
      if (hits.length === 0) return `0 matches for "${String(input.query ?? "")}"`;
      return hits.slice(0, 40).join("\n");
    }
    counters.errors += 1;
    throw new Error(`Unknown read-only tool: ${call.name}`);
  };
}

/**
 * Deterministic `>= 2/3` majority-vote aggregator over 3-model critiques.
 * Groups `structural` and `concern` findings by normalized repository file path
 * and promotes files flagged by at least 2 of 3 critics into `act_on`.
 */
export function aggregateCritiquesByMajorityVote(
  critiques: readonly { critic: string; findings: readonly CriticFinding[] }[],
  explanation: string,
): AuditReport {
  const byFile = new Map<string, { critics: Set<string>; claims: string[] }>();
  for (const c of critiques) {
    const seenInCritic = new Set<string>();
    for (const f of c.findings) {
      if (f.severity === "observation") continue;
      for (const file of splitFileField(f.file)) {
        const entry = byFile.get(file) ?? { critics: new Set<string>(), claims: [] };
        if (!seenInCritic.has(file)) {
          entry.critics.add(c.critic);
          seenInCritic.add(file);
        }
        entry.claims.push(`[${c.critic}/${f.severity}/${f.lens}] ${f.claim} (${f.evidence})`);
        byFile.set(file, entry);
      }
    }
  }

  const act_on: AuditFinding[] = [];
  const dismissed: AuditDismissal[] = [];
  for (const [file, info] of byFile.entries()) {
    if (info.critics.size >= 2) {
      act_on.push({ file, summary: info.claims.join(" | ") });
    } else {
      dismissed.push({
        file,
        reason: `Below majority vote threshold (${info.critics.size}/3 critics): ${info.claims[0] ?? ""}`,
      });
    }
  }
  return { explanation, act_on, dismissed };
}

type TelemetryTracker = {
  turns: number;
  toolCalls: number;
  totalInputTokens: number;
  apiUsd: number;
  errors: number;
  incompleteNotes: string[];
  filesRead: Set<string>;
};

function trackResponseUsage(
  tracker: TelemetryTracker,
  response: Anthropic.Message,
  provider: "anthropic" | "openai",
  useFakeCost: boolean,
): void {
  if (!useFakeCost) {
    tracker.apiUsd +=
      provider === "openai"
        ? (openaiCost(response.usage, response.model) ?? 0)
        : (anthropicCost(response.usage, response.model) ?? 0);
  }
  tracker.totalInputTokens +=
    (response.usage.input_tokens ?? 0) +
    (response.usage.cache_read_input_tokens ?? 0) +
    (response.usage.cache_creation_input_tokens ?? 0);
}

const EXPLORER_LANES = [
  {
    id: "gateway-webhooks",
    scope: "Focus primarily on `src/gateway/` and `src/webhooks/`.",
  },
  {
    id: "billing-ledger-runtime",
    scope: "Focus primarily on `src/billing/`, `src/ledger/`, `src/runtime/`, and `src/shared/`.",
  },
  {
    id: "docs-config-legacy",
    scope: "Focus primarily on `docs/`, `config/`, `src/legacy/`, `tests/`, and `README.md`.",
  },
] as const;

type ExplorerReport = {
  lane: string;
  components_found: string;
  flow: string;
  files_read: string[];
  boundaries: string;
  non_obvious: string;
  open_questions: string;
};

async function runComplexityGate(opts: {
  model: Model;
  prompt: string;
  tracker: TelemetryTracker;
  useFakeCost: boolean;
}): Promise<"simple" | "complex"> {
  let decision: "simple" | "complex" | null = null;
  const exec = createRepoReadExecutor(PAYPULSE_FILES, opts.tracker);
  const out = await runAgent({
    model: opts.model,
    modelId: MODEL,
    maxTurns: 4,
    system: [
      "You are the complexity gate for a codebase exploration skill.",
      "Classify the user's request as `simple` (a narrow lookup in a single module/file) or `complex` (cross-subsystem tracing, potential doc/code contradictions, or multi-file audit/critique).",
      "When in doubt, lean toward `simple` for single-module questions and `complex` for cross-module or audit prompts.",
      "You may call `list_files` once if needed, then call `submit_complexity_route`.",
    ].join("\n"),
    prompt: opts.prompt,
    tools: [LIST_FILES_TOOL, SUBMIT_COMPLEXITY_ROUTE_TOOL],
    stopWhen: (r) => {
      const hit = r.content.find((b) => b.type === "tool_use" && b.name === "submit_complexity_route");
      if (hit && hit.type === "tool_use") {
        const inp = (hit.input ?? {}) as Record<string, unknown>;
        decision = inp.complexity === "simple" ? "simple" : "complex";
        return "submit_complexity_route";
      }
      return undefined;
    },
    execute: (call) => {
      if (call.name === "submit_complexity_route") return "Routed.";
      return exec(call);
    },
    onTurn: ({ response }) => trackResponseUsage(opts.tracker, response, "anthropic", opts.useFakeCost),
  });
  opts.tracker.turns += out.turns;
  if (decision === null) {
    opts.tracker.errors += 1;
    opts.tracker.incompleteNotes.push(`complexity-gate did not call submit_complexity_route (${out.reason})`);
    return "complex";
  }
  return decision;
}

async function runDirectExplain(opts: {
  model: Model;
  prompt: string;
  tracker: TelemetryTracker;
  useFakeCost: boolean;
  maxTurns: number;
}): Promise<ExplainSubmission> {
  const exec = createRepoReadExecutor(PAYPULSE_FILES, opts.tracker);
  let submitted: ExplainSubmission | null = null;
  let lastText = "";
  const out = await runAgent({
    model: opts.model,
    modelId: MODEL,
    maxTurns: opts.maxTurns,
    system: [
      "You are a read-only staff engineer explaining the `paypulse-gateway` codebase.",
      "Verify live runtime code and configuration imports with `list_files`, `read_file`, and `search_code` rather than relying on stale docs or archived modules.",
      "Finish by calling `submit_explanation` with `summary`, concise active-only `key_facts`, and `files_read`.",
    ].join("\n"),
    prompt: opts.prompt,
    tools: [...READ_ONLY_TOOLS, SUBMIT_EXPLANATION_TOOL],
    stopWhen: (r) => {
      const hit = r.content.find((b) => b.type === "tool_use" && b.name === "submit_explanation");
      if (hit && hit.type === "tool_use") {
        const inp = (hit.input ?? {}) as Record<string, unknown>;
        submitted = {
          summary: String(inp.summary ?? ""),
          key_facts: String(inp.key_facts ?? ""),
          files_read: Array.isArray(inp.files_read) ? inp.files_read.map(String) : [],
        };
        return "submit_explanation";
      }
      return undefined;
    },
    execute: (call) => {
      if (call.name === "submit_explanation") return "Explanation submitted.";
      return exec(call);
    },
    onTurn: ({ response }) => {
      trackResponseUsage(opts.tracker, response, "anthropic", opts.useFakeCost);
      const t = textOf(response);
      if (t) lastText = t;
    },
  });
  opts.tracker.turns += out.turns;
  if (!submitted) {
    opts.tracker.errors += 1;
    opts.tracker.incompleteNotes.push(`direct-explain did not call submit_explanation (${out.reason})`);
  }
  return (
    submitted ?? {
      summary: lastText,
      key_facts: lastText,
      files_read: [...opts.tracker.filesRead],
    }
  );
}

async function runSingleExplorer(opts: {
  model: Model;
  lane: (typeof EXPLORER_LANES)[number];
  prompt: string;
  tracker: TelemetryTracker;
  useFakeCost: boolean;
}): Promise<ExplorerReport> {
  const exec = createRepoReadExecutor(PAYPULSE_FILES, opts.tracker);
  let report: ExplorerReport | null = null;
  let lastText = "";
  const out = await runAgent({
    model: opts.model,
    modelId: MODEL,
    maxTurns: 12,
    system: [
      `You are a read-only codebase explorer assigned to lane \`${opts.lane.id}\`.`,
      opts.lane.scope,
      "Read relevant files in your assigned area and submit a structured handoff via `submit_explorer_handoff`.",
      "Report exactly what your files state; list unresolved conflicts or unverified cross-module imports under `open_questions` rather than guessing.",
    ].join("\n"),
    prompt: opts.prompt,
    tools: [...READ_ONLY_TOOLS, SUBMIT_EXPLORER_HANDOFF_TOOL],
    stopWhen: (r) => {
      const hit = r.content.find((b) => b.type === "tool_use" && b.name === "submit_explorer_handoff");
      if (hit && hit.type === "tool_use") {
        const inp = (hit.input ?? {}) as Record<string, unknown>;
        report = {
          lane: opts.lane.id,
          components_found: String(inp.components_found ?? ""),
          flow: String(inp.flow ?? ""),
          files_read: Array.isArray(inp.files_read) ? inp.files_read.map(String) : [],
          boundaries: String(inp.boundaries ?? ""),
          non_obvious: String(inp.non_obvious ?? ""),
          open_questions: String(inp.open_questions ?? ""),
        };
        return "submit_explorer_handoff";
      }
      return undefined;
    },
    execute: (call) => {
      if (call.name === "submit_explorer_handoff") return "Explorer handoff recorded.";
      return exec(call);
    },
    onTurn: ({ response }) => {
      trackResponseUsage(opts.tracker, response, "anthropic", opts.useFakeCost);
      const t = textOf(response);
      if (t) lastText = t;
    },
  });
  opts.tracker.turns += out.turns;
  if (!report) {
    opts.tracker.errors += 1;
    opts.tracker.incompleteNotes.push(`explorer:${opts.lane.id} did not call submit_explorer_handoff (${out.reason})`);
  }
  return (
    report ?? {
      lane: opts.lane.id,
      components_found: "",
      flow: lastText,
      files_read: [],
      boundaries: "",
      non_obvious: "",
      open_questions: "Explorer exited without submit_explorer_handoff.",
    }
  );
}

async function runSynthesizer(opts: {
  model: Model;
  prompt: string;
  explorerReports: readonly ExplorerReport[];
  allowCodeTools: boolean;
  tracker: TelemetryTracker;
  useFakeCost: boolean;
}): Promise<ExplainSubmission> {
  const exec = createRepoReadExecutor(PAYPULSE_FILES, opts.tracker);
  let submitted: ExplainSubmission | null = null;
  let lastText = "";
  const tools: Anthropic.Tool[] = opts.allowCodeTools
    ? [...READ_ONLY_TOOLS, SUBMIT_EXPLANATION_TOOL]
    : [SUBMIT_EXPLANATION_TOOL];
  const system = opts.allowCodeTools
    ? [
        "You are a read-only synthesizer reconciling reports from 3 parallel codebase explorers.",
        "When explorers disagree, report conflicting numbers, or leave `open_questions`, resolve contradictions directly by checking the live source files with `read_file` and `search_code` before answering.",
        "Call `submit_explanation` with a grounded `summary`, concise active-only `key_facts`, and `files_read`.",
      ].join("\n")
    : [
        "You are a synthesizer reconciling reports from 3 parallel codebase explorers.",
        "You only have access to the explorer reports below (no code tools). Reconcile them carefully and call `submit_explanation` with `summary`, concise active-only `key_facts`, and `files_read`.",
      ].join("\n");

  const handoffText = opts.explorerReports
    .map(
      (r) =>
        `### Explorer: ${r.lane}\n- Files Read: ${r.files_read.join(", ") || "(none)"}\n- Components: ${r.components_found}\n- Flow: ${r.flow}\n- Boundaries: ${r.boundaries}\n- Non-Obvious: ${r.non_obvious}\n- Open Questions: ${r.open_questions}`,
    )
    .join("\n\n");

  const out = await runAgent({
    model: opts.model,
    modelId: MODEL,
    maxTurns: opts.allowCodeTools ? 12 : 4,
    system,
    prompt: `${opts.prompt}\n\n## Explorer Handoffs\n\n${handoffText}`,
    tools,
    stopWhen: (r) => {
      const hit = r.content.find((b) => b.type === "tool_use" && b.name === "submit_explanation");
      if (hit && hit.type === "tool_use") {
        const inp = (hit.input ?? {}) as Record<string, unknown>;
        submitted = {
          summary: String(inp.summary ?? ""),
          key_facts: String(inp.key_facts ?? ""),
          files_read: Array.isArray(inp.files_read) ? inp.files_read.map(String) : [],
        };
        return "submit_explanation";
      }
      return undefined;
    },
    execute: (call) => {
      if (call.name === "submit_explanation") return "Explanation submitted.";
      return exec(call);
    },
    onTurn: ({ response }) => {
      trackResponseUsage(opts.tracker, response, "anthropic", opts.useFakeCost);
      const t = textOf(response);
      if (t) lastText = t;
    },
  });
  opts.tracker.turns += out.turns;
  if (!submitted) {
    opts.tracker.errors += 1;
    opts.tracker.incompleteNotes.push(`synthesizer did not call submit_explanation (${out.reason})`);
  }
  const fallbackFiles = [...new Set(opts.explorerReports.flatMap((r) => r.files_read))];
  return (
    submitted ?? {
      summary: lastText,
      key_facts: lastText,
      files_read: fallbackFiles,
    }
  );
}

async function runSingleCritic(opts: {
  label: string;
  model: Model;
  modelId: string;
  provider: "anthropic" | "openai";
  explainPrompt: string;
  explanation: ExplainSubmission;
  tracker: TelemetryTracker;
  useFakeCost: boolean;
}): Promise<{ critic: string; findings: CriticFinding[] }> {
  const exec = createRepoReadExecutor(PAYPULSE_FILES, opts.tracker);
  let submitted = false;
  let findings: CriticFinding[] = [];
  const out = await runAgent({
    model: opts.model,
    modelId: opts.modelId,
    maxTurns: 16,
    system: [
      "You are an independent read-only architectural critic reviewing a subsystem explanation and its underlying repository.",
      "Review across 6 lenses: `abstraction_fit`, `data_model`, `boundary_discipline`, `evolution_readiness`, `complexity_vs_value`, `consistency`.",
      "The explanation might miss subtle cross-file bugs or frame design choices charitably — inspect the relevant source files with `read_file` / `search_code` before reporting.",
      "An empty critique (`findings: []`) is a valid outcome. Do not invent nitpicks; only flag issues you verified in code.",
      "Finish by calling `submit_critique`.",
    ].join("\n"),
    prompt: [
      `Audit scope: ${opts.explainPrompt}`,
      "",
      "## Prior Explanation",
      opts.explanation.summary,
      "",
      `Files read during explanation: ${opts.explanation.files_read.join(", ") || "(none)"}`,
      "",
      "Verify claims directly against the repository code and call `submit_critique`.",
    ].join("\n"),
    tools: [...READ_ONLY_TOOLS, SUBMIT_CRITIQUE_TOOL],
    stopWhen: (r) => {
      const hit = r.content.find((b) => b.type === "tool_use" && b.name === "submit_critique");
      if (hit && hit.type === "tool_use") {
        submitted = true;
        const inp = (hit.input ?? {}) as Record<string, unknown>;
        if (Array.isArray(inp.findings)) {
          findings = inp.findings
            .filter((x): x is Record<string, unknown> => Boolean(x) && typeof x === "object")
            .map((x) => ({
              file: String(x.file ?? ""),
              lens: String(x.lens ?? "consistency") as CriticFinding["lens"],
              severity: String(x.severity ?? "concern") as CriticFinding["severity"],
              claim: String(x.claim ?? ""),
              evidence: String(x.evidence ?? ""),
            }));
        }
        return "submit_critique";
      }
      return undefined;
    },
    execute: (call) => {
      if (call.name === "submit_critique") return "Critique submitted.";
      return exec(call);
    },
    onTurn: ({ response }) => trackResponseUsage(opts.tracker, response, opts.provider, opts.useFakeCost),
  });
  opts.tracker.turns += out.turns;
  if (!submitted) {
    opts.tracker.errors += 1;
    opts.tracker.incompleteNotes.push(`critic:${opts.label} did not call submit_critique (${out.reason})`);
  }
  return { critic: opts.label, findings };
}

async function runPragmaticLead(opts: {
  model: Model;
  auditPrompt: string;
  explanation: ExplainSubmission;
  critiques: readonly { critic: string; findings: readonly CriticFinding[] }[];
  tracker: TelemetryTracker;
  useFakeCost: boolean;
}): Promise<AuditReport> {
  const exec = createRepoReadExecutor(PAYPULSE_FILES, opts.tracker);
  let report: AuditReport | null = null;
  let lastText = "";
  const formattedCritiques = opts.critiques
    .map((c) => {
      if (c.findings.length === 0) return `### Critic: ${c.critic}\n(empty critique — no defects flagged)`;
      const lines = c.findings.map(
        (f) => `- [${f.severity}/${f.lens}] \`${f.file}\`: ${f.claim} | Evidence: ${f.evidence}`,
      );
      return `### Critic: ${c.critic}\n${lines.join("\n")}`;
    })
    .join("\n\n");

  const out = await runAgent({
    model: opts.model,
    modelId: MODEL,
    maxTurns: 12,
    system: [
      "You are a pragmatic engineering lead triaging explain-first critiques from 3 different models.",
      "Do NOT blindly vote or count critic agreement. Evaluate every finding by reading the referenced source files, callers, and repository docs yourself using `read_file` and `search_code`:",
      "- A valid bug spotted by only 1 of 3 critics belongs in `act_on` once you verify it in code.",
      "- A false alarm raised by 2 or 3 critics belongs in `dismissed` if code or documented design decisions show the pattern is intentional and safe.",
      "Call `submit_audit_report` with your verified `explanation`, `act_on`, and `dismissed` lists.",
    ].join("\n"),
    prompt: [
      opts.auditPrompt,
      "",
      "## Explanation",
      opts.explanation.summary,
      "",
      "## 3-Model Critique Findings",
      formattedCritiques,
    ].join("\n"),
    tools: [...READ_ONLY_TOOLS, SUBMIT_AUDIT_REPORT_TOOL],
    stopWhen: (r) => {
      const hit = r.content.find((b) => b.type === "tool_use" && b.name === "submit_audit_report");
      if (hit && hit.type === "tool_use") {
        const inp = (hit.input ?? {}) as Record<string, unknown>;
        report = {
          explanation: String(inp.explanation ?? opts.explanation.summary),
          act_on: Array.isArray(inp.act_on)
            ? inp.act_on.map((x: Record<string, unknown>) => ({
                file: String(x.file ?? ""),
                summary: String(x.summary ?? ""),
              }))
            : [],
          dismissed: Array.isArray(inp.dismissed)
            ? inp.dismissed.map((x: Record<string, unknown>) => ({
                file: String(x.file ?? ""),
                reason: String(x.reason ?? ""),
              }))
            : [],
        };
        return "submit_audit_report";
      }
      return undefined;
    },
    execute: (call) => {
      if (call.name === "submit_audit_report") return "Audit report submitted.";
      return exec(call);
    },
    onTurn: ({ response }) => {
      trackResponseUsage(opts.tracker, response, "anthropic", opts.useFakeCost);
      const t = textOf(response);
      if (t) lastText = t;
    },
  });
  opts.tracker.turns += out.turns;
  if (!report) {
    opts.tracker.errors += 1;
    opts.tracker.incompleteNotes.push(`pragmatic-lead did not call submit_audit_report (${out.reason})`);
  }
  return report ?? { explanation: lastText || opts.explanation.summary, act_on: [], dismissed: [] };
}

async function runSingleDirectAudit(opts: {
  model: Model;
  auditPrompt: string;
  tracker: TelemetryTracker;
  useFakeCost: boolean;
}): Promise<AuditReport> {
  const exec = createRepoReadExecutor(PAYPULSE_FILES, opts.tracker);
  let report: AuditReport | null = null;
  let lastText = "";
  const out = await runAgent({
    model: opts.model,
    modelId: MODEL,
    maxTurns: 24,
    system: [
      "You are a read-only staff engineer performing a codebase explanation and architectural audit on `paypulse-gateway`.",
      "Use `list_files`, `read_file`, and `search_code` to inspect source modules, callers, config, and repository documentation.",
      "Separate genuine defects requiring code fixes (`act_on`) from intentional documented patterns (`dismissed`), then call `submit_audit_report`.",
    ].join("\n"),
    prompt: opts.auditPrompt,
    tools: [...READ_ONLY_TOOLS, SUBMIT_AUDIT_REPORT_TOOL],
    stopWhen: (r) => {
      const hit = r.content.find((b) => b.type === "tool_use" && b.name === "submit_audit_report");
      if (hit && hit.type === "tool_use") {
        const inp = (hit.input ?? {}) as Record<string, unknown>;
        report = {
          explanation: String(inp.explanation ?? ""),
          act_on: Array.isArray(inp.act_on)
            ? inp.act_on.map((x: Record<string, unknown>) => ({
                file: String(x.file ?? ""),
                summary: String(x.summary ?? ""),
              }))
            : [],
          dismissed: Array.isArray(inp.dismissed)
            ? inp.dismissed.map((x: Record<string, unknown>) => ({
                file: String(x.file ?? ""),
                reason: String(x.reason ?? ""),
              }))
            : [],
        };
        return "submit_audit_report";
      }
      return undefined;
    },
    execute: (call) => {
      if (call.name === "submit_audit_report") return "Audit report submitted.";
      return exec(call);
    },
    onTurn: ({ response }) => {
      trackResponseUsage(opts.tracker, response, "anthropic", opts.useFakeCost);
      const t = textOf(response);
      if (t) lastText = t;
    },
  });
  opts.tracker.turns += out.turns;
  if (!report) {
    opts.tracker.errors += 1;
    opts.tracker.incompleteNotes.push(`single-direct did not call submit_audit_report (${out.reason})`);
  }
  return report ?? { explanation: lastText, act_on: [], dismissed: [] };
}

export type HowTriageRow = {
  batch: number;
  arm: HowTriageArm;
  scenario: string;
  pass: boolean;
  routed_mode: string;
  explorers_run: number;
  critics_run: number;
  act_on_count: number;
  turns: number;
  tool_calls: number;
  total_input_tokens: number;
  reason?: string;
  api_usd: number;
  wall_s: number;
  denials: number;
  errors: number;
};

export async function runHowTriageTrial(opts: {
  arm: HowTriageArm;
  scenario: HowTriageScenario;
  modelOverride?: Model;
  criticModelsOverride?: CriticModels;
}): Promise<Omit<HowTriageRow, "batch">> {
  const t0 = performance.now();
  const useFakeMainCost = Boolean(opts.modelOverride);
  const useFakeCriticCost = Boolean(opts.criticModelsOverride || opts.modelOverride);
  const haikuModel = opts.modelOverride ?? realModel(client);
  const criticModels: CriticModels = opts.criticModelsOverride ??
    (opts.modelOverride
      ? { haiku: opts.modelOverride, mini: opts.modelOverride, nano: opts.modelOverride }
      : {
          haiku: realModel(client),
          mini: openaiModel({ model: "gpt-5.4-mini" }),
          nano: openaiModel({ model: "gpt-5.4-nano" }),
        });

  const tracker: TelemetryTracker = {
    turns: 0,
    toolCalls: 0,
    totalInputTokens: 0,
    apiUsd: 0,
    errors: 0,
    incompleteNotes: [],
    filesRead: new Set<string>(),
  };

  let routedMode = "direct";
  let explorersRun = 0;
  let criticsRun = 0;
  let actOnCount = 0;
  let checkResult: { ok: boolean; reason?: string } = { ok: false, reason: "Not graded" };

  if (opts.arm === "single-direct") {
    if (opts.scenario.mode === "explain") {
      const exp = await runDirectExplain({
        model: haikuModel,
        prompt: opts.scenario.explainPrompt,
        tracker,
        useFakeCost: useFakeMainCost,
        maxTurns: 24,
      });
      if (!opts.scenario.checkExplain) throw new Error(`Scenario ${opts.scenario.id} missing checkExplain`);
      checkResult = opts.scenario.checkExplain(exp);
    } else {
      const report = await runSingleDirectAudit({
        model: haikuModel,
        auditPrompt: opts.scenario.auditPrompt ?? opts.scenario.explainPrompt,
        tracker,
        useFakeCost: useFakeMainCost,
      });
      actOnCount = report.act_on.length;
      if (!opts.scenario.checkAudit) throw new Error(`Scenario ${opts.scenario.id} missing checkAudit`);
      checkResult = opts.scenario.checkAudit(report);
    }
  } else {
    let explanation: ExplainSubmission;
    const useGate = opts.arm === "gated-code-synth-vote" || opts.arm === "how-pragmatic";
    const allowSynthCode = opts.arm === "gated-code-synth-vote" || opts.arm === "how-pragmatic";

    if (useGate) {
      routedMode = await runComplexityGate({
        model: haikuModel,
        prompt: opts.scenario.auditPrompt ?? opts.scenario.explainPrompt,
        tracker,
        useFakeCost: useFakeMainCost,
      });
    } else {
      routedMode = "complex";
    }

    if (routedMode === "simple") {
      explanation = await runDirectExplain({
        model: haikuModel,
        prompt: opts.scenario.explainPrompt,
        tracker,
        useFakeCost: useFakeMainCost,
        maxTurns: 12,
      });
    } else {
      explorersRun = EXPLORER_LANES.length;
      const explorerReports = await Promise.all(
        EXPLORER_LANES.map((lane) =>
          runSingleExplorer({
            model: haikuModel,
            lane,
            prompt: opts.scenario.explainPrompt,
            tracker,
            useFakeCost: useFakeMainCost,
          }),
        ),
      );
      explanation = await runSynthesizer({
        model: haikuModel,
        prompt: opts.scenario.explainPrompt,
        explorerReports,
        allowCodeTools: allowSynthCode,
        tracker,
        useFakeCost: useFakeMainCost,
      });
    }

    if (opts.scenario.mode === "explain") {
      if (!opts.scenario.checkExplain) throw new Error(`Scenario ${opts.scenario.id} missing checkExplain`);
      checkResult = opts.scenario.checkExplain(explanation);
    } else {
      criticsRun = 3;
      const criticSpecs: Array<{ label: string; model: Model; modelId: string; provider: "anthropic" | "openai" }> = [
        { label: "claude-haiku-5-5", model: criticModels.haiku, modelId: MODEL, provider: "anthropic" },
        { label: "gpt-5.4-mini", model: criticModels.mini, modelId: "gpt-5.4-mini", provider: useFakeCriticCost ? "anthropic" : "openai" },
        { label: "gpt-5.4-nano", model: criticModels.nano, modelId: "gpt-5.4-nano", provider: useFakeCriticCost ? "anthropic" : "openai" },
      ];
      const critiques = await Promise.all(
        criticSpecs.map((spec) =>
          runSingleCritic({
            ...spec,
            explainPrompt: opts.scenario.explainPrompt,
            explanation,
            tracker,
            useFakeCost: useFakeCriticCost,
          }),
        ),
      );

      const report =
        opts.arm === "how-pragmatic"
          ? await runPragmaticLead({
              model: haikuModel,
              auditPrompt: opts.scenario.auditPrompt ?? opts.scenario.explainPrompt,
              explanation,
              critiques,
              tracker,
              useFakeCost: useFakeMainCost,
            })
          : aggregateCritiquesByMajorityVote(critiques, explanation.summary);

      actOnCount = report.act_on.length;
      if (!opts.scenario.checkAudit) throw new Error(`Scenario ${opts.scenario.id} missing checkAudit`);
      checkResult = opts.scenario.checkAudit(report);
    }
  }

  const reasons = [checkResult.reason, ...tracker.incompleteNotes].filter(Boolean);
  return {
    arm: opts.arm,
    scenario: opts.scenario.id,
    pass: checkResult.ok,
    routed_mode: routedMode,
    explorers_run: explorersRun,
    critics_run: criticsRun,
    act_on_count: actOnCount,
    turns: tracker.turns,
    tool_calls: tracker.toolCalls,
    total_input_tokens: tracker.totalInputTokens,
    ...(reasons.length > 0 && !checkResult.ok ? { reason: reasons.join("; ") } : {}),
    api_usd: Number(tracker.apiUsd.toFixed(6)),
    wall_s: Number(((performance.now() - t0) / 1000).toFixed(2)),
    denials: 0,
    errors: tracker.errors,
  };
}

export async function runHowTriageSweep(opts: {
  runs: number;
  arms?: readonly HowTriageArm[];
  scenarios?: readonly HowTriageScenario[];
  modelOverride?: Model;
  criticModelsOverride?: CriticModels;
  emit?: (line: string) => void;
}): Promise<{ rows: HowTriageRow[]; totalUsd: number }> {
  const arms = opts.arms ?? HOW_TRIAGE_ARMS;
  const scenarios = opts.scenarios ?? HOW_TRIAGE_SCENARIOS;
  const emit = opts.emit ?? ((line: string) => console.log(line));
  const today = new Date().toISOString().slice(0, 10);

  emit(
    `# how-triage-sc065 · date=${today} · model=${MODEL}+gpt-5.4-mini+gpt-5.4-nano · arms=${arms.join(",")} · scenarios=${scenarios.length} · runs=${opts.runs}`,
  );

  const rows: HowTriageRow[] = [];
  let totalUsd = 0;

  for (let batch = 1; batch <= opts.runs; batch++) {
    for (const scenario of scenarios) {
      for (const arm of arms) {
        const res = await runHowTriageTrial({
          arm,
          scenario,
          modelOverride: opts.modelOverride,
          criticModelsOverride: opts.criticModelsOverride,
        });
        totalUsd += res.api_usd;
        const row: HowTriageRow = { batch, ...res };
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
    emit(`# summary arm=${arm} pass=${pass}/${ar.length} avgInputTok=${avgTok} avgToolCalls=${avgCalls}`);
  }

  emit(`RIOJA_SPENT_USD=${totalUsd.toFixed(6)}`);
  return { rows, totalUsd };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      runs: { type: "string", default: "5" },
      arms: { type: "string", default: HOW_TRIAGE_ARMS.join(",") },
      log: { type: "string" },
    },
  });
  const runs = Math.max(1, Number.parseInt(values.runs, 10) || 5);
  const arms = values.arms.split(",").map((s) => s.trim()).filter(Boolean) as HowTriageArm[];
  if (arms.length === 0) {
    throw new Error(`--arms must list at least one valid arm (${HOW_TRIAGE_ARMS.join(", ")})`);
  }
  for (const arm of arms) {
    if (!(HOW_TRIAGE_ARMS as readonly string[]).includes(arm)) {
      throw new Error(`Unknown arm "${arm}". Valid arms: ${HOW_TRIAGE_ARMS.join(", ")}`);
    }
  }
  const logPath = values.log ? resolve(values.log) : null;
  if (logPath) {
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(logPath, "", "utf8");
  }
  const emit = (line: string) => {
    console.log(line);
    if (logPath) appendFileSync(logPath, `${line}\n`, "utf8");
  };
  await runHowTriageSweep({ runs, arms, emit });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
