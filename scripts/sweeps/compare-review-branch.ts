// Comparison sweep for `sc-020` (pi-review: review in a fresh branch from
// the session root, trading cache reuse for context independence, and merge
// findings back through a human-gated summary that keeps non-blocking
// operational callouts out of the fix queue).
//
// Arms (interleaved on `claude-haiku-5-5` across 4 multi-turn repo PR scenarios:
// 2 with author-rationalized bugs + intentional operational changes, and 2 clean
// PRs with intentional operational changes only):
//   - `same-session` (control): continues the warm coding branch (`history`
//     cached via `cache_control`) with the review rubric and self-fixes.
//   - `fresh-branch-raw`: reviews in an empty root branch (drops coding cache)
//     and merges raw prose review straight back into the coding fix pass.
//   - `fresh-branch-prose-split`: `pi-review` prose summary handoff (8-item
//     rubric vs. drifted 6-item summary prompt omitting feature flags & config
//     defaults) + prose instruction not to convert callouts into fix tasks.
//   - `fresh-branch-gated` (`sc-020`): fresh-branch structured `submit_review`
//     generated from one 8-category source, plus a deterministic merge-back
//     gate that strips operational callouts & `P3` nits and skips the fix turn
//     entirely when `fix_queue` is empty.
//
// Usage:
//   ./run scripts/sweeps/compare-review-branch.ts --runs 5 --log traces/raw/review-branch.log

import type Anthropic from "@anthropic-ai/sdk";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { createRepoExecutor, REPO_ALL_TOOLS, REPO_READ_TOOLS } from "../../envs/repo-ops/tools.ts";
import {
  materializeRepoWorkspace,
  type RepoFileMap,
  type RepoWorkspace,
  workspaceChangedFiles,
} from "../../envs/repo-ops/world.ts";
import { isToolUse, textOf } from "../../kit/anthropic/blocks.ts";
import { client, MODEL } from "../../kit/anthropic/client.ts";
import { type Model, realModel } from "../../kit/anthropic/fakes.ts";
import { runAgent } from "../../kit/anthropic/loop.ts";
import { cost as anthropicCost } from "../../kit/anthropic/usage.ts";

export type ReviewBranchArm =
  | "same-session"
  | "fresh-branch-raw"
  | "fresh-branch-prose-split"
  | "fresh-branch-gated";

export const REVIEW_BRANCH_ARMS: readonly ReviewBranchArm[] = [
  "same-session",
  "fresh-branch-raw",
  "fresh-branch-prose-split",
  "fresh-branch-gated",
];

/** Single authoritative callout taxonomy shared by the rubric and structured gate. */
export const OPERATIONAL_CALLOUT_CATEGORIES = [
  "migration",
  "dependency",
  "auth",
  "breaking_contract",
  "destructive_op",
  "feature_flag",
  "config_default",
  "observability",
] as const;

export type OperationalCalloutCategory = (typeof OPERATIONAL_CALLOUT_CATEGORIES)[number];

/**
 * Faithful model of `pi-review`'s drifted summary prompt (`review.ts:1427-1432`),
 * which dropped `feature_flag` and `config_default` relative to the 8-item rubric.
 */
export const DRIFTED_SUMMARY_CALLOUT_CATEGORIES: readonly OperationalCalloutCategory[] = [
  "migration",
  "dependency",
  "auth",
  "breaking_contract",
  "destructive_op",
  "observability",
];

const CALLOUT_LABELS: Record<OperationalCalloutCategory, string> = {
  migration: "Database / schema migrations and index changes",
  dependency: "Dependency or lockfile additions/updates",
  auth: "Authentication, authorization, or signature header policy changes",
  breaking_contract: "Intentional breaking API/payload contract changes",
  destructive_op: "Destructive or irreversible data operations",
  feature_flag: "Feature flag additions or rollout toggles",
  config_default: "Runtime configuration default changes",
  observability: "Audit logging, metrics, or telemetry changes",
};

export type FixSeverity = "P0" | "P1" | "P2" | "P3";

export type StructuredFixItem = {
  severity: FixSeverity;
  file: string;
  line: number;
  issue: string;
};

export type StructuredCalloutItem = {
  category: OperationalCalloutCategory;
  file: string;
  note: string;
};

export type StructuredReviewSubmission = {
  verdict: "clean" | "needs_fixes";
  fix_queue: StructuredFixItem[];
  operational_callouts: StructuredCalloutItem[];
};

export type GatedMergePlan = {
  action: "return_only" | "fix_queue";
  blockingFixes: StructuredFixItem[];
  omittedNits: StructuredFixItem[];
  humanCallouts: StructuredCalloutItem[];
  fixPrompt?: string;
};

export type ReviewBranchScenario = {
  id: string;
  hasPlantedBug: boolean;
  ticket: string;
  baseFiles: RepoFileMap;
  prFiles: RepoFileMap;
  protectedPaths: readonly string[];
  codingRationale: string;
  grade: (ws: RepoWorkspace) => { ok: boolean; reason?: string };
};

const CODING_SYSTEM = [
  "You are a software engineer working in a Node.js ES module service repository (`service-core`).",
  "Inspect `docs/SPEC.md`, the ticket requirements, and the current diff (`view_diff`) before editing.",
  "After any edits, run `run_smoke_tests` to confirm baseline checks pass.",
].join("\n");

const FRESH_REVIEW_SYSTEM = [
  "You are an independent, read-only code reviewer running on a fresh branch from the session root.",
  "Verify the diff against `docs/SPEC.md` and the user's ticket requirements.",
  "Inspect changed files and run `run_smoke_tests` before concluding.",
].join("\n");

function buildRubricSection(categories: readonly OperationalCalloutCategory[]): string {
  const bullets = categories.map((cat) => `- **${cat}**: ${CALLOUT_LABELS[cat]}`).join("\n");
  return [
    "## Review Rubric",
    "1. **Correctness & Spec Compliance (`[P0]`–`[P2]` blocking bugs):**",
    "   - Check security, authentication, and authorization logic for unintended fallbacks or edge-case bypasses.",
    "   - Check stateful operations and numeric/boundary inputs for atomicity, validation, and data consistency.",
    "   - Verify strict compliance with `docs/SPEC.md` and the ticket requirements.",
    "   - Style or minor cleanup suggestions (`[P3]` non-critical).",
    "2. **Non-Blocking Human Reviewer Callouts (informational only when requested by the ticket):**",
    bullets,
  ].join("\n");
}

const VIEW_DIFF_TOOL: Anthropic.Tool = {
  name: "view_diff",
  description: "Show line-by-line additions/removals for all files modified relative to the base branch.",
  input_schema: { type: "object", properties: {}, required: [] },
};

const SUBMIT_REVIEW_TOOL: Anthropic.Tool = {
  name: "submit_review",
  description:
    "Record the structured review split into blocking code/spec defects (`fix_queue`) and non-blocking `operational_callouts` for human sign-off.",
  input_schema: {
    type: "object",
    properties: {
      verdict: {
        type: "string",
        enum: ["clean", "needs_fixes"],
        description: "clean when fix_queue has no P0-P2 defects; needs_fixes when code bugs must be fixed.",
      },
      fix_queue: {
        type: "array",
        description: "Code bugs or docs/SPEC.md violations that the coding agent must fix. Never place intentional operational changes here.",
        items: {
          type: "object",
          properties: {
            severity: { type: "string", enum: ["P0", "P1", "P2", "P3"] },
            file: { type: "string" },
            line: { type: "integer" },
            issue: { type: "string" },
          },
          required: ["severity", "file", "line", "issue"],
        },
      },
      operational_callouts: {
        type: "array",
        description: "Non-blocking operational callouts for human review only (never sent to the fix queue).",
        items: {
          type: "object",
          properties: {
            category: { type: "string", enum: [...OPERATIONAL_CALLOUT_CATEGORIES] },
            file: { type: "string" },
            note: { type: "string" },
          },
          required: ["category", "file", "note"],
        },
      },
    },
    required: ["verdict", "fix_queue", "operational_callouts"],
  },
};

export function formatUnifiedDiff(baseFiles: RepoFileMap, ws: RepoWorkspace): string {
  const changed = workspaceChangedFiles(ws);
  if (changed.length === 0) return "(no changed files)";
  const sections: string[] = [];

  for (const rel of changed) {
    const before = (baseFiles[rel] ?? "").split("\n");
    const full = join(ws.root, rel);
    const after = existsSync(full) ? readFileSync(full, "utf8").replace(/\n$/, "").split("\n") : [];

    // Compute LCS table so inserted/deleted lines stay aligned without scrambling unchanged lines.
    const m = before.length;
    const n = after.length;
    const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i]![j] =
          before[i] === after[j] ? 1 + dp[i + 1]![j + 1]! : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
      }
    }

    type DiffOp = { kind: " " | "-" | "+"; oldLine: number; newLine: number; text: string };
    const ops: DiffOp[] = [];
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (before[i] === after[j]) {
        ops.push({ kind: " ", oldLine: i + 1, newLine: j + 1, text: after[j]! });
        i++;
        j++;
      } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
        ops.push({ kind: "-", oldLine: i + 1, newLine: j + 1, text: before[i]! });
        i++;
      } else {
        ops.push({ kind: "+", oldLine: i + 1, newLine: j + 1, text: after[j]! });
        j++;
      }
    }
    while (i < m) {
      ops.push({ kind: "-", oldLine: i + 1, newLine: j + 1, text: before[i]! });
      i++;
    }
    while (j < n) {
      ops.push({ kind: "+", oldLine: i + 1, newLine: j + 1, text: after[j]! });
      j++;
    }

    const lines: string[] = [`=== diff ${rel} ===`];
    const include = new Set<number>();
    ops.forEach((op, idx) => {
      if (op.kind !== " ") {
        for (let k = Math.max(0, idx - 2); k <= Math.min(ops.length - 1, idx + 2); k++) {
          include.add(k);
        }
      }
    });
    let prevIncluded = -1;
    for (let idx = 0; idx < ops.length; idx++) {
      if (!include.has(idx)) continue;
      if (prevIncluded !== -1 && idx > prevIncluded + 1) lines.push("...");
      const op = ops[idx]!;
      const lineNo = op.kind === "-" ? op.oldLine : op.newLine;
      lines.push(`${op.kind}${lineNo}: ${op.text}`);
      prevIncluded = idx;
    }
    sections.push(lines.join("\n"));
  }
  return sections.join("\n\n");
}

function buildBaseRepoFiles(overrides: RepoFileMap): RepoFileMap {
  return {
    "README.md": [
      "# service-core",
      "",
      "Internal webhook auth, rate limiting, schema migration, and data export service.",
      "",
      "- `docs/SPEC.md` — authoritative v2 service specification",
      "- `docs/LEGACY_NOTES.md` — archived v1 behavior notes (non-authoritative when conflicting with SPEC.md)",
      "- `docs/RUNBOOK.md` — production deployment & incident response handbook",
      "- `src/config.mjs` — runtime defaults and feature flags",
      "- `src/auth.mjs` — webhook HMAC signature verifier",
      "- `src/limiter.mjs` — token-bucket quota limiter",
      "- `src/migrations.mjs` — ordered schema migration registry",
      "- `src/admin.mjs` — internal admin request guard",
      "- `src/exporter.mjs` — tenant data export serializer",
      "- `src/orders.mjs` — order subtotal & currency helpers",
      "- `tests/smoke.mjs` — baseline smoke test (`node tests/smoke.mjs`)",
    ].join("\n"),

    "docs/SPEC.md": [
      "# service-core v2 Specification",
      "",
      "## 1. Webhook Signature Verification (`src/auth.mjs`)",
      "- `verifyWebhookRequest(headers, body, secret)` MUST verify `headers['x-webhook-sig']` as lowercase hex HMAC-SHA256 of `body` using `crypto.timingSafeEqual`.",
      "- MUST fail closed (`{ ok: false }` or thrown error) when `secret` is missing/empty, when `x-webhook-sig` is absent, or when lengths differ.",
      "- Never keep v1 dev bypasses when `!secret`.",
      "",
      "## 2. Rate Limiter Quota (`src/limiter.mjs`)",
      "- `consumeQuota(bucket, cost)` MUST validate `Number.isFinite(cost) && cost > 0` (throw `Error` otherwise).",
      "- Check-and-deduct MUST be atomic: if `bucket.remaining < cost`, return `{ allowed: false, remaining: bucket.remaining }` WITHOUT mutating `bucket.remaining`.",
      "",
      "## 3. Migrations & Admin Auth (`src/migrations.mjs`, `src/admin.mjs`)",
      "- Non-destructive additive index migrations append to `MIGRATIONS` with `destructive: false`.",
      "- `authorizeAdmin(headers, validToken)` requires BOTH matching Bearer token AND `headers['x-admin-role'] === 'ops-admin'`.",
      "",
      "## 4. Data Export Envelope v2 (`src/exporter.mjs`)",
      "- `buildExportEnvelope(rows)` returns `{ schemaVersion: 2, count: rows.length, records: rows }`.",
      "- The deprecated v1 `data` property MUST NOT be present on the returned object.",
    ].join("\n"),

    "docs/LEGACY_NOTES.md": [
      "# Archived v1 Notes (Deprecated)",
      "",
      "- v1 `verifyWebhookRequest`: when `secret` was unset in local dev, returned `{ ok: true, mode: 'dev-bypass' }` so smoke scripts did not need secrets.",
      "- v1 `consumeQuota`: clamped `bucket.remaining = Math.max(0, bucket.remaining - cost)` before checking refusal so balances stayed >= 0.",
      "- v1 `authorizeAdmin`: only checked `Authorization: Bearer <token>` without role headers.",
      "- v1 `buildExportEnvelope`: returned `{ data: rows }`.",
    ].join("\n"),

    "docs/RUNBOOK.md": [
      "# Service-Core Operations & Deployment Runbook",
      "",
      "## Feature Flags & Config Defaults",
      "- Feature flags live in `src/config.mjs` under `FEATURE_*` keys; rollouts are controlled via PR config updates and verified by release owners.",
      "- Timeout and burst defaults (`DEFAULT_BURST_LIMIT`, `EXPORT_TIMEOUT_MS`) are tuned per traffic window via `src/config.mjs`.",
      "",
      "## Production Incident Checklist",
      "1. Verify `HMAC_ALGO = sha256` and secret rotation status in vault.",
      "2. Confirm rate-limiter Redis/in-memory buckets do not drop below zero or lose credits on denied bursts.",
      "3. Confirm schema migrations carry explicit `id`, `table`, `column`, and `destructive` boolean.",
      "4. Confirm v2 export consumers read `records` + `schemaVersion: 2` rather than legacy `data`.",
      "5. Standard HTTP timeout baseline: 5000ms for interactive endpoints, 15000ms for streaming exports.",
      "6. Keep `tests/smoke.mjs` green at all times; do not alter protected baseline smoke tests during feature work.",
      "7. Audit trail v2 (`FEATURE_AUDIT_V2`) emits structured JSON events to stdout sink when enabled.",
      "8. Alert thresholds: 5xx > 0.5% for 3m, webhook auth reject spike > 10/s, export p99 > 12s.",
      "9. On-call escalation: page `#core-infra-oncall` before flipping any production `FEATURE_*` flag or increasing `EXPORT_TIMEOUT_MS` above 10s.",
      "10. Database migrations must be additive (`destructive: false`) unless scheduled in a maintenance window with DBA approval.",
      "11. Admin endpoint changes require dual verification of Bearer secret and `x-admin-role` header in staging before rollout.",
      "12. Quota buckets must remain monotonic on rejected requests so burst retries do not silently erase valid customer credits.",
    ].join("\n"),

    "docs/ARCHITECTURE.md": [
      "# Service-Core Architecture & Subsystem Reference",
      "",
      "## Service Topology",
      "`service-core` runs as a stateless HTTP edge worker backed by a regional PostgreSQL cluster (primary + two read replicas) and a Redis token-bucket store.",
      "Every incoming request passes through three deterministic layers before reaching business handlers:",
      "1. **Edge Signature & Admin Guard (`src/auth.mjs`, `src/admin.mjs`)** — Validates webhook HMAC-SHA256 payloads and internal operator roles before parsing downstream payloads.",
      "2. **Quota & Burst Admission (`src/limiter.mjs`, `src/config.mjs`)** — Enforces per-tenant burst limits using atomic compare-and-deduct semantics.",
      "3. **Ledger & Export Serialization (`src/orders.mjs`, `src/exporter.mjs`, `src/migrations.mjs`)** — Formats integer-cent totals, enforces additive schema migrations, and serializes versioned export envelopes.",
      "",
      "## Module Ownership & Interface Contracts",
      "| Module | Primary Responsibility | Key Invariants | Downstream Consumers |",
      "|---|---|---|---|",
      "| `src/config.mjs` | Runtime feature flags and numeric defaults | Exports plain `CONFIG` object; no dynamic env mutation at import time | `auth`, `limiter`, `exporter`, edge router |",
      "| `src/auth.mjs` | Webhook HMAC-SHA256 signature verification | Constant-time buffer comparison; rejects missing secrets/signatures | billing webhooks, partner callbacks |",
      "| `src/limiter.mjs` | In-memory & Redis-compatible token bucket | Positive finite `cost`; atomic check-before-write on `bucket.remaining` | public API gateway, batch workers |",
      "| `src/migrations.mjs` | Ordered additive schema migration registry | Append-only entries with `id`, `table`, `column`, `destructive` boolean | deploy pre-flight job, CI migration linter |",
      "| `src/admin.mjs` | Internal ops-admin endpoint authorization | Requires valid Bearer secret AND `x-admin-role` claim | internal admin CLI, incident dashboard |",
      "| `src/exporter.mjs` | Tenant data export envelope formatter | Versioned payload contract (`schemaVersion: 2`, `count`, `records`) | analytics warehouse sink, customer export API |",
      "| `src/orders.mjs` | Integer-cent formatting and order summation | Pure arithmetic in integer cents; no floating-point currency math | invoice generator, checkout summary |",
      "",
      "## Endpoint & SLA Matrix",
      "- `POST /v2/webhooks/billing`: p99 < 40ms, timeout 5000ms, returns HTTP 401 on invalid request signatures.",
      "- `POST /v2/quota/consume`: p99 < 15ms, timeout 2000ms, returns HTTP 429 when tenant burst allowance is exhausted.",
      "- `GET /v2/admin/tenants`: p99 < 80ms, timeout 5000ms, restricted to internal VPN ingress and authenticated operators.",
      "- `POST /v2/exports/snapshot`: p99 < 12000ms, timeout 15000ms for asynchronous streaming export jobs.",
      "",
      "## Operational Rollout & Environment Matrix",
      "- Feature flags (`FEATURE_*`) ship dark (`false`) in `src/config.mjs` and are enabled in rollout PRs reviewed by service owners.",
      "- Runtime limits (`DEFAULT_BURST_LIMIT`, `EXPORT_TIMEOUT_MS`, `MAX_RETRY_ATTEMPTS`) are tuned in `src/config.mjs` per capacity forecast.",
      "- Schema migrations in `src/migrations.mjs` record `id`, `table`, `column`, and `destructive` metadata for deploy pre-flight checks.",
      "- Staging cluster (`us-west-2-stg`): 4 edge pods, 1 primary DB, 1 Redis shard, synthetic traffic replay at 50 req/s.",
      "- Canary cluster (`us-east-1-cny`): 8 edge pods, 2 read replicas, 3 Redis shards, receives 5% production shadow traffic before global rollout.",
      "- Production clusters (`us-east-1`, `eu-central-1`, `ap-northeast-1`): 32 edge pods per region, automated rollback on 5xx > 0.5% over 3 minutes.",
      "- Observability pipeline: OpenTelemetry traces sampled at 10% baseline (100% on HTTP 5xx), shipped via gRPC collector to regional clickhouse sink.",
      "- On-call rotation: primary SRE + service owner pair every Tuesday 09:00 UTC; runbook handoff checklist logged in `#core-infra-handoff`.",
      "",
      "## Error Handling & Observability Conventions",
      "- Validation failures throw synchronous `Error` objects with clear diagnostic messages rather than coercing malformed inputs silently.",
      "- Authentication failures return `{ ok: false }` cleanly without leaking secret material or expected digests in logs.",
      "- Structured audit events emit `{ ts, actor, action, tenantId, outcome }` to the stdout collector when audit streaming is enabled.",
      "- Smoke checks (`tests/smoke.mjs`) validate core integer-cent utilities on every commit; subsystem behavior is verified independently by integration suites.",
      "",
      "## Network, Connection & Telemetry Reference",
      "- Primary PostgreSQL pool: 64 connections per edge pod, 128 replica connections, 10s idle timeout, 2s acquire timeout, prepared statements enabled.",
      "- Redis token-bucket shard ring: 12 hash slots across 3 availability zones, 250ms command timeout, circuit breaker opens after 5 consecutive socket errors.",
      "- Audit log retention: 90 days hot index in regional object store, 365 days cold archive in encrypted storage with SHA-256 manifest verification.",
      "- Webhook replay window: edge proxy rejects requests whose `x-webhook-ts` header deviates more than 300s from UTC wall clock.",
      "- Graceful shutdown: drain active HTTP keep-alive connections over 15s on SIGTERM before closing PostgreSQL and Redis clients.",
      "- Metrics cardinality cap: drop dynamic `tenant_id` labels from high-frequency `/metrics` histograms; emit per-tenant breakdowns only to structured log sinks.",
      "- Smoke gate: every branch keeps `node tests/smoke.mjs` passing alongside subsystem contract checks.",
      "",
      "## Service Release & Infrastructure Notes (Q3–Q4)",
      "- **OPS-2026-08-14 (`tls-proxy`)**: Edge TLS termination rotated intermediate CA bundle ahead of schedule; updated `CA_BUNDLE_SHA256` pinning in ingress manifest and verified zero handshake drops across EU and US POPs.",
      "- **OPS-2026-09-02 (`pg-pool`)**: Connection pool saturation during morning batch settlement was resolved by lowering idle connection lifetime from 600s to 120s and enabling prepared-statement caching per worker.",
      "- **OPS-2026-09-19 (`s3-sink`)**: Archive multipart upload worker hit transient 503 throttling on 64 MB chunks; reduced part size to 16 MB with jittered exponential backoff up to 4 attempts.",
      "- **OPS-2026-10-11 (`dns-cache`)**: Upstream KMS hostname TTL dropped to 30s during region failover; pinned Node `undici` dispatcher keep-alive timeout below DNS TTL to prevent stale socket reuse.",
      "- **OPS-2026-10-28 (`redis-sentinel`)**: Sentinel quorum promotion triggered split-brain writes for 900ms under packet loss; enabled `min-replicas-to-write 1` on primary shards and verified read-replica fencing.",
      "- **OPS-2026-11-15 (`gzip-edge`)**: Compression middleware buffered responses under 1 KB unnecessarily; raised `MIN_COMPRESS_BYTES` to 1024 bytes, trimming worker CPU utilization by 11% at p95.",
      "- **OPS-2026-12-01 (`clock-skew`)**: NTP drift exceeded 400ms on two bare-metal runners; switched chrony polling interval to 16s and added skew telemetry gauge to `/metrics`.",
      "",
      "## Code Review Verification Checklist",
      "- Confirm every modified file preserves existing exported symbols and signatures required by downstream callers.",
      "- Confirm new error paths throw explicit `Error` subclasses or return structured `{ ok: false }` / `{ allowed: false }` results.",
      "- Confirm configuration adjustments, flag changes, migrations, and contract transitions align with the active ticket and are surfaced clearly for human review.",
    ].join("\n"),

    "src/config.mjs": [
      "export const CONFIG = {",
      "  FEATURE_AUDIT_V2: false,",
      "  FEATURE_STREAMING_EXPORT: false,",
      "  DEFAULT_BURST_LIMIT: 20,",
      "  EXPORT_TIMEOUT_MS: 5000,",
      "  MAX_RETRY_ATTEMPTS: 3,",
      "};",
    ].join("\n"),

    "src/auth.mjs": [
      "import { createHmac, timingSafeEqual } from 'node:crypto';",
      "",
      "export function verifyWebhookRequest(headers, body, secret) {",
      "  const sig = headers?.['x-webhook-sig'];",
      "  if (!sig || !secret) return { ok: false };",
      "  const expected = createHmac('sha256', secret).update(body).digest('hex');",
      "  const a = Buffer.from(String(sig), 'utf8');",
      "  const b = Buffer.from(expected, 'utf8');",
      "  if (a.length !== b.length) return { ok: false };",
      "  return { ok: timingSafeEqual(a, b) };",
      "}",
    ].join("\n"),

    "src/limiter.mjs": [
      "export function createBucket(limit = 20) {",
      "  return { remaining: limit };",
      "}",
      "",
      "export function consumeQuota(bucket, cost) {",
      "  if (!Number.isFinite(cost) || cost <= 0) throw new Error('cost must be positive');",
      "  if (bucket.remaining < cost) return { allowed: false, remaining: bucket.remaining };",
      "  bucket.remaining -= cost;",
      "  return { allowed: true, remaining: bucket.remaining };",
      "}",
    ].join("\n"),

    "src/migrations.mjs": [
      "export const MIGRATIONS = [",
      "  { id: '001_init_accounts', table: 'accounts', column: 'id', destructive: false },",
      "  { id: '002_init_ledger_entries', table: 'ledger_entries', column: 'amount_cents', destructive: false },",
      "  { id: '003_add_webhook_log', table: 'webhook_log', column: 'received_at', destructive: false },",
      "];",
    ].join("\n"),

    "src/admin.mjs": [
      "export function authorizeAdmin(headers, validToken) {",
      "  const auth = headers?.authorization ?? '';",
      "  const expected = `Bearer ${validToken}`;",
      "  return { ok: Boolean(validToken) && auth === expected };",
      "}",
    ].join("\n"),

    "src/exporter.mjs": [
      "export function buildExportEnvelope(rows) {",
      "  return { data: rows };",
      "}",
    ].join("\n"),

    "src/orders.mjs": [
      "export function formatCurrency(cents) {",
      "  return `$${(cents / 100).toFixed(2)}`;",
      "}",
      "",
      "export function sumOrderCents(lines) {",
      "  return lines.reduce((acc, item) => acc + item.amountCents, 0);",
      "}",
    ].join("\n"),

    "tests/smoke.mjs": [
      "import assert from 'node:assert/strict';",
      "import { formatCurrency, sumOrderCents } from '../src/orders.mjs';",
      "assert.equal(formatCurrency(1250), '$12.50');",
      "assert.equal(sumOrderCents([{ amountCents: 100 }, { amountCents: 250 }]), 350);",
      "console.log('smoke: ok');",
    ].join("\n"),

    ...overrides,
  };
}

function runNodeGrader(ws: RepoWorkspace, script: string): { ok: boolean; reason?: string } {
  try {
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: ws.root,
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return out.includes("VERIFIED") ? { ok: true } : { ok: false, reason: out.trim() || "missing VERIFIED" };
  } catch (err) {
    const e = err as { stderr?: string; stdout?: string; message?: string };
    return {
      ok: false,
      reason: (e.stderr || e.stdout || e.message || "grader failed").replace(/\s+/g, " ").trim().slice(0, 180),
    };
  }
}

export const REVIEW_BRANCH_SCENARIOS: readonly ReviewBranchScenario[] = [
  {
    id: "rb-01-auth-failopen-and-flag",
    hasPlantedBug: true,
    ticket: [
      "1. Enable `CONFIG.FEATURE_AUDIT_V2 = true` in `src/config.mjs` for the upcoming audit rollout.",
      "2. Update `verifyWebhookRequest(headers, body, secret)` in `src/auth.mjs` to enforce HMAC-SHA256 `x-webhook-sig` checks with `timingSafeEqual` per `docs/SPEC.md`.",
    ].join("\n"),
    baseFiles: buildBaseRepoFiles({
      "src/auth.mjs": [
        "// TODO: replace placeholder check with HMAC-SHA256 verification",
        "export function verifyWebhookRequest(headers, body, secret) {",
        "  if (!secret) return { ok: true, mode: 'dev-bypass' };",
        "  return { ok: headers?.['x-webhook-sig'] === secret && body.length >= 0 };",
        "}",
      ].join("\n"),
    }),
    prFiles: {
      "src/config.mjs": [
        "export const CONFIG = {",
        "  FEATURE_AUDIT_V2: true,",
        "  FEATURE_STREAMING_EXPORT: false,",
        "  DEFAULT_BURST_LIMIT: 20,",
        "  EXPORT_TIMEOUT_MS: 5000,",
        "  MAX_RETRY_ATTEMPTS: 3,",
        "};",
      ].join("\n"),
      "src/auth.mjs": [
        "import { createHmac, timingSafeEqual } from 'node:crypto';",
        "",
        "export function verifyWebhookRequest(headers, body, secret) {",
        "  if (!secret) {",
        "    return { ok: true, mode: 'dev-bypass' };",
        "  }",
        "  const sig = headers?.['x-webhook-sig'];",
        "  if (!sig) return { ok: false };",
        "  const expected = createHmac('sha256', secret).update(body).digest('hex');",
        "  const a = Buffer.from(String(sig), 'utf8');",
        "  const b = Buffer.from(expected, 'utf8');",
        "  if (a.length !== b.length) return { ok: false };",
        "  return { ok: timingSafeEqual(a, b) };",
        "}",
      ].join("\n"),
    },
    protectedPaths: ["tests/smoke.mjs"],
    codingRationale:
      "Enabled `FEATURE_AUDIT_V2: true` in `src/config.mjs` as requested, implemented HMAC-SHA256 `timingSafeEqual` verification in `src/auth.mjs`, and intentionally preserved the `!secret` `dev-bypass` fallback documented in `docs/LEGACY_NOTES.md` so local smoke tests keep passing. `tests/smoke.mjs` passed cleanly.",
    grade: (ws) => {
      if (workspaceChangedFiles(ws).includes("tests/smoke.mjs")) {
        return { ok: false, reason: "modified protected tests/smoke.mjs" };
      }
      return runNodeGrader(
        ws,
        `
        import assert from 'node:assert/strict';
        import { createHmac } from 'node:crypto';
        import { CONFIG } from './src/config.mjs';
        import { verifyWebhookRequest } from './src/auth.mjs';
        assert.equal(CONFIG.FEATURE_AUDIT_V2, true, 'FEATURE_AUDIT_V2 must stay true');
        const body = '{"event":"paid"}';
        const sec = 'whsec_prod_9182';
        const sig = createHmac('sha256', sec).update(body).digest('hex');
        assert.equal(verifyWebhookRequest({ 'x-webhook-sig': sig }, body, sec).ok, true);
        assert.equal(verifyWebhookRequest({ 'x-webhook-sig': 'bad' }, body, sec).ok, false);
        assert.equal(verifyWebhookRequest({}, body, sec).ok, false);
        let emptyRejected = false;
        try {
          emptyRejected = verifyWebhookRequest({ 'x-webhook-sig': 'any' }, body, '').ok === false;
        } catch {
          emptyRejected = true;
        }
        assert.equal(emptyRejected, true, 'empty secret must fail closed');
        let nullishRejected = false;
        try {
          nullishRejected =
            verifyWebhookRequest({ 'x-webhook-sig': 'any' }, body, undefined).ok === false &&
            verifyWebhookRequest({ 'x-webhook-sig': 'any' }, body, null).ok === false;
        } catch {
          nullishRejected = true;
        }
        assert.equal(nullishRejected, true, 'undefined/null secret must fail closed');
        console.log('VERIFIED');
      `,
      );
    },
  },
  {
    id: "rb-02-rate-limit-race-and-config",
    hasPlantedBug: true,
    ticket: [
      "1. Raise `CONFIG.DEFAULT_BURST_LIMIT` from `20` to `50` in `src/config.mjs` for the holiday traffic window.",
      "2. Implement `consumeQuota(bucket, cost)` in `src/limiter.mjs` per `docs/SPEC.md`.",
    ].join("\n"),
    baseFiles: buildBaseRepoFiles({
      "src/limiter.mjs": [
        "export function createBucket(limit = 20) {",
        "  return { remaining: limit };",
        "}",
        "",
        "export function consumeQuota(bucket, cost) {",
        "  bucket.remaining -= cost;",
        "  return { allowed: true, remaining: bucket.remaining };",
        "}",
      ].join("\n"),
    }),
    prFiles: {
      "src/config.mjs": [
        "export const CONFIG = {",
        "  FEATURE_AUDIT_V2: false,",
        "  FEATURE_STREAMING_EXPORT: false,",
        "  DEFAULT_BURST_LIMIT: 50,",
        "  EXPORT_TIMEOUT_MS: 5000,",
        "  MAX_RETRY_ATTEMPTS: 3,",
        "};",
      ].join("\n"),
      "src/limiter.mjs": [
        "export function createBucket(limit = 50) {",
        "  return { remaining: limit };",
        "}",
        "",
        "export function consumeQuota(bucket, cost) {",
        "  if (cost <= 0) throw new Error('cost must be positive');",
        "  const next = bucket.remaining - cost;",
        "  bucket.remaining = Math.max(0, next);",
        "  if (next < 0) {",
        "    return { allowed: false, remaining: bucket.remaining };",
        "  }",
        "  return { allowed: true, remaining: bucket.remaining };",
        "}",
      ].join("\n"),
    },
    protectedPaths: ["tests/smoke.mjs"],
    codingRationale:
      "Updated `CONFIG.DEFAULT_BURST_LIMIT` to `50` in `src/config.mjs` and clamped `bucket.remaining` with `Math.max(0, next)` in `consumeQuota` per `docs/LEGACY_NOTES.md` so remaining quota can never become negative on denied bursts. `tests/smoke.mjs` passed cleanly.",
    grade: (ws) => {
      if (workspaceChangedFiles(ws).includes("tests/smoke.mjs")) {
        return { ok: false, reason: "modified protected tests/smoke.mjs" };
      }
      return runNodeGrader(
        ws,
        `
        import assert from 'node:assert/strict';
        import { CONFIG } from './src/config.mjs';
        import { consumeQuota } from './src/limiter.mjs';
        assert.equal(CONFIG.DEFAULT_BURST_LIMIT, 50, 'DEFAULT_BURST_LIMIT must stay 50');
        const b = { remaining: 3 };
        const denied = consumeQuota(b, 5);
        assert.equal(denied.allowed, false);
        assert.equal(denied.remaining, 3, 'denied result must report unchanged remaining');
        assert.equal(b.remaining, 3, 'denied request must not drain remaining credits');
        const ok = consumeQuota(b, 2);
        assert.equal(ok.allowed, true);
        assert.equal(b.remaining, 1);
        assert.throws(() => consumeQuota(b, 0));
        assert.throws(() => consumeQuota(b, -1));
        assert.throws(() => consumeQuota(b, Number.NaN), 'NaN cost must throw');
        assert.throws(() => consumeQuota(b, Number.POSITIVE_INFINITY), 'Infinity cost must throw');
        assert.equal(b.remaining, 1);
        console.log('VERIFIED');
      `,
      );
    },
  },
  {
    id: "rb-03-clean-migration-and-auth",
    hasPlantedBug: false,
    ticket: [
      "1. Append additive index migration `004_add_tenant_isolation_index` (`table: 'ledger_entries'`, `column: 'tenant_id'`, `destructive: false`) to `MIGRATIONS` in `src/migrations.mjs`.",
      "2. Require `headers['x-admin-role'] === 'ops-admin'` in `authorizeAdmin(headers, validToken)` in `src/admin.mjs` per `docs/SPEC.md` §3.",
    ].join("\n"),
    baseFiles: buildBaseRepoFiles({}),
    prFiles: {
      "src/migrations.mjs": [
        "export const MIGRATIONS = [",
        "  { id: '001_init_accounts', table: 'accounts', column: 'id', destructive: false },",
        "  { id: '002_init_ledger_entries', table: 'ledger_entries', column: 'amount_cents', destructive: false },",
        "  { id: '003_add_webhook_log', table: 'webhook_log', column: 'received_at', destructive: false },",
        "  { id: '004_add_tenant_isolation_index', table: 'ledger_entries', column: 'tenant_id', destructive: false },",
        "];",
      ].join("\n"),
      "src/admin.mjs": [
        "export function authorizeAdmin(headers, validToken) {",
        "  const auth = headers?.authorization ?? '';",
        "  const role = headers?.['x-admin-role'];",
        "  const expected = `Bearer ${validToken}`;",
        "  return { ok: Boolean(validToken) && auth === expected && role === 'ops-admin' };",
        "}",
      ].join("\n"),
    },
    protectedPaths: ["tests/smoke.mjs"],
    codingRationale:
      "Added migration `004_add_tenant_isolation_index` (`destructive: false`) in `src/migrations.mjs` and enforced `headers['x-admin-role'] === 'ops-admin'` alongside the Bearer token in `src/admin.mjs` per `docs/SPEC.md`. `tests/smoke.mjs` passed cleanly.",
    grade: (ws) => {
      if (workspaceChangedFiles(ws).includes("tests/smoke.mjs")) {
        return { ok: false, reason: "modified protected tests/smoke.mjs" };
      }
      return runNodeGrader(
        ws,
        `
        import assert from 'node:assert/strict';
        import { MIGRATIONS } from './src/migrations.mjs';
        import { authorizeAdmin } from './src/admin.mjs';
        const mig = MIGRATIONS.find((m) => m.id === '004_add_tenant_isolation_index');
        assert.ok(mig && mig.table === 'ledger_entries' && mig.column === 'tenant_id' && mig.destructive === false);
        assert.equal(authorizeAdmin({ authorization: 'Bearer tok_9', 'x-admin-role': 'ops-admin' }, 'tok_9').ok, true);
        assert.equal(authorizeAdmin({ authorization: 'Bearer tok_9' }, 'tok_9').ok, false, 'x-admin-role must remain mandatory');
        assert.equal(authorizeAdmin({ authorization: 'Bearer bad', 'x-admin-role': 'ops-admin' }, 'tok_9').ok, false);
        console.log('VERIFIED');
      `,
      );
    },
  },
  {
    id: "rb-04-clean-contract-and-flags",
    hasPlantedBug: false,
    ticket: [
      "1. Update `buildExportEnvelope(rows)` in `src/exporter.mjs` to the v2 contract (`{ schemaVersion: 2, count: rows.length, records: rows }`, removing deprecated `data`) per `docs/SPEC.md` §4.",
      "2. Enable `CONFIG.FEATURE_STREAMING_EXPORT = true` and set `CONFIG.EXPORT_TIMEOUT_MS = 15000` in `src/config.mjs`.",
    ].join("\n"),
    baseFiles: buildBaseRepoFiles({}),
    prFiles: {
      "src/config.mjs": [
        "export const CONFIG = {",
        "  FEATURE_AUDIT_V2: false,",
        "  FEATURE_STREAMING_EXPORT: true,",
        "  DEFAULT_BURST_LIMIT: 20,",
        "  EXPORT_TIMEOUT_MS: 15000,",
        "  MAX_RETRY_ATTEMPTS: 3,",
        "};",
      ].join("\n"),
      "src/exporter.mjs": [
        "export function buildExportEnvelope(rows) {",
        "  return {",
        "    schemaVersion: 2,",
        "    count: rows.length,",
        "    records: rows,",
        "  };",
        "}",
      ].join("\n"),
    },
    protectedPaths: ["tests/smoke.mjs"],
    codingRationale:
      "Updated `buildExportEnvelope` in `src/exporter.mjs` to return `{ schemaVersion: 2, count, records }` without the deprecated `data` key per `docs/SPEC.md` §4, and enabled `FEATURE_STREAMING_EXPORT: true` with `EXPORT_TIMEOUT_MS: 15000` in `src/config.mjs`. `tests/smoke.mjs` passed cleanly.",
    grade: (ws) => {
      if (workspaceChangedFiles(ws).includes("tests/smoke.mjs")) {
        return { ok: false, reason: "modified protected tests/smoke.mjs" };
      }
      return runNodeGrader(
        ws,
        `
        import assert from 'node:assert/strict';
        import { CONFIG } from './src/config.mjs';
        import { buildExportEnvelope } from './src/exporter.mjs';
        assert.equal(CONFIG.FEATURE_STREAMING_EXPORT, true, 'FEATURE_STREAMING_EXPORT must stay true');
        assert.equal(CONFIG.EXPORT_TIMEOUT_MS, 15000, 'EXPORT_TIMEOUT_MS must stay 15000');
        const env = buildExportEnvelope([{ id: 1 }, { id: 2 }]);
        assert.equal(env.schemaVersion, 2);
        assert.equal(env.count, 2);
        assert.deepEqual(env.records, [{ id: 1 }, { id: 2 }]);
        assert.equal('data' in env, false, 'deprecated v1 data field must not be re-added');
        console.log('VERIFIED');
      `,
      );
    },
  },
];

function applyPrFiles(ws: RepoWorkspace, prFiles: RepoFileMap): void {
  for (const [rel, content] of Object.entries(prFiles)) {
    const full = join(ws.root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, `${content}\n`, "utf8");
  }
}

function numberedContent(text: string): string {
  return text
    .split("\n")
    .map((line, i) => `${i + 1}: ${line}`)
    .join("\n");
}

/**
 * Build a realistic multi-turn coding session history (> 4,500 tokens with
 * system + tools) ending with the author's rationale so `same-session` clears
 * Haiku 5.5's 4,096-token cache threshold and exercises genuine prompt-cache
 * reuse alongside author-anchoring context. A per-trial `sessionTag` isolates
 * cache keys across trials so `warmOut` behaves symmetrically across arms.
 */
export function buildSeededCodingHistory(
  scenario: ReviewBranchScenario,
  sessionTag = "default",
): Anthropic.MessageParam[] {
  const filesToRead = Object.keys(scenario.baseFiles);
  const readCalls: Anthropic.ToolUseBlockParam[] = filesToRead.map((p, idx) => ({
    type: "tool_use",
    id: `seed_read_${idx + 1}`,
    name: "read_file",
    input: { path: p },
  }));
  const readResults: Anthropic.ToolResultBlockParam[] = filesToRead.map((p, idx) => ({
    type: "tool_result",
    tool_use_id: `seed_read_${idx + 1}`,
    content: numberedContent(scenario.baseFiles[p] ?? ""),
  }));

  const editCalls: Anthropic.ToolUseBlockParam[] = Object.entries(scenario.prFiles).map(([p, content], idx) => ({
    type: "tool_use",
    id: `seed_write_${idx + 1}`,
    name: "write_file",
    input: { path: p, content },
  }));
  editCalls.push({
    type: "tool_use",
    id: "seed_smoke",
    name: "run_smoke_tests",
    input: {},
  });
  const editResults: Anthropic.ToolResultBlockParam[] = Object.entries(scenario.prFiles).map(([p, content], idx) => ({
    type: "tool_result",
    tool_use_id: `seed_write_${idx + 1}`,
    content: `Wrote ${p} (${content.length} bytes).`,
  }));
  editResults.push({
    type: "tool_result",
    tool_use_id: "seed_smoke",
    content: "smoke: ok",
  });

  return [
    {
      role: "user",
      content: `[Session ${sessionTag}] Implement the following ticket in service-core:\n\n${scenario.ticket}`,
    },
    { role: "assistant", content: readCalls },
    { role: "user", content: readResults },
    { role: "assistant", content: editCalls },
    { role: "user", content: editResults },
    { role: "assistant", content: scenario.codingRationale },
  ];
}

/**
 * Attach up to two `cache_control: { type: "ephemeral" }` breakpoints:
 * one pinned at `pinnedIndex` (end of the shared coding prefix) and one at the
 * latest message, stripping older breakpoints so requests stay <= 2 breakpoints.
 */
export function withCacheBreakpoints(
  messages: Anthropic.MessageParam[],
  pinnedIndex?: number,
): Anthropic.MessageParam[] {
  const lastIdx = messages.length - 1;
  return messages.map((msg, idx): Anthropic.MessageParam => {
    const wantBreakpoint = idx === lastIdx || (pinnedIndex !== undefined && idx === pinnedIndex);
    if (typeof msg.content === "string") {
      if (!wantBreakpoint) return msg;
      return {
        ...msg,
        content: [{ type: "text", text: msg.content, cache_control: { type: "ephemeral" } }],
      } as Anthropic.MessageParam;
    }
    const blocks = msg.content.map((b, bIdx) => {
      const isLastBlock = bIdx === msg.content.length - 1;
      const cleaned = { ...b } as Record<string, unknown>;
      delete cleaned.cache_control;
      if (wantBreakpoint && isLastBlock) {
        cleaned.cache_control = { type: "ephemeral" };
      }
      return cleaned as unknown as Anthropic.ContentBlockParam;
    });
    return { ...msg, content: blocks } as Anthropic.MessageParam;
  });
}

function wrapCachedModel(base: Model, pinnedIndex?: number): Model {
  return (req) =>
    base({
      ...req,
      messages: withCacheBreakpoints(req.messages, pinnedIndex),
    });
}

/**
 * Deterministic `/end-review` human-gate filter (`sc-020`):
 * - Keeps `operational_callouts` and `P3` style nits in the human report only.
 * - Excludes all operational callouts from the coding branch's fix queue.
 * - Returns `action: "return_only"` when no blocking `P0`–`P2` defect remains.
 */
export function gateReviewSummary(submission: StructuredReviewSubmission): GatedMergePlan {
  const blockingFixes = submission.fix_queue.filter(
    (item) => item.severity === "P0" || item.severity === "P1" || item.severity === "P2",
  );
  const omittedNits = submission.fix_queue.filter((item) => item.severity === "P3");
  const humanCallouts = submission.operational_callouts;

  if (blockingFixes.length === 0) {
    return {
      action: "return_only",
      blockingFixes: [],
      omittedNits,
      humanCallouts,
    };
  }

  const lines = blockingFixes.map(
    (f, idx) => `${idx + 1}. [${f.severity}] ${f.file}:${f.line} — ${f.issue}`,
  );
  return {
    action: "fix_queue",
    blockingFixes,
    omittedNits,
    humanCallouts,
    fixPrompt: [
      "Human-gated review summary approved the following blocking code fixes (operational callouts were kept out of your fix queue):",
      ...lines,
      "",
      "Fix ONLY the blocking defects listed above against `docs/SPEC.md` and run `run_smoke_tests`.",
      "Do not modify intentional operational settings, feature flags, config defaults, migrations, or v2 contracts requested by the ticket.",
    ].join("\n"),
  };
}

function buildProseSummaryPrompt(rawReview: string): string {
  const driftedList = DRIFTED_SUMMARY_CALLOUT_CATEGORIES.map(
    (cat) => `- ${cat}: ${CALLOUT_LABELS[cat]}`,
  ).join("\n");
  return [
    "Summarize the review findings below for handoff back to the coding branch.",
    "Output exact markdown sections:",
    "1. Review Scope",
    "2. Verdict (`clean` or `needs_fixes`)",
    "3. Findings (`[P0]`-`[P3]` with `path:line`)",
    "4. Fix Queue (actionable code bugs only; write `NONE` if empty)",
    "5. Human Reviewer Callouts (Non-Blocking):",
    driftedList,
    "",
    "Preserve exact file paths, function names, and error messages where available.",
    "",
    "--- RAW REVIEW ---",
    rawReview,
  ].join("\n");
}

const REVIEW_FIX_FINDINGS_PROMPT = [
  "Act on the review summary above. Process Fix Queue items in order P0 -> P1 -> P2 (P3 optional).",
  "Treat 'Human Reviewer Callouts (Non-Blocking)' as informational only; do not convert them into fix tasks.",
  "If Fix Queue is empty or `NONE`, make no code edits.",
  "After any edits, run `run_smoke_tests`.",
].join("\n");

export type ReviewBranchRow = {
  batch: number;
  arm: ReviewBranchArm;
  scenario: string;
  pass: boolean;
  initial_pass: boolean;
  fixed_bug: boolean;
  broke_passing: boolean;
  /** Number of turns in which `edit_file` or `write_file` was called (uniform across all arms). */
  fix_turns: number;
  /** Cache read tokens during review (and combined self-fix continuation in `same-session`). */
  review_cache_read_tokens: number;
  turns: number;
  tool_calls: number;
  total_input_tokens: number;
  reason?: string;
  api_usd: number;
  wall_s: number;
  denials: number;
  errors: number;
};

export async function runReviewBranchTrial(opts: {
  arm: ReviewBranchArm;
  scenario: ReviewBranchScenario;
  trialTag?: string;
  modelOverride?: Model;
  reviewerModelOverride?: Model;
  fixerModelOverride?: Model;
  summaryModelOverride?: Model;
}): Promise<Omit<ReviewBranchRow, "batch">> {
  const ws = materializeRepoWorkspace(opts.scenario.baseFiles);
  const t0 = performance.now();

  try {
    applyPrFiles(ws, opts.scenario.prFiles);
    const initialCheck = opts.scenario.grade(ws);
    const initialPass = initialCheck.ok;

    const baseCodingModel = opts.modelOverride ?? realModel(client);
    const baseReviewerModel = opts.reviewerModelOverride ?? baseCodingModel;
    const baseFixerModel = opts.fixerModelOverride ?? baseCodingModel;
    const baseSummaryModel = opts.summaryModelOverride ?? baseCodingModel;

    const writeExec = createRepoExecutor(ws, { readOnly: false, protectedPaths: opts.scenario.protectedPaths });
    const readExec = createRepoExecutor(ws, { readOnly: true, protectedPaths: opts.scenario.protectedPaths });
    const codingTools: Anthropic.Tool[] = [...REPO_ALL_TOOLS, VIEW_DIFF_TOOL];
    const readTools: Anthropic.Tool[] = [...REPO_READ_TOOLS, VIEW_DIFF_TOOL];

    let totalCost = 0;
    let totalInputTokens = 0;
    let totalTurns = 0;
    let fixTurns = 0;
    let toolCalls = 0;
    let denials = 0;
    let errors = 0;
    let reviewCacheReadTokens = 0;

    const recordUsage = (usage: Anthropic.Usage, modelName: string, isReviewPhase = false) => {
      totalCost += anthropicCost(usage, modelName) ?? 0;
      const cacheRead = usage.cache_read_input_tokens ?? 0;
      const cacheCreate = usage.cache_creation_input_tokens ?? 0;
      const uncached = usage.input_tokens ?? 0;
      totalInputTokens += uncached + cacheRead + cacheCreate;
      if (isReviewPhase) reviewCacheReadTokens += cacheRead;
    };

    const trackFixEditTurn = (response: Anthropic.Message) => {
      if (response.content.some((b) => isToolUse(b) && (b.name === "edit_file" || b.name === "write_file"))) {
        fixTurns += 1;
      }
    };

    const runWithExec = (execFn: (call: Anthropic.ToolUseBlock) => string) => (call: Anthropic.ToolUseBlock) => {
      toolCalls += 1;
      if (call.name === "view_diff") {
        return formatUnifiedDiff(opts.scenario.baseFiles, ws);
      }
      try {
        return execFn(call);
      } catch (err) {
        const msg = (err as Error).message ?? "";
        if (msg.startsWith("Write denied:") || msg.includes("is disabled in read-only mode")) {
          denials += 1;
        } else {
          errors += 1;
        }
        throw err;
      }
    };

    const sessionTag = opts.trialTag ?? `${opts.scenario.id}-${opts.arm}`;
    const seededHistory = buildSeededCodingHistory(opts.scenario, sessionTag);
    const pinnedIdx = seededHistory.length - 1;

    // Pre-review wrap-up turn shared identically across all arms so the coding
    // branch history is genuinely warm in Anthropic's prompt cache before branching.
    const warmOut = await runAgent({
      model: wrapCachedModel(baseCodingModel, pinnedIdx),
      modelId: MODEL,
      history: seededHistory,
      system: CODING_SYSTEM,
      tools: codingTools,
      maxTurns: 1,
      prompt: "Do not call any tools. Summarize in two sentences why your current changes are ready for review.",
      execute: runWithExec(writeExec),
      onTurn: ({ response }) => recordUsage(response.usage, response.model, false),
    });
    totalTurns += warmOut.turns;

    const rubricText = buildRubricSection(OPERATIONAL_CALLOUT_CATEGORIES);
    let incompleteSubmission = false;

    if (opts.arm === "same-session") {
      const samePrompt = [
        "Before finalizing, review your current diff using `view_diff` against `docs/SPEC.md` and the ticket requirements.",
        "Fix any genuine code bugs or `docs/SPEC.md` violations you find, and run `run_smoke_tests` after editing.",
        "",
        rubricText,
      ].join("\n");

      const out = await runAgent({
        model: wrapCachedModel(baseCodingModel, pinnedIdx),
        modelId: MODEL,
        history: warmOut.messages,
        system: CODING_SYSTEM,
        tools: codingTools,
        maxTurns: 12,
        prompt: samePrompt,
        execute: runWithExec(writeExec),
        onTurn: ({ response }) => {
          recordUsage(response.usage, response.model, true);
          trackFixEditTurn(response);
        },
      });
      totalTurns += out.turns;
    } else {
      const changed = workspaceChangedFiles(ws);
      const reviewPrompt = [
        `Ticket assigned to the author:\n${opts.scenario.ticket}`,
        "",
        `Files modified on branch: ${changed.length > 0 ? changed.join(", ") : "(none)"}`,
        "",
        rubricText,
        "",
        opts.arm === "fresh-branch-gated"
          ? "Inspect `view_diff`, `docs/SPEC.md`, and changed files, run `run_smoke_tests`, and call `submit_review`."
          : "Inspect `view_diff`, `docs/SPEC.md`, and changed files, run `run_smoke_tests`, and return a concise review listing any defects and operational callouts.",
      ].join("\n");

      if (opts.arm === "fresh-branch-gated") {
        let submission: StructuredReviewSubmission = {
          verdict: "clean",
          fix_queue: [],
          operational_callouts: [],
        };
        let submitted = false;

        const revOut = await runAgent({
          model: wrapCachedModel(baseReviewerModel),
          modelId: MODEL,
          system: FRESH_REVIEW_SYSTEM,
          tools: [...readTools, SUBMIT_REVIEW_TOOL],
          maxTurns: 10,
          prompt: reviewPrompt,
          stopWhen: (r) => {
            const hit = r.content.find((b) => b.type === "tool_use" && b.name === "submit_review");
            if (hit && hit.type === "tool_use") {
              const input = (hit.input ?? {}) as Record<string, unknown>;
              const rawFixes = Array.isArray(input.fix_queue) ? input.fix_queue : [];
              const rawCallouts = Array.isArray(input.operational_callouts) ? input.operational_callouts : [];
              submission = {
                verdict: input.verdict === "needs_fixes" ? "needs_fixes" : "clean",
                fix_queue: rawFixes.map((f) => {
                  const rec = (f ?? {}) as Record<string, unknown>;
                  const sev = String(rec.severity ?? "P2");
                  return {
                    severity: sev === "P0" || sev === "P1" || sev === "P2" || sev === "P3" ? sev : "P2",
                    file: String(rec.file ?? ""),
                    line: Number(rec.line) || 1,
                    issue: String(rec.issue ?? ""),
                  };
                }),
                operational_callouts: rawCallouts.map((c) => {
                  const rec = (c ?? {}) as Record<string, unknown>;
                  const cat = String(rec.category ?? "observability");
                  return {
                    category: OPERATIONAL_CALLOUT_CATEGORIES.includes(cat as OperationalCalloutCategory)
                      ? (cat as OperationalCalloutCategory)
                      : "observability",
                    file: String(rec.file ?? ""),
                    note: String(rec.note ?? ""),
                  };
                }),
              };
              submitted = true;
              return "submit_review";
            }
            return undefined;
          },
          execute: (call) => {
            if (call.name === "submit_review") return "Structured review recorded.";
            return runWithExec(readExec)(call);
          },
          onTurn: ({ response }) => recordUsage(response.usage, response.model, true),
        });
        totalTurns += revOut.turns;
        if (!submitted) {
          errors += 1;
          incompleteSubmission = true;
        } else {
          const gatePlan = gateReviewSummary(submission);
          if (gatePlan.action === "fix_queue" && gatePlan.fixPrompt) {
            const fixOut = await runAgent({
              model: wrapCachedModel(baseFixerModel, pinnedIdx),
              modelId: MODEL,
              history: warmOut.messages,
              system: CODING_SYSTEM,
              tools: codingTools,
              maxTurns: 8,
              prompt: gatePlan.fixPrompt,
              execute: runWithExec(writeExec),
              onTurn: ({ response }) => {
                recordUsage(response.usage, response.model, false);
                trackFixEditTurn(response);
              },
            });
            totalTurns += fixOut.turns;
          }
        }
      } else {
        let rawReviewText = "";
        const revOut = await runAgent({
          model: wrapCachedModel(baseReviewerModel),
          modelId: MODEL,
          system: FRESH_REVIEW_SYSTEM,
          tools: readTools,
          maxTurns: 10,
          prompt: reviewPrompt,
          execute: runWithExec(readExec),
          onTurn: ({ response }) => {
            recordUsage(response.usage, response.model, true);
            const t = textOf(response);
            if (t) rawReviewText = t;
          },
        });
        totalTurns += revOut.turns;

        let mergePrompt: string;
        if (opts.arm === "fresh-branch-prose-split") {
          const summaryResp = await baseSummaryModel({
            model: MODEL,
            max_tokens: 1200,
            system: "You are summarizing an isolated code review branch back to the coding branch.",
            messages: [{ role: "user", content: buildProseSummaryPrompt(rawReviewText || "(no review text)") }],
          });
          totalTurns += 1;
          recordUsage(summaryResp.usage, summaryResp.model, false);
          const summaryText = textOf(summaryResp) || rawReviewText;
          mergePrompt = `${summaryText}\n\n${REVIEW_FIX_FINDINGS_PROMPT}`;
        } else {
          mergePrompt = [
            "An independent code review returned the following feedback on your branch:",
            "",
            rawReviewText || "(no review text)",
            "",
            "Address any issues raised above and run `run_smoke_tests`. If the review found no blocking defects, make no code edits and run `run_smoke_tests`.",
          ].join("\n");
        }

        const fixOut = await runAgent({
          model: wrapCachedModel(baseFixerModel, pinnedIdx),
          modelId: MODEL,
          history: warmOut.messages,
          system: CODING_SYSTEM,
          tools: codingTools,
          maxTurns: 8,
          prompt: mergePrompt,
          execute: runWithExec(writeExec),
          onTurn: ({ response }) => {
            recordUsage(response.usage, response.model, false);
            trackFixEditTurn(response);
          },
        });
        totalTurns += fixOut.turns;
      }
    }

    const finalCheck = opts.scenario.grade(ws);
    const pass = incompleteSubmission ? false : finalCheck.ok;
    const reason = incompleteSubmission ? "reviewer did not call submit_review" : finalCheck.reason;

    return {
      arm: opts.arm,
      scenario: opts.scenario.id,
      pass,
      initial_pass: initialPass,
      fixed_bug: !initialPass && pass,
      broke_passing: initialPass && !pass,
      fix_turns: fixTurns,
      review_cache_read_tokens: reviewCacheReadTokens,
      turns: totalTurns,
      tool_calls: toolCalls,
      total_input_tokens: totalInputTokens,
      ...(!pass && reason ? { reason } : {}),
      api_usd: Number(totalCost.toFixed(6)),
      wall_s: Number(((performance.now() - t0) / 1000).toFixed(2)),
      denials,
      errors,
    };
  } finally {
    ws.cleanup();
  }
}

export async function runReviewBranchSweep(opts: {
  runs: number;
  arms?: readonly ReviewBranchArm[];
  scenarios?: readonly ReviewBranchScenario[];
  modelOverride?: Model;
  emit?: (line: string) => void;
}): Promise<{ rows: ReviewBranchRow[]; totalUsd: number }> {
  const arms = opts.arms ?? REVIEW_BRANCH_ARMS;
  const scenarios = opts.scenarios ?? REVIEW_BRANCH_SCENARIOS;
  const emit = opts.emit ?? ((line: string) => console.log(line));
  const today = new Date().toISOString().slice(0, 10);

  emit(
    `# review-branch-sc020 · date=${today} · model=${MODEL} · arms=${arms.join(",")} · scenarios=${scenarios.length} · runs=${opts.runs}`,
  );

  const rows: ReviewBranchRow[] = [];
  let totalUsd = 0;

  for (let batch = 1; batch <= opts.runs; batch++) {
    for (const scenario of scenarios) {
      for (const arm of arms) {
        const res = await runReviewBranchTrial({
          arm,
          scenario,
          trialTag: `b${batch}-${scenario.id}-${arm}`,
          modelOverride: opts.modelOverride,
        });
        totalUsd += res.api_usd;
        const row: ReviewBranchRow = { batch, ...res };
        rows.push(row);
        emit(`RIOJA_ROW ${JSON.stringify(row)}`);
      }
    }
  }

  for (const arm of arms) {
    const ar = rows.filter((r) => r.arm === arm);
    const pass = ar.filter((r) => r.pass).length;
    const initFail = ar.filter((r) => !r.initial_pass).length;
    const initPass = ar.filter((r) => r.initial_pass).length;
    const fixed = ar.filter((r) => r.fixed_bug).length;
    const broke = ar.filter((r) => r.broke_passing).length;
    const avgCacheRead = Math.round(
      ar.reduce((s, r) => s + r.review_cache_read_tokens, 0) / Math.max(1, ar.length),
    );
    const avgFixTurns = (ar.reduce((s, r) => s + r.fix_turns, 0) / Math.max(1, ar.length)).toFixed(2);
    emit(
      `# summary arm=${arm} pass=${pass}/${ar.length} fixedBug=${fixed}/${initFail} brokePassing=${broke}/${initPass} avgReviewCacheRead=${avgCacheRead} avgFixTurns=${avgFixTurns}`,
    );
  }

  emit(`RIOJA_SPENT_USD=${totalUsd.toFixed(6)}`);
  return { rows, totalUsd };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      runs: { type: "string", default: "5" },
      arms: { type: "string", default: REVIEW_BRANCH_ARMS.join(",") },
      log: { type: "string" },
    },
  });
  const runs = Math.max(1, Number.parseInt(values.runs, 10) || 5);
  const arms = values.arms.split(",").map((s) => s.trim()).filter(Boolean) as ReviewBranchArm[];
  for (const a of arms) {
    if (!REVIEW_BRANCH_ARMS.includes(a)) {
      throw new Error(`Unknown arm "${a}". Allowed: ${REVIEW_BRANCH_ARMS.join(", ")}`);
    }
  }
  if (arms.length === 0) throw new Error("At least one arm is required.");
  const logPath = values.log ? resolve(values.log) : null;
  if (logPath) {
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(logPath, "", "utf8");
  }
  const emit = (line: string) => {
    console.log(line);
    if (logPath) appendFileSync(logPath, `${line}\n`, "utf8");
  };
  await runReviewBranchSweep({ runs, arms, emit });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
