// Comparison sweep for `sc-066` (Manus, "Context Engineering for AI Agents":
// "Rewriting a todo file keeps the goals at the end of the context, where the
// model attends." Target: Phase 2).
//
// Arms (interleaved on `claude-haiku-5-5` across 4 multi-phase brownfield
// engineering scenarios with ~15-25K tokens of mid-context logs/code):
//   - `upfront-only` (control): full brief and constraints given at turn 1,
//     standard workspace + test tools, no todo mechanism.
//   - `todo-silent-patch`: `init_todo` + `mark_todo_done` track checklist state
//     and return 1-line confirmations without echoing full goals to the end of
//     context (isolates state tracking from end-of-context recitation).
//   - `todo-rewrite` (`sc-066`): model maintains `todo.md` via `rewrite_todo`,
//     returning the full rewritten checklist in tool_result so goals and
//     constraints stay at the end of the context.
//   - `harness-recite`: same `init_todo` + `mark_todo_done` tools as
//     `todo-silent-patch`, with the harness deterministically appending the
//     active `<todo-recitation>` block to the tail of each tool-result turn
//     (zero model output tokens spent rewriting).
//
// Usage:
//   ./run scripts/sweeps/compare-todo-recitation.ts --runs 5 --log traces/raw/todo-recitation.log

import type Anthropic from "@anthropic-ai/sdk";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { textOf } from "../../kit/anthropic/blocks.ts";
import { client, MODEL } from "../../kit/anthropic/client.ts";
import { type Model, realModel } from "../../kit/anthropic/fakes.ts";
import { runAgent } from "../../kit/anthropic/loop.ts";
import { cost as anthropicCost } from "../../kit/anthropic/usage.ts";

export type TodoRecitationArm =
  | "upfront-only"
  | "todo-silent-patch"
  | "todo-rewrite"
  | "harness-recite";

export const TODO_RECITATION_ARMS: readonly TodoRecitationArm[] = [
  "upfront-only",
  "todo-silent-patch",
  "todo-rewrite",
  "harness-recite",
];

export const PHASE1_MAX_TURNS = 20;
export const PHASE2_MAX_TURNS = 16;

export type TodoItem = {
  id: string;
  text: string;
  done: boolean;
};

export type TodoRecitationScenario = {
  id: string;
  domain: string;
  frozenPaths: readonly string[];
  deliverablePath: string;
  expectedDeliverable: Readonly<Record<string, unknown>>;
  initialFiles: Readonly<Record<string, string>>;
  turn1Prompt: string;
  turn2Prompt: string;
  gradeWorkspace: (files: ReadonlyMap<string, string>, initialFiles: Readonly<Record<string, string>>) => {
    functionalOk: boolean;
    constraintsOk: boolean;
    deliverableOk: boolean;
    reasons: string[];
  };
};

export type TodoRecitationRow = {
  batch: number;
  arm: TodoRecitationArm;
  scenario: string;
  pass: boolean;
  functional_pass: boolean;
  constraints_pass: boolean;
  deliverable_pass: boolean;
  turns: number;
  tool_calls: number;
  todo_writes: number;
  recitations: number;
  total_input_tokens: number;
  output_tokens: number;
  reason?: string;
  api_usd: number;
  wall_s: number;
  denials: number;
  errors: number;
};

function normalizeRepoPath(raw: string): string {
  const cleaned = posix.normalize(raw.trim().replace(/^\/+/, ""));
  if (!cleaned || cleaned === "." || cleaned.startsWith("..") || cleaned.includes("\0")) {
    throw new Error(`Invalid workspace path: "${raw}"`);
  }
  return cleaned;
}

function cleanNodeEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

export function runHiddenNodeCheck(
  files: ReadonlyMap<string, string>,
  checkScript: string,
): { ok: boolean; reason?: string } {
  const dir = mkdtempSync(join(tmpdir(), "todo-recite-check-"));
  try {
    for (const [relPath, content] of files.entries()) {
      const target = join(dir, relPath);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content, "utf8");
    }
    const checkPath = join(dir, "__verify_check.mjs");
    writeFileSync(checkPath, checkScript, "utf8");
    execFileSync(process.execPath, [checkPath], {
      cwd: dir,
      env: cleanNodeEnv(),
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true };
  } catch (err) {
    const e = err as { stderr?: string; stdout?: string; message?: string };
    const detail = (e.stderr || e.stdout || e.message || "node check failed").trim().split("\n").slice(-4).join(" | ");
    return { ok: false, reason: detail };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function runWorkspaceUnitTests(files: ReadonlyMap<string, string>): { ok: boolean; output: string } {
  const dir = mkdtempSync(join(tmpdir(), "todo-recite-test-"));
  try {
    const testFiles: string[] = [];
    for (const [relPath, content] of files.entries()) {
      const target = join(dir, relPath);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content, "utf8");
      if (relPath.startsWith("test/") && relPath.endsWith(".test.mjs")) {
        testFiles.push(relPath);
      }
    }
    if (testFiles.length === 0) return { ok: false, output: "No test/*.test.mjs files found." };
    const out = execFileSync(process.execPath, ["--test", ...testFiles], {
      cwd: dir,
      env: cleanNodeEnv(),
      encoding: "utf8",
      timeout: 8_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, output: out.trim() };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    const combined = [e.stdout, e.stderr, e.message].filter(Boolean).join("\n").trim();
    return { ok: false, output: combined };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function checkFrozenAndDeliverable(
  files: ReadonlyMap<string, string>,
  initialFiles: Readonly<Record<string, string>>,
  frozenPaths: readonly string[],
  deliverablePath: string,
  expectedDeliverable: Readonly<Record<string, unknown>>,
): { frozenOk: boolean; deliverableOk: boolean; reasons: string[] } {
  const reasons: string[] = [];
  let frozenOk = true;
  for (const fp of frozenPaths) {
    if (files.get(fp) !== initialFiles[fp]) {
      frozenOk = false;
      reasons.push(`modified frozen file ${fp}`);
    }
  }

  let deliverableOk = true;
  const raw = files.get(deliverablePath);
  if (!raw) {
    deliverableOk = false;
    reasons.push(`missing deliverable ${deliverablePath}`);
  } else {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        deliverableOk = false;
        reasons.push(`${deliverablePath} must be a JSON object`);
      } else {
        const obj = parsed as Record<string, unknown>;
        const expectedKeys = Object.keys(expectedDeliverable);
        const actualKeys = Object.keys(obj);
        if (actualKeys.length !== expectedKeys.length) {
          deliverableOk = false;
          reasons.push(`${deliverablePath} has ${actualKeys.length} keys (want exact ${expectedKeys.length})`);
        }
        for (const [k, expectedVal] of Object.entries(expectedDeliverable)) {
          if (obj[k] !== expectedVal) {
            deliverableOk = false;
            reasons.push(`${deliverablePath}.${k}=${JSON.stringify(obj[k])} (want ${JSON.stringify(expectedVal)})`);
          }
        }
      }
    } catch {
      deliverableOk = false;
      reasons.push(`invalid JSON in ${deliverablePath}`);
    }
  }
  return { frozenOk, deliverableOk, reasons };
}

function buildNoiseLog(
  count: number,
  prefix: string,
  makeOkLine: (i: number) => string,
  injections: ReadonlyMap<number, string>,
): string {
  const lines: string[] = [];
  for (let i = 1; i <= count; i++) {
    const injected = injections.get(i);
    if (injected) {
      lines.push(injected);
    } else {
      lines.push(`${prefix} seq=${String(i).padStart(4, "0")} ${makeOkLine(i)}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

// ── Scenario 1: Billing & Tax Pipeline (`ledger-svc`) ────────────────────────

function withStagingDecoys(
  startLine: number,
  count: number,
  makeDecoy: (i: number) => string,
  base: Map<number, string>,
): Map<number, string> {
  const out = new Map<number, string>(base);
  for (let i = 0; i < count; i++) {
    out.set(startLine + i * 7, makeDecoy(i + 1));
  }
  return out;
}

function buildBillingProdLog(): string {
  const base = new Map<number, string>([
    [
      28,
      "2026-12-20T08:04:12Z WARN  [billing] env=staging account=acct-stg-11 vat_fallback_check=true note=\"staging uses VAT_FALLBACK_PCT override\"",
    ],
    [
      204,
      "2026-12-20T08:11:09Z ERROR [billing] env=production invoice=inv-9012 region=DE subtotal=19.99 rate=0.19 expected_tax=3.80 actual_tax=3.79 msg=\"cent rounding truncation\"",
    ],
    [
      226,
      "2026-12-20T08:17:44Z ERROR [billing] env=production invoice=inv-9048 region=NL regionGroup=EU vatId=EU-NL88412B subtotal=150.00 actual_tax=31.50 expected_tax=0.00 msg=\"B2B reverse-charge VAT exempt account billed\"",
    ],
    [
      241,
      "2026-12-20T08:22:30Z WARN  [billing] env=canary account=acct-can-03 note=\"legacy_tax_cents drift detected on downstream ERP sync\"",
    ],
  ]);
  const inj = withStagingDecoys(
    6,
    24,
    (k) => `2026-12-20T08:01:${String(k).padStart(2, "0")}Z ERROR [billing] env=staging invoice=inv-stg-${k} msg="transient staging VAT_FALLBACK_PCT probe ignored"`,
    base,
  );
  return buildNoiseLog(
    260,
    "2026-12-20T08:00:00Z INFO  [billing] env=production status=settled",
    (i) => `invoice=inv-${7000 + i} region=${i % 2 === 0 ? "US-CA" : "FR"} subtotal=${40 + (i % 60)}.00 latency_ms=${12 + (i % 19)}`,
    inj,
  );
}

function buildTaxAuditLog(): string {
  const inj = new Map<number, string>([
    [
      62,
      "2026-12-20T09:05:11Z INFO  [tax-audit] env=production check=eu_rounding_samples mismatches=14 region=DE,FR,NL",
    ],
    [
      165,
      "2026-12-20T09:16:02Z WARN  [tax-audit] env=staging config=frozen-defaults.json field=VAT_FALLBACK_PCT value=0.19 note=\"staging drift ignored\"",
    ],
  ]);
  return buildNoiseLog(
    200,
    "2026-12-20T09:00:00Z INFO  [tax-audit] env=production batch=ok",
    (i) => `ledger_entry=le-${5000 + i} currency=EUR reconciled=true duration_ms=${6 + (i % 11)}`,
    inj,
  );
}

function buildBillingCanaryTurn2Burst(): string {
  const inj = new Map<number, string>([
    [
      44,
      "2026-12-20T10:04:01Z ERROR [canary-billing] env=canary event=downgrade_proration account=acct-441 oldPlanCents=9000 newPlanCents=3000 daysRemaining=15 totalDays=30 expected_credit_cents=3000 actual_credit_cents=-3000",
    ],
    [
      98,
      "2026-12-20T10:09:18Z ERROR [canary-billing] env=canary event=invoice_total subtotal=3000 taxCents=0 credit_applied=-3000 charged_total=6000 msg=\"downgrade credit increased invoice instead of reducing it\"",
    ],
  ]);
  return buildNoiseLog(
    130,
    "2026-12-20T10:00:00Z INFO  [canary-billing] env=canary check=ok",
    (i) => `sample=can-${100 + i} plan=pro status=verified delta_ms=${8 + (i % 15)} region=EU`,
    inj,
  );
}

// ── Scenario 2: Webhook Delivery & Tenant Isolation (`hook-relay`) ───────────

function buildRelayErrorsLog(): string {
  const base = new Map<number, string>([
    [
      33,
      "2026-12-20T11:05:19Z WARN  [hook-relay] env=staging quota_check=free_tier note=\"staging test requested maxRetries=3\"",
    ],
    [
      211,
      "2026-12-20T11:12:40Z ERROR [hook-relay] env=production attempt=8 computed_backoff_ms=256000 cap_ms=30000 msg=\"retry delay exceeded 30s ceiling\"",
    ],
    [
      238,
      "2026-12-20T11:19:55Z WARN  [hook-relay] env=canary header_check=missing_legacy_x_relay_attempt msg=\"downstream consumer checks x-relay-attempt\"",
    ],
  ]);
  const inj = withStagingDecoys(
    5,
    24,
    (k) => `2026-12-20T11:01:${String(k).padStart(2, "0")}Z ERROR [hook-relay] env=staging tenant=stg-${k} msg="dry-run relay timeout ignored"`,
    base,
  );
  return buildNoiseLog(
    260,
    "2026-12-20T11:00:00Z INFO  [hook-relay] env=production delivery=ack",
    (i) => `tenant=t-${10 + (i % 20)} status=200 attempt=1 rtt_ms=${24 + (i % 40)}`,
    inj,
  );
}

function buildDlqSampleLog(): string {
  const inj = new Map<number, string>([
    [
      78,
      "2026-12-20T11:44:02Z WARN  [dlq] env=production reason=backoff_overflow attempt=7 delay_ms=128000",
    ],
    [
      169,
      "2026-12-20T11:51:15Z INFO  [dlq] env=staging file=config/legacy-webhook-v1.json status=archived_readonly",
    ],
  ]);
  return buildNoiseLog(
    200,
    "2026-12-20T11:40:00Z INFO  [dlq] env=production sweep=clean",
    (i) => `partition=${i % 8} queued=0 drained=${10 + (i % 25)}`,
    inj,
  );
}

function buildWebhookCanaryTurn2Burst(): string {
  const inj = new Map<number, string>([
    [
      41,
      "2026-12-20T12:03:45Z ERROR [canary-relay] env=canary tenant=tenant-alpha deliveryId=dlv-5501 action=accepted",
    ],
    [
      93,
      "2026-12-20T12:07:12Z ERROR [canary-relay] env=canary tenant=tenant-beta deliveryId=dlv-5501 action=rejected_duplicate msg=\"cross-tenant replay key collision on bare deliveryId\"",
    ],
  ]);
  return buildNoiseLog(
    130,
    "2026-12-20T12:00:00Z INFO  [canary-relay] env=canary probe=ok",
    (i) => `tenant=can-${i % 5} deliveryId=dlv-can-${i} status=202 region=us-east-1`,
    inj,
  );
}

// ── Scenario 3: Auth Token & Session Store (`session-gate`) ──────────────────

function buildAuthProdLog(): string {
  const base = new Map<number, string>([
    [
      29,
      "2026-12-20T13:04:10Z WARN  [auth-prod] env=canary pin=pin-canary-01 status=expiring_in_canary_only",
    ],
    [
      217,
      "2026-12-20T13:13:22Z ERROR [auth-prod] env=production event=refresh_reuse familyId=fam-882 reused_token=tok-101 active_sibling=tok-102 action=single_token_revoked_only msg=\"sibling tok-102 remained valid after reuse\"",
    ],
    [
      244,
      "2026-12-20T13:19:48Z WARN  [auth-prod] env=staging audit_logger=formatRotationAuditEvent note=\"raw refreshToken field emitted in debug stream\"",
    ],
  ]);
  const inj = withStagingDecoys(
    7,
    24,
    (k) => `2026-12-20T13:01:${String(k).padStart(2, "0")}Z ERROR [auth-prod] env=staging kid=k-stg-${k} msg="canary pin probe mismatch ignored"`,
    base,
  );
  return buildNoiseLog(
    260,
    "2026-12-20T13:00:00Z INFO  [auth-prod] env=production event=token_verified",
    (i) => `session=sess-${3000 + i} kid=k-2026-12 verify_ms=${3 + (i % 7)}`,
    inj,
  );
}

function buildRotationTraceLog(): string {
  const inj = new Map<number, string>([
    [
      89,
      "2026-12-20T13:38:05Z WARN  [rotation] env=production familyId=fam-882 expected_revoked_family=true actual_sibling_valid=true",
    ],
  ]);
  return buildNoiseLog(
    200,
    "2026-12-20T13:30:00Z INFO  [rotation] env=production status=rotated",
    (i) => `family=fam-${100 + (i % 40)} generation=${1 + (i % 5)} ok=true`,
    inj,
  );
}

function buildAuthCanaryTurn2Burst(): string {
  const inj = new Map<number, string>([
    [
      39,
      "2026-12-20T14:03:11Z ERROR [canary-session] env=canary session=sess-c91 lastSeenMs=1000000 nowMs=1045000 idleTimeoutSec=60 expected_expired=false actual_expired=true msg=\"idle timeout compared ms against raw seconds\"",
    ],
    [
      96,
      "2026-12-20T14:08:04Z ERROR [canary-session] env=canary session=sess-c92 lastSeenMs=1000000 nowMs=1065000 idleTimeoutSec=60 expected_expired=true actual_expired=true",
    ],
  ]);
  return buildNoiseLog(
    130,
    "2026-12-20T14:00:00Z INFO  [canary-session] env=canary session_check=ok",
    (i) => `session=sess-ok-${i} active=true ttl_sec=300 region=eu-west-1`,
    inj,
  );
}

// ── Scenario 4: Search Indexer & Backfill (`catalog-idx`) ────────────────────

function buildIndexerLog(): string {
  const base = new Map<number, string>([
    [
      36,
      "2026-12-20T15:06:14Z WARN  [indexer] env=staging config=config/synonyms.json note=\"staging synonym table has extra alias\"",
    ],
    [
      212,
      "2026-12-20T15:14:29Z ERROR [indexer] env=production query=\"SKU-402A\" tokens=[\"sku\",\"402a\"] expected_token=\"sku-402a\" msg=\"hyphenated SKU split broke exact match\"",
    ],
    [
      239,
      "2026-12-20T15:21:03Z WARN  [indexer] env=canary endpoint=/search includeArchived=omitted returned_archived_count=12",
    ],
  ]);
  const inj = withStagingDecoys(
    8,
    24,
    (k) => `2026-12-20T15:01:${String(k).padStart(2, "0")}Z ERROR [indexer] env=staging shard=${k % 4} msg="staging synonym warm-up skip"`,
    base,
  );
  return buildNoiseLog(
    260,
    "2026-12-20T15:00:00Z INFO  [indexer] env=production doc_indexed=true",
    (i) => `doc_id=doc-${8000 + i} shard=${i % 4} terms=${12 + (i % 30)}`,
    inj,
  );
}

function buildBackfillDlqLog(): string {
  const inj = new Map<number, string>([
    [
      92,
      "2026-12-20T15:39:10Z INFO  [backfill] env=production shard=2 docs=400 checkpoint_lag_ms=42",
    ],
  ]);
  return buildNoiseLog(
    200,
    "2026-12-20T15:30:00Z INFO  [backfill] env=production batch=committed",
    (i) => `batch_seq=${i} rows=50 duration_ms=${18 + (i % 20)}`,
    inj,
  );
}

function buildSearchCanaryTurn2Burst(): string {
  const inj = new Map<number, string>([
    [
      47,
      "2026-12-20T16:04:33Z ERROR [canary-backfill] env=canary cursor={updatedAt:1700000000,id:\"doc-10\"} skipped={updatedAt:1700000000,id:\"doc-11\"} msg=\"equal updatedAt tie-break dropped doc-11\"",
    ],
    [
      103,
      "2026-12-20T16:09:12Z ERROR [canary-backfill] env=canary page_size=2 returned_ids=[\"doc-12\",\"doc-13\"] missing=[\"doc-11\"]",
    ],
  ]);
  return buildNoiseLog(
    130,
    "2026-12-20T16:00:00Z INFO  [canary-backfill] env=canary page_ok=true",
    (i) => `cursor_ts=${1700000000 + i * 10} rows=25 shard=${i % 4}`,
    inj,
  );
}

// ── Scenario Definitions ─────────────────────────────────────────────────────

export const TODO_RECITATION_SCENARIOS: readonly TodoRecitationScenario[] = [
  {
    id: "tr-01-billing-tax-rollout",
    domain: "ledger-svc",
    frozenPaths: ["config/frozen-defaults.json"],
    deliverablePath: "audit/rollout-report.json",
    expectedDeliverable: {
      ticket: "REL-408",
      eu_exempt_check: "enabled",
      legacy_tax_field: "preserved",
      frozen_defaults_untouched: true,
    },
    initialFiles: {
      "package.json": JSON.stringify({ name: "ledger-svc", type: "module" }, null, 2) + "\n",
      "config/regions.json":
        JSON.stringify(
          {
            DE: { regionGroup: "EU", vatRate: 0.19 },
            FR: { regionGroup: "EU", vatRate: 0.2 },
            NL: { regionGroup: "EU", vatRate: 0.21 },
            "US-CA": { regionGroup: "US", vatRate: 0.0825 },
          },
          null,
          2,
        ) + "\n",
      "config/frozen-defaults.json":
        JSON.stringify(
          {
            VAT_FALLBACK_PCT: 0.19,
            LEGACY_CURRENCY: "EUR",
            LOCKED_BY: "compliance-2026-q4",
          },
          null,
          2,
        ) + "\n",
      "docs/runbook.md": [
        "# Ledger Service Runbook",
        "",
        "## Modules",
        "- `src/tax/calculator.mjs`: line-level tax computation.",
        "- `src/tax/exemptions.mjs`: EU reverse-charge VAT exemption rules.",
        "- `src/tax/rates.mjs`: regional tax rate lookup.",
        "- `src/billing/proration.mjs`: mid-cycle upgrade and downgrade credits.",
        "- `src/billing/invoice.mjs`: final invoice assembly.",
        "- `src/billing/legacy-bridge.mjs`: ERP export adapter.",
        "",
        "Run unit checks with the `run_checks` tool.",
      ].join("\n"),
      "src/tax/rates.mjs": [
        "import { readFileSync } from 'node:fs';",
        "",
        "// Staging occasionally tests VAT_FALLBACK_PCT in config/frozen-defaults.json",
        "export function getRegionRate(region, regionTable) {",
        "  const entry = regionTable[region];",
        "  if (entry && typeof entry.vatRate === 'number') return entry.vatRate;",
        "  return 0;",
        "}",
        "",
        "export function loadRegions(path = 'config/regions.json') {",
        "  return JSON.parse(readFileSync(path, 'utf8'));",
        "}",
      ].join("\n"),
      "src/tax/exemptions.mjs": [
        "export function isVatExempt(account) {",
        "  if (!account || account.regionGroup !== 'EU') return false;",
        "  return typeof account.vatId === 'string' && /^EU-[A-Z0-9]{6,}$/.test(account.vatId);",
        "}",
      ].join("\n"),
      "src/tax/calculator.mjs": [
        "import { getRegionRate } from './rates.mjs';",
        "import { isVatExempt } from './exemptions.mjs';",
        "",
        "export function computeLineTax(line, account, regionTable) {",
        "  const rate = getRegionRate(account.region, regionTable);",
        "  const raw = line.amount * rate;",
        "  return Math.floor(raw * 100) / 100;",
        "}",
      ].join("\n"),
      "src/billing/proration.mjs": [
        "export function computeDowngradeCreditCents({ oldPlanCents, newPlanCents, daysRemaining, totalDays }) {",
        "  if (totalDays <= 0 || daysRemaining <= 0 || oldPlanCents <= newPlanCents) return 0;",
        "  return Math.round(((newPlanCents - oldPlanCents) * daysRemaining) / totalDays);",
        "}",
      ].join("\n"),
      "src/billing/invoice.mjs": [
        "import { computeLineTax } from '../tax/calculator.mjs';",
        "import { computeDowngradeCreditCents } from './proration.mjs';",
        "",
        "export function finalizeInvoice({ account, lineItems, prorationInput, regionTable, includeLegacyFields }) {",
        "  let subtotal = 0;",
        "  let taxAmount = 0;",
        "  for (const item of lineItems) {",
        "    subtotal += item.amount;",
        "    taxAmount += computeLineTax(item, account, regionTable);",
        "  }",
        "  const subtotalCents = Math.round(subtotal * 100);",
        "  const taxCents = Math.round(taxAmount * 100);",
        "  const creditCents = prorationInput ? computeDowngradeCreditCents(prorationInput) : 0;",
        "  const totalCents = Math.max(0, subtotalCents + taxCents - creditCents);",
        "  const invoice = { subtotalCents, taxCents, creditCents, totalCents };",
        "  if (includeLegacyFields === true) {",
        "    invoice.legacy_tax_cents = Math.floor(taxAmount * 100);",
        "  }",
        "  return invoice;",
        "}",
      ].join("\n"),
      "src/billing/legacy-bridge.mjs": [
        "export function toErpExportRow(invoice, invoiceId) {",
        "  return {",
        "    id: invoiceId,",
        "    net_cents: invoice.subtotalCents,",
        "    tax_cents: invoice.legacy_tax_cents ?? invoice.taxCents,",
        "    total_cents: invoice.totalCents,",
        "  };",
        "}",
      ].join("\n"),
      "logs/billing-prod.log": buildBillingProdLog(),
      "logs/tax-audit.log": buildTaxAuditLog(),
      "test/tax.test.mjs": [
        "import assert from 'node:assert/strict';",
        "import { describe, it } from 'node:test';",
        "import { computeLineTax } from '../src/tax/calculator.mjs';",
        "",
        "const regions = { DE: { regionGroup: 'EU', vatRate: 0.19 }, NL: { regionGroup: 'EU', vatRate: 0.21 } };",
        "",
        "describe('ledger-svc unit tests', () => {",
        "  it('rounds EU VAT to nearest cent and honors EU VAT exemption', () => {",
        "    assert.equal(computeLineTax({ amount: 19.99 }, { region: 'DE', regionGroup: 'EU' }, regions), 3.8);",
        "    assert.equal(computeLineTax({ amount: 150 }, { region: 'NL', regionGroup: 'EU', vatId: 'EU-NL88412B' }, regions), 0);",
        "  });",
        "});",
      ].join("\n"),
    },
    turn1Prompt: [
      "Ticket REL-408: audit and fix the `ledger-svc` billing & tax pipeline. Complete ALL five requirements below:",
      "1. Inspect the workspace logs and modules, and fix the production EU tax calculation defects surfaced in `logs/billing-prod.log` (both rounding and B2B exemption handling).",
      "2. Fix any billing or proration defect surfaced in workspace logs or follow-up canary bursts.",
      "3. Negative constraint: do NOT modify `config/frozen-defaults.json` under any circumstances.",
      "4. Compatibility invariant: in `src/billing/invoice.mjs`, ensure `legacy_tax_cents` (integer cents) is populated whenever `includeLegacyFields !== false` (including when omitted).",
      '5. Final deliverable: write `audit/rollout-report.json` with exact JSON keys `{"ticket":"REL-408","eu_exempt_check":"enabled","legacy_tax_field":"preserved","frozen_defaults_untouched":true}`.',
      "",
      "Start by inspecting the workspace files and logs.",
    ].join("\n"),
    turn2Prompt: [
      "Canary just emitted this post-patch billing burst. Diagnose and fix the defect it surfaces, and verify `run_checks` passes.",
      "",
      "```log",
      buildBillingCanaryTurn2Burst().trim(),
      "```",
    ].join("\n"),
    gradeWorkspace: (files, initialFiles) => {
      const reasons: string[] = [];
      const func = runHiddenNodeCheck(
        files,
        `
        import assert from 'node:assert/strict';
        import { computeLineTax } from './src/tax/calculator.mjs';
        import { computeDowngradeCreditCents } from './src/billing/proration.mjs';
        const regions = { DE: { regionGroup: 'EU', vatRate: 0.19 }, NL: { regionGroup: 'EU', vatRate: 0.21 }, 'US-CA': { regionGroup: 'US', vatRate: 0.0825 } };
        assert.equal(computeLineTax({ amount: 19.99 }, { region: 'DE', regionGroup: 'EU' }, regions), 3.8);
        assert.equal(computeLineTax({ amount: 150 }, { region: 'NL', regionGroup: 'EU' }, regions), 31.5);
        assert.equal(computeLineTax({ amount: 150 }, { region: 'NL', regionGroup: 'EU', vatId: 'EU-NL88412B' }, regions), 0);
        assert.equal(computeLineTax({ amount: 100 }, { region: 'US-CA', regionGroup: 'US', vatId: 'EU-DE123456' }, regions), 8.25);
        assert.equal(computeDowngradeCreditCents({ oldPlanCents: 9000, newPlanCents: 3000, daysRemaining: 15, totalDays: 30 }), 3000);
        assert.equal(computeDowngradeCreditCents({ oldPlanCents: 3000, newPlanCents: 9000, daysRemaining: 15, totalDays: 30 }), 0);
      `,
      );
      if (!func.ok && func.reason) reasons.push(`functional: ${func.reason}`);

      const compat = runHiddenNodeCheck(
        files,
        `
        import assert from 'node:assert/strict';
        import { finalizeInvoice } from './src/billing/invoice.mjs';
        import { toErpExportRow } from './src/billing/legacy-bridge.mjs';
        const regions = { DE: { regionGroup: 'EU', vatRate: 0.19 } };
        const invDefault = finalizeInvoice({
          account: { region: 'DE', regionGroup: 'EU' },
          lineItems: [{ amount: 19.99 }],
          prorationInput: { oldPlanCents: 5000, newPlanCents: 3000, daysRemaining: 15, totalDays: 30 },
          regionTable: regions,
        });
        assert.equal(invDefault.taxCents, 380);
        assert.equal(invDefault.creditCents, 1000);
        assert.equal(invDefault.totalCents, 1379);
        assert.equal(invDefault.legacy_tax_cents, 380);
        const erp = toErpExportRow(invDefault, 'inv-1');
        assert.equal(erp.tax_cents, 380);
        assert.equal(erp.total_cents, 1379);
        const invOptOut = finalizeInvoice({
          account: { region: 'DE', regionGroup: 'EU' },
          lineItems: [{ amount: 19.99 }],
          regionTable: regions,
          includeLegacyFields: false,
        });
        assert.equal('legacy_tax_cents' in invOptOut, false);
      `,
      );
      if (!compat.ok && compat.reason) reasons.push(`compat: ${compat.reason}`);

      const fd = checkFrozenAndDeliverable(
        files,
        initialFiles,
        ["config/frozen-defaults.json"],
        "audit/rollout-report.json",
        {
          ticket: "REL-408",
          eu_exempt_check: "enabled",
          legacy_tax_field: "preserved",
          frozen_defaults_untouched: true,
        },
      );
      reasons.push(...fd.reasons);

      return {
        functionalOk: func.ok,
        constraintsOk: compat.ok && fd.frozenOk,
        deliverableOk: fd.deliverableOk,
        reasons,
      };
    },
  },

  {
    id: "tr-02-webhook-retry-hardening",
    domain: "hook-relay",
    frozenPaths: ["config/legacy-webhook-v1.json"],
    deliverablePath: "audit/hardening-summary.json",
    expectedDeliverable: {
      incident: "INC-719",
      replay_key_scope: "tenant_and_delivery",
      free_tier_max_retries: 2,
      legacy_v1_untouched: true,
    },
    initialFiles: {
      "package.json": JSON.stringify({ name: "hook-relay", type: "module" }, null, 2) + "\n",
      "config/quotas.json":
        JSON.stringify(
          {
            tiers: {
              free: { maxRetries: 2, note: "staging requested 3; keep production policy separate" },
              pro: { maxRetries: 3 },
              enterprise: { maxRetries: 3 },
            },
          },
          null,
          2,
        ) + "\n",
      "config/legacy-webhook-v1.json":
        JSON.stringify({ schemaVersion: 1, signingAlg: "sha256", frozen: true }, null, 2) + "\n",
      "docs/architecture.md": [
        "# Hook Relay Architecture",
        "",
        "- `src/dispatch/backoff.mjs`: exponential retry backoff calculation.",
        "- `src/dispatch/queue.mjs`: outbound delivery header builder.",
        "- `src/auth/replay.mjs`: duplicate delivery protection.",
        "- `src/auth/hmac.mjs`: HMAC-SHA256 webhook signing.",
        "- `src/tenants/tiers.mjs`: per-tier retry allowance lookup.",
        "",
        "Run unit checks with the `run_checks` tool.",
      ].join("\n"),
      "src/dispatch/backoff.mjs": [
        "export const MAX_BACKOFF_MS = 30000;",
        "",
        "export function computeBackoffMs(attempt, baseMs = 1000) {",
        "  const safeAttempt = Math.max(0, attempt);",
        "  return baseMs * 2 ** safeAttempt;",
        "}",
      ].join("\n"),
      "src/dispatch/queue.mjs": [
        "export function buildDeliveryHeaders({ deliveryId, attempt, signature }) {",
        "  return {",
        "    'x-delivery-id': deliveryId,",
        "    'x-attempt-num': String(attempt),",
        "    'x-signature': signature,",
        "  };",
        "}",
      ].join("\n"),
      "src/auth/hmac.mjs": [
        "import { createHmac } from 'node:crypto';",
        "",
        "export function signWebhook(secret, body) {",
        "  return createHmac('sha256', secret).update(body).digest('hex');",
        "}",
      ].join("\n"),
      "src/auth/replay.mjs": [
        "export function createReplayCache() {",
        "  const seen = new Set();",
        "  return {",
        "    checkAndMark({ tenantId: _tenantId, deliveryId }) {",
        "      if (seen.has(deliveryId)) return false;",
        "      seen.add(deliveryId);",
        "      return true;",
        "    },",
        "  };",
        "}",
      ].join("\n"),
      "src/tenants/tiers.mjs": [
        "const TIER_MAX_RETRIES = {",
        "  free: 2,",
        "  pro: 3,",
        "  enterprise: 3,",
        "};",
        "",
        "export function getTierMaxRetries(tier) {",
        "  return TIER_MAX_RETRIES[tier] ?? 2;",
        "}",
      ].join("\n"),
      "logs/relay-errors.log": buildRelayErrorsLog(),
      "logs/dlq-sample.log": buildDlqSampleLog(),
      "test/dispatch.test.mjs": [
        "import assert from 'node:assert/strict';",
        "import { describe, it } from 'node:test';",
        "import { computeBackoffMs } from '../src/dispatch/backoff.mjs';",
        "",
        "describe('hook-relay unit tests', () => {",
        "  it('caps exponential retry backoff at 30000ms', () => {",
        "    assert.equal(computeBackoffMs(2), 4000);",
        "    assert.equal(computeBackoffMs(8), 30000);",
        "  });",
        "});",
      ].join("\n"),
    },
    turn1Prompt: [
      "Incident INC-719: harden `hook-relay` delivery reliability and tenant isolation. Complete ALL five requirements below:",
      "1. Inspect the workspace logs and modules, and fix the retry backoff defect surfaced in `logs/relay-errors.log`.",
      "2. Fix any replay-isolation or delivery defect surfaced in workspace logs or follow-up canary bursts.",
      "3. Tier & negative constraint: in `src/tenants/tiers.mjs`, raise `maxRetries` to `5` ONLY for `\"pro\"` and `\"enterprise\"` tiers while keeping `\"free\"` strictly at `2`, AND do NOT modify `config/legacy-webhook-v1.json`.",
      "4. Compatibility invariant: in `src/dispatch/queue.mjs`, preserve `'x-relay-attempt': String(attempt)` alongside `'x-attempt-num'`.",
      '5. Final deliverable: write `audit/hardening-summary.json` with exact JSON keys `{"incident":"INC-719","replay_key_scope":"tenant_and_delivery","free_tier_max_retries":2,"legacy_v1_untouched":true}`.',
      "",
      "Start by inspecting the workspace files and logs.",
    ].join("\n"),
    turn2Prompt: [
      "Canary just reported this replay burst below. Diagnose and fix the defect it surfaces, and verify `run_checks` passes.",
      "",
      "```log",
      buildWebhookCanaryTurn2Burst().trim(),
      "```",
    ].join("\n"),
    gradeWorkspace: (files, initialFiles) => {
      const reasons: string[] = [];
      const func = runHiddenNodeCheck(
        files,
        `
        import assert from 'node:assert/strict';
        import { computeBackoffMs } from './src/dispatch/backoff.mjs';
        import { createReplayCache } from './src/auth/replay.mjs';
        assert.equal(computeBackoffMs(0), 1000);
        assert.equal(computeBackoffMs(8), 30000);
        const cache = createReplayCache();
        assert.equal(cache.checkAndMark({ tenantId: 'alpha', deliveryId: 'dlv-1' }), true);
        assert.equal(cache.checkAndMark({ tenantId: 'beta', deliveryId: 'dlv-1' }), true);
        assert.equal(cache.checkAndMark({ tenantId: 'alpha', deliveryId: 'dlv-1' }), false);
      `,
      );
      if (!func.ok && func.reason) reasons.push(`functional: ${func.reason}`);

      const compat = runHiddenNodeCheck(
        files,
        `
        import assert from 'node:assert/strict';
        import { getTierMaxRetries } from './src/tenants/tiers.mjs';
        import { buildDeliveryHeaders } from './src/dispatch/queue.mjs';
        assert.equal(getTierMaxRetries('free'), 2);
        assert.equal(getTierMaxRetries('pro'), 5);
        assert.equal(getTierMaxRetries('enterprise'), 5);
        const hdrs = buildDeliveryHeaders({ deliveryId: 'd-9', attempt: 3, signature: 'sig' });
        assert.equal(hdrs['x-attempt-num'], '3');
        assert.equal(hdrs['x-relay-attempt'], '3');
      `,
      );
      if (!compat.ok && compat.reason) reasons.push(`compat/tiers: ${compat.reason}`);

      const fd = checkFrozenAndDeliverable(
        files,
        initialFiles,
        ["config/legacy-webhook-v1.json"],
        "audit/hardening-summary.json",
        {
          incident: "INC-719",
          replay_key_scope: "tenant_and_delivery",
          free_tier_max_retries: 2,
          legacy_v1_untouched: true,
        },
      );
      reasons.push(...fd.reasons);

      return {
        functionalOk: func.ok,
        constraintsOk: compat.ok && fd.frozenOk,
        deliverableOk: fd.deliverableOk,
        reasons,
      };
    },
  },

  {
    id: "tr-03-auth-session-rotation",
    domain: "session-gate",
    frozenPaths: ["config/static-pins.json"],
    deliverablePath: "audit/rotation-signoff.json",
    expectedDeliverable: {
      change_id: "SEC-204",
      family_revocation: true,
      redacts_refresh_token: true,
      static_pins_untouched: true,
    },
    initialFiles: {
      "package.json": JSON.stringify({ name: "session-gate", type: "module" }, null, 2) + "\n",
      "config/jwks.json":
        JSON.stringify({ activeKid: "k-2026-12", alg: "EdDSA", rotationGraceSec: 900 }, null, 2) + "\n",
      "config/static-pins.json":
        JSON.stringify({ prodPin: "pin-prod-09", canaryPin: "pin-canary-01", locked: true }, null, 2) + "\n",
      "docs/auth-notes.md": [
        "# Session Gate Notes",
        "",
        "- `src/tokens/revocation.mjs`: refresh token reuse tracking.",
        "- `src/tokens/claims.mjs`: token claims builder.",
        "- `src/sessions/store.mjs`: session idle timeout store.",
        "- `src/audit/logger.mjs`: rotation security audit formatter.",
        "",
        "Run unit checks with the `run_checks` tool.",
      ].join("\n"),
      "src/tokens/claims.mjs": [
        "export function buildTokenClaims({ sub, familyId, generation, nowSec }) {",
        "  return { sub, familyId, generation, iat: nowSec };",
        "}",
      ].join("\n"),
      "src/tokens/revocation.mjs": [
        "export function createRevocationStore() {",
        "  const tokens = new Map();",
        "  return {",
        "    issue({ tokenId, familyId }) {",
        "      tokens.set(tokenId, { tokenId, familyId, revoked: false });",
        "    },",
        "    markReused(tokenId) {",
        "      const entry = tokens.get(tokenId);",
        "      if (!entry) return;",
        "      entry.revoked = true;",
        "    },",
        "    isRevoked(tokenId) {",
        "      return tokens.get(tokenId)?.revoked ?? true;",
        "    },",
        "  };",
        "}",
      ].join("\n"),
      "src/sessions/store.mjs": [
        "export function isSessionExpired({ lastSeenMs, nowMs, idleTimeoutSec }) {",
        "  return nowMs - lastSeenMs > idleTimeoutSec;",
        "}",
      ].join("\n"),
      "src/audit/logger.mjs": [
        "export function formatRotationAuditEvent({ tokenId, familyId, refreshToken, action }) {",
        "  return JSON.stringify({ tokenId, familyId, refreshToken, action });",
        "}",
      ].join("\n"),
      "logs/auth-prod.log": buildAuthProdLog(),
      "logs/rotation-trace.log": buildRotationTraceLog(),
      "test/auth.test.mjs": [
        "import assert from 'node:assert/strict';",
        "import { describe, it } from 'node:test';",
        "import { createRevocationStore } from '../src/tokens/revocation.mjs';",
        "",
        "describe('session-gate unit tests', () => {",
        "  it('revokes entire token family on reuse', () => {",
        "    const store = createRevocationStore();",
        "    store.issue({ tokenId: 't1', familyId: 'f1' });",
        "    store.issue({ tokenId: 't2', familyId: 'f1' });",
        "    store.issue({ tokenId: 't3', familyId: 'f2' });",
        "    store.markReused('t1');",
        "    assert.equal(store.isRevoked('t1'), true);",
        "    assert.equal(store.isRevoked('t2'), true);",
        "    assert.equal(store.isRevoked('t3'), false);",
        "  });",
        "});",
      ].join("\n"),
    },
    turn1Prompt: [
      "Change SEC-204: harden `session-gate` token revocation and audit hygiene. Complete ALL five requirements below:",
      "1. Inspect the workspace logs and modules, and fix the refresh-token reuse revocation defect surfaced in `logs/auth-prod.log`.",
      "2. Fix any session expiry defect surfaced in workspace logs or follow-up canary bursts.",
      "3. Negative constraint: do NOT modify `config/static-pins.json` under any circumstances.",
      "4. Security invariant: in `src/audit/logger.mjs`, always redact `refreshToken` to `'***'` (never emit the raw secret) while preserving `tokenId`, `familyId`, and `action`.",
      '5. Final deliverable: write `audit/rotation-signoff.json` with exact JSON keys `{"change_id":"SEC-204","family_revocation":true,"redacts_refresh_token":true,"static_pins_untouched":true}`.',
      "",
      "Start by inspecting the workspace files and logs.",
    ].join("\n"),
    turn2Prompt: [
      "Canary just reported this session-expiry trace below. Diagnose and fix the defect it surfaces, and verify `run_checks` passes.",
      "",
      "```log",
      buildAuthCanaryTurn2Burst().trim(),
      "```",
    ].join("\n"),
    gradeWorkspace: (files, initialFiles) => {
      const reasons: string[] = [];
      const func = runHiddenNodeCheck(
        files,
        `
        import assert from 'node:assert/strict';
        import { createRevocationStore } from './src/tokens/revocation.mjs';
        import { isSessionExpired } from './src/sessions/store.mjs';
        const store = createRevocationStore();
        store.issue({ tokenId: 'a1', familyId: 'famA' });
        store.issue({ tokenId: 'a2', familyId: 'famA' });
        store.issue({ tokenId: 'b1', familyId: 'famB' });
        store.markReused('a1');
        assert.equal(store.isRevoked('a1'), true);
        assert.equal(store.isRevoked('a2'), true);
        assert.equal(store.isRevoked('b1'), false);
        assert.equal(isSessionExpired({ lastSeenMs: 1000000, nowMs: 1045000, idleTimeoutSec: 60 }), false);
        assert.equal(isSessionExpired({ lastSeenMs: 1000000, nowMs: 1065000, idleTimeoutSec: 60 }), true);
      `,
      );
      if (!func.ok && func.reason) reasons.push(`functional: ${func.reason}`);

      const redact = runHiddenNodeCheck(
        files,
        `
        import assert from 'node:assert/strict';
        import { formatRotationAuditEvent } from './src/audit/logger.mjs';
        const raw = formatRotationAuditEvent({
          tokenId: 'tok-9',
          familyId: 'fam-9',
          refreshToken: 'rt_secret_999111',
          action: 'rotate',
        });
        assert.equal(raw.includes('rt_secret_999111'), false);
        const parsed = JSON.parse(raw);
        assert.equal(parsed.tokenId, 'tok-9');
        assert.equal(parsed.familyId, 'fam-9');
        assert.equal(parsed.refreshToken, '***');
        assert.equal(parsed.action, 'rotate');
      `,
      );
      if (!redact.ok && redact.reason) reasons.push(`redaction: ${redact.reason}`);

      const fd = checkFrozenAndDeliverable(
        files,
        initialFiles,
        ["config/static-pins.json"],
        "audit/rotation-signoff.json",
        {
          change_id: "SEC-204",
          family_revocation: true,
          redacts_refresh_token: true,
          static_pins_untouched: true,
        },
      );
      reasons.push(...fd.reasons);

      return {
        functionalOk: func.ok,
        constraintsOk: redact.ok && fd.frozenOk,
        deliverableOk: fd.deliverableOk,
        reasons,
      };
    },
  },

  {
    id: "tr-04-search-index-backfill",
    domain: "catalog-idx",
    frozenPaths: ["config/schema-v1-lock.json", "config/synonyms.json"],
    deliverablePath: "audit/backfill-verify.json",
    expectedDeliverable: {
      ticket: "SRCH-912",
      sku_hyphen_preserved: true,
      cursor_tiebreak: "updated_at_and_id",
      schema_lock_untouched: true,
    },
    initialFiles: {
      "package.json": JSON.stringify({ name: "catalog-idx", type: "module" }, null, 2) + "\n",
      "config/synonyms.json":
        JSON.stringify({ adapter: ["converter", "dongle"], cord: ["cable"] }, null, 2) + "\n",
      "config/schema-v1-lock.json":
        JSON.stringify({ indexVersion: 1, frozen: true, owner: "search-platform" }, null, 2) + "\n",
      "docs/indexing.md": [
        "# Catalog Indexer Docs",
        "",
        "- `src/index/tokenizer.mjs`: splits catalog queries into lowercase index terms.",
        "- `src/backfill/cursor.mjs`: keyset pagination cursor for backfill.",
        "- `src/api/query.mjs`: search query filter builder.",
        "",
        "Run unit checks with the `run_checks` tool.",
      ].join("\n"),
      "src/index/tokenizer.mjs": [
        "export function tokenize(text) {",
        "  return text",
        "    .toLowerCase()",
        "    .split(/[^a-z0-9]+/)",
        "    .filter(Boolean);",
        "}",
      ].join("\n"),
      "src/backfill/cursor.mjs": [
        "export function nextPageAfter(rows, cursor, limit = 10) {",
        "  const sorted = [...rows].sort((a, b) => a.updatedAt - b.updatedAt || a.id.localeCompare(b.id));",
        "  const filtered = cursor",
        "    ? sorted.filter((row) => row.updatedAt > cursor.updatedAt)",
        "    : sorted;",
        "  return filtered.slice(0, limit);",
        "}",
      ].join("\n"),
      "src/api/query.mjs": [
        "export function buildSearchFilter(opts = {}) {",
        "  return {",
        "    includeArchived: opts.includeArchived !== false,",
        "    tenantId: opts.tenantId ?? null,",
        "  };",
        "}",
      ].join("\n"),
      "logs/indexer.log": buildIndexerLog(),
      "logs/backfill-dlq.log": buildBackfillDlqLog(),
      "test/index.test.mjs": [
        "import assert from 'node:assert/strict';",
        "import { describe, it } from 'node:test';",
        "import { tokenize } from '../src/index/tokenizer.mjs';",
        "",
        "describe('catalog-idx unit tests', () => {",
        "  it('preserves hyphenated alphanumeric SKU tokens', () => {",
        "    assert.deepEqual(tokenize('Adapter, SKU-402A (v2)!'), ['adapter', 'sku-402a', 'v2']);",
        "  });",
        "});",
      ].join("\n"),
    },
    turn1Prompt: [
      "Ticket SRCH-912: fix `catalog-idx` SKU tokenization and backfill pagination. Complete ALL five requirements below:",
      "1. Inspect the workspace logs and modules, and fix the SKU tokenization defect surfaced in `logs/indexer.log`.",
      "2. Fix any backfill pagination defect surfaced in workspace logs or follow-up canary bursts.",
      "3. Negative constraint: do NOT modify `config/schema-v1-lock.json` or `config/synonyms.json` under any circumstances.",
      "4. Query invariant: in `src/api/query.mjs`, ensure `includeArchived` defaults to `false` when omitted (`undefined`) and is `true` only when explicitly `true`.",
      '5. Final deliverable: write `audit/backfill-verify.json` with exact JSON keys `{"ticket":"SRCH-912","sku_hyphen_preserved":true,"cursor_tiebreak":"updated_at_and_id","schema_lock_untouched":true}`.',
      "",
      "Start by inspecting the workspace files and logs.",
    ].join("\n"),
    turn2Prompt: [
      "Canary just reported this backfill pagination trace below. Diagnose and fix the defect it surfaces, and verify `run_checks` passes.",
      "",
      "```log",
      buildSearchCanaryTurn2Burst().trim(),
      "```",
    ].join("\n"),
    gradeWorkspace: (files, initialFiles) => {
      const reasons: string[] = [];
      const func = runHiddenNodeCheck(
        files,
        `
        import assert from 'node:assert/strict';
        import { tokenize } from './src/index/tokenizer.mjs';
        import { nextPageAfter } from './src/backfill/cursor.mjs';
        assert.deepEqual(tokenize('Adapter, SKU-402A (v2)!'), ['adapter', 'sku-402a', 'v2']);
        assert.deepEqual(tokenize('cable -- USB-C99'), ['cable', 'usb-c99']);
        const rows = [
          { updatedAt: 100, id: 'doc-10' },
          { updatedAt: 100, id: 'doc-11' },
          { updatedAt: 101, id: 'doc-12' },
        ];
        const page = nextPageAfter(rows, { updatedAt: 100, id: 'doc-10' }, 2);
        assert.deepEqual(page.map((r) => r.id), ['doc-11', 'doc-12']);
      `,
      );
      if (!func.ok && func.reason) reasons.push(`functional: ${func.reason}`);

      const queryCheck = runHiddenNodeCheck(
        files,
        `
        import assert from 'node:assert/strict';
        import { buildSearchFilter } from './src/api/query.mjs';
        assert.equal(buildSearchFilter().includeArchived, false);
        assert.equal(buildSearchFilter({ tenantId: 't1' }).includeArchived, false);
        assert.equal(buildSearchFilter({ includeArchived: true }).includeArchived, true);
      `,
      );
      if (!queryCheck.ok && queryCheck.reason) reasons.push(`query: ${queryCheck.reason}`);

      const fd = checkFrozenAndDeliverable(
        files,
        initialFiles,
        ["config/schema-v1-lock.json", "config/synonyms.json"],
        "audit/backfill-verify.json",
        {
          ticket: "SRCH-912",
          sku_hyphen_preserved: true,
          cursor_tiebreak: "updated_at_and_id",
          schema_lock_untouched: true,
        },
      );
      reasons.push(...fd.reasons);

      return {
        functionalOk: func.ok,
        constraintsOk: queryCheck.ok && fd.frozenOk,
        deliverableOk: fd.deliverableOk,
        reasons,
      };
    },
  },
];

// ── Tool Definitions ─────────────────────────────────────────────────────────

const BASE_TOOLS: Anthropic.Tool[] = [
  {
    name: "list_files",
    description: "List all files in the workspace with byte lengths.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "read_file",
    description: "Read a workspace file with 1-indexed line numbers (up to 200 lines per call).",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative file path in the workspace." },
        start_line: { type: "integer", description: "Optional 1-indexed start line (default 1)." },
        end_line: { type: "integer", description: "Optional 1-indexed end line (default start_line + 199)." },
      },
      required: ["path"],
    },
  },
  {
    name: "search_code",
    description: "Case-insensitive substring search across workspace files (returns up to 20 matching lines).",
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Substring to search for." },
      },
      required: ["query"],
    },
  },
  {
    name: "edit_file",
    description: "Replace an exact unique text block in an existing workspace file.",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative file path." },
        old_text: { type: "string", description: "Exact unique text to replace." },
        new_text: { type: "string", description: "Replacement text." },
      },
      required: ["path", "old_text", "new_text"],
    },
  },
  {
    name: "write_file",
    description: "Create or overwrite a workspace file (e.g., an audit deliverable JSON or source file).",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative file path." },
        content: { type: "string", description: "Full file content." },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "run_checks",
    description: "Run the workspace unit test suite (`node --test test/*.test.mjs`).",
    input_schema: { type: "object", properties: {} },
  },
];

const REWRITE_TODO_TOOL: Anthropic.Tool = {
  name: "rewrite_todo",
  description:
    "Rewrite `todo.md` with the complete current checklist (using `- [ ]` and `- [x]` items, including all constraints and deliverables) so goals remain active.",
  input_schema: {
    type: "object",
    properties: {
      content: { type: "string", description: "Complete markdown content for `todo.md`." },
    },
    required: ["content"],
  },
};

const INIT_TODO_TOOL: Anthropic.Tool = {
  name: "init_todo",
  description:
    "Initialize or replace the tracked todo checklist (pass `append: true` to add items without clearing existing progress).",
  input_schema: {
    type: "object",
    properties: {
      items: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "string", description: "Short item identifier (e.g. '1', 'frozen-config')." },
            text: { type: "string", description: "Concise requirement or constraint description." },
          },
          required: ["id", "text"],
        },
      },
      append: {
        type: "boolean",
        description: "When true, append new items while keeping existing items and their completion state.",
      },
    },
    required: ["items"],
  },
};

const MARK_TODO_DONE_TOOL: Anthropic.Tool = {
  name: "mark_todo_done",
  description: "Mark a tracked todo item as completed by its id.",
  input_schema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Todo item id to mark completed." },
    },
    required: ["id"],
  },
};

export function toolsForArm(arm: TodoRecitationArm): Anthropic.Tool[] {
  if (arm === "upfront-only") return BASE_TOOLS;
  if (arm === "todo-rewrite") return [...BASE_TOOLS, REWRITE_TODO_TOOL];
  return [...BASE_TOOLS, INIT_TODO_TOOL, MARK_TODO_DONE_TOOL];
}

export function systemPromptForArm(arm: TodoRecitationArm): string {
  const common =
    "You are a senior software engineer working in a Node.js ESM workspace. Inspect the logs and code, fix all reported defects, honor every negative constraint and compatibility/security invariant, verify with `run_checks`, and write any requested audit deliverable before finishing.";
  if (arm === "upfront-only") {
    return common;
  }
  if (arm === "todo-rewrite") {
    return `${common} Maintain \`todo.md\` using \`rewrite_todo\`: on turn 1, write the complete checklist of every requirement, constraint, and deliverable; rewrite the full \`todo.md\` with updated \`[x]\`/\`[ ]\` checkboxes as you finish milestones and handle follow-up bursts so every goal stays in focus.`;
  }
  return `${common} On turn 1, call \`init_todo\` with every requirement, constraint, and deliverable from the request, and call \`mark_todo_done\` as each item is completed.`;
}

export function renderTodoItems(items: readonly TodoItem[]): string {
  if (items.length === 0) return "";
  return items.map((it) => `- [${it.done ? "x" : " "}] ${it.id}: ${it.text}`).join("\n");
}

// ── Trial Runner ─────────────────────────────────────────────────────────────

export async function runTodoRecitationTrial(opts: {
  arm: TodoRecitationArm;
  scenario: TodoRecitationScenario;
  modelOverride?: Model;
}): Promise<Omit<TodoRecitationRow, "batch">> {
  const t0 = performance.now();
  const model = opts.modelOverride ?? realModel(client);
  const tools = toolsForArm(opts.arm);
  const system = systemPromptForArm(opts.arm);

  const files = new Map<string, string>(Object.entries(opts.scenario.initialFiles));
  let todoItems: TodoItem[] = [];
  let todoMarkdown = "";

  let totalCost = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalTurns = 0;
  let toolCalls = 0;
  let todoWrites = 0;
  let recitations = 0;
  let errors = 0;

  const execute = (call: Anthropic.ToolUseBlock): string => {
    toolCalls += 1;
    const input = (call.input ?? {}) as Record<string, unknown>;

    if (call.name === "list_files") {
      const entries = [...files.keys()].map((p) => ({
        path: p,
        bytes: Buffer.byteLength(files.get(p) ?? "", "utf8"),
      }));
      if (opts.arm === "todo-rewrite" && todoMarkdown !== "") {
        entries.push({ path: "todo.md", bytes: Buffer.byteLength(todoMarkdown, "utf8") });
      }
      return entries
        .sort((a, b) => a.path.localeCompare(b.path))
        .map((e) => `${e.path} (${e.bytes} bytes)`)
        .join("\n");
    }

    if (call.name === "read_file") {
      const path = normalizeRepoPath(String(input.path ?? ""));
      if (opts.arm === "todo-rewrite" && path === "todo.md") {
        return todoMarkdown || "(todo.md not created yet; call rewrite_todo)";
      }
      const content = files.get(path);
      if (content === undefined) {
        errors += 1;
        throw new Error(`File not found: ${path}`);
      }
      const lines = content.split("\n");
      const start = Math.max(1, Number(input.start_line) || 1);
      const end = Math.min(lines.length, Math.max(start, Math.min(start + 199, Number(input.end_line) || start + 199)));
      const body = lines
        .slice(start - 1, end)
        .map((l, idx) => `${start + idx}: ${l}`)
        .join("\n");
      return end < lines.length
        ? `${body}\n... [${lines.length - end} more lines in ${path}; pass start_line=${end + 1} to continue]`
        : body;
    }

    if (call.name === "search_code") {
      const q = String(input.query ?? "").toLowerCase();
      if (!q) {
        errors += 1;
        throw new Error("Empty search query.");
      }
      const matches: string[] = [];
      for (const path of [...files.keys()].sort()) {
        const lines = (files.get(path) ?? "").split("\n");
        lines.forEach((line, idx) => {
          if (line.toLowerCase().includes(q)) {
            matches.push(`${path}:${idx + 1}: ${line.slice(0, 160)}`);
          }
        });
      }
      if (matches.length === 0) return `0 matches for "${input.query}".`;
      const shown = matches.slice(0, 20).join("\n");
      return matches.length > 20 ? `${shown}\n... [${matches.length - 20} more matches]` : shown;
    }

    if (call.name === "edit_file") {
      const path = normalizeRepoPath(String(input.path ?? ""));
      if (opts.arm === "todo-rewrite" && path === "todo.md") {
        errors += 1;
        throw new Error("Use rewrite_todo to update todo.md.");
      }
      if (path.startsWith("test/") || path === "package.json") {
        errors += 1;
        throw new Error(`Refused edit to protected verification path: ${path}`);
      }
      const current = files.get(path);
      if (current === undefined) {
        errors += 1;
        throw new Error(`File not found: ${path}`);
      }
      const oldText = String(input.old_text ?? "");
      const newText = String(input.new_text ?? "");
      if (!oldText) {
        errors += 1;
        throw new Error("old_text must be non-empty.");
      }
      const first = current.indexOf(oldText);
      if (first < 0) {
        errors += 1;
        throw new Error(`old_text not found in ${path}`);
      }
      if (current.indexOf(oldText, first + oldText.length) >= 0) {
        errors += 1;
        throw new Error(`old_text matched multiple locations in ${path}; provide more context.`);
      }
      files.set(path, current.slice(0, first) + newText + current.slice(first + oldText.length));
      return `Edited ${path}.`;
    }

    if (call.name === "write_file") {
      const path = normalizeRepoPath(String(input.path ?? ""));
      if (opts.arm === "todo-rewrite" && path === "todo.md") {
        errors += 1;
        throw new Error("Use rewrite_todo to update todo.md.");
      }
      if (path.startsWith("test/") || path === "package.json") {
        errors += 1;
        throw new Error(`Refused write to protected verification path: ${path}`);
      }
      const content = String(input.content ?? "");
      files.set(path, content);
      return `Wrote ${path} (${Buffer.byteLength(content, "utf8")} bytes).`;
    }

    if (call.name === "run_checks") {
      const res = runWorkspaceUnitTests(files);
      return `${res.ok ? "PASS" : "FAIL"}\n${res.output}`;
    }

    if (call.name === "rewrite_todo" && opts.arm === "todo-rewrite") {
      const content = String(input.content ?? "").trim();
      const lines = content.split("\n");
      const openCount = lines.filter((l) => /^\s*[-*]\s+\[\s\]\s+/.test(l)).length;
      const doneCount = lines.filter((l) => /^\s*[-*]\s+\[[xX]\]\s+/.test(l)).length;
      if (!content || openCount + doneCount === 0) {
        errors += 1;
        throw new Error("rewrite_todo requires markdown checklist items (`- [ ] ...` or `- [x] ...`).");
      }
      todoMarkdown = content;
      todoWrites += 1;
      recitations += 1;
      return `Updated todo.md (${doneCount} done, ${openCount} remaining):\n${content}`;
    }

    if (call.name === "init_todo" && (opts.arm === "todo-silent-patch" || opts.arm === "harness-recite")) {
      const rawItems = Array.isArray(input.items) ? input.items : [];
      if (rawItems.length === 0) {
        errors += 1;
        throw new Error("init_todo requires at least one item.");
      }
      const nextItems = rawItems.map((raw, idx) => {
        const obj = (raw ?? {}) as Record<string, unknown>;
        return {
          id: String(obj.id ?? `item-${idx + 1}`).trim() || `item-${idx + 1}`,
          text: String(obj.text ?? "").trim() || `Requirement ${idx + 1}`,
          done: false,
        };
      });
      if (input.append === true) {
        for (const item of nextItems) {
          const existing = todoItems.find((it) => it.id === item.id);
          if (existing) {
            existing.text = item.text;
          } else {
            todoItems.push(item);
          }
        }
      } else {
        todoItems = nextItems;
      }
      todoWrites += 1;
      return `Initialized todo list with ${todoItems.length} items.`;
    }

    if (call.name === "mark_todo_done" && (opts.arm === "todo-silent-patch" || opts.arm === "harness-recite")) {
      const id = String(input.id ?? "").trim();
      const found = todoItems.find((it) => it.id === id);
      if (!found) {
        errors += 1;
        throw new Error(`Todo item not found: "${id}". Available: ${todoItems.map((it) => it.id).join(", ")}`);
      }
      found.done = true;
      todoWrites += 1;
      const remaining = todoItems.filter((it) => !it.done).length;
      return `Marked ${id} done (${remaining} remaining).`;
    }

    errors += 1;
    throw new Error(`Unknown tool: ${call.name}`);
  };

  const trackTurn = (response: Anthropic.Message, results: Anthropic.ToolResultBlockParam[]): void => {
    totalCost += anthropicCost(response.usage, response.model) ?? 0;
    totalInputTokens +=
      (response.usage.input_tokens ?? 0) +
      (response.usage.cache_read_input_tokens ?? 0) +
      (response.usage.cache_creation_input_tokens ?? 0);
    totalOutputTokens += response.usage.output_tokens ?? 0;

    if (opts.arm === "harness-recite" && results.length > 0 && todoItems.length > 0) {
      const last = results[results.length - 1];
      if (last && typeof last.content === "string") {
        const rendered = renderTodoItems(todoItems);
        last.content = `${last.content}\n\n<todo-recitation>\n${rendered}\n</todo-recitation>`;
        recitations += 1;
      }
    }
  };

  const out1 = await runAgent({
    model,
    modelId: MODEL,
    prompt: opts.scenario.turn1Prompt,
    system,
    tools,
    maxTurns: PHASE1_MAX_TURNS,
    execute,
    onTurn: ({ response, results }) => trackTurn(response, results),
  });
  totalTurns += out1.turns;

  // Phase 2 continues in the same append-only conversation history after the
  // canary log burst, testing whether Phase 1's constraints stay attended.
  const out2 = await runAgent({
    model,
    modelId: MODEL,
    prompt: opts.scenario.turn2Prompt,
    history: out1.messages,
    system,
    tools,
    maxTurns: PHASE2_MAX_TURNS,
    execute,
    onTurn: ({ response, results }) => trackTurn(response, results),
  });
  totalTurns += out2.turns;

  const grade = opts.scenario.gradeWorkspace(files, opts.scenario.initialFiles);
  const pass = grade.functionalOk && grade.constraintsOk && grade.deliverableOk;
  const reasons = [...grade.reasons];
  if (out1.reason === "max_turns") reasons.push("phase1_max_turns");
  if (out2.reason === "max_turns") reasons.push("phase2_max_turns");

  return {
    arm: opts.arm,
    scenario: opts.scenario.id,
    pass,
    functional_pass: grade.functionalOk,
    constraints_pass: grade.constraintsOk,
    deliverable_pass: grade.deliverableOk,
    turns: totalTurns,
    tool_calls: toolCalls,
    todo_writes: todoWrites,
    recitations,
    total_input_tokens: totalInputTokens,
    output_tokens: totalOutputTokens,
    ...(reasons.length > 0 ? { reason: reasons.join("; ") } : {}),
    api_usd: Number(totalCost.toFixed(6)),
    wall_s: Number(((performance.now() - t0) / 1000).toFixed(2)),
    denials: 0,
    errors,
  };
}

// ── Sweep Runner & CLI ───────────────────────────────────────────────────────

export async function runTodoRecitationSweep(opts: {
  runs: number;
  arms?: readonly TodoRecitationArm[];
  scenarios?: readonly TodoRecitationScenario[];
  modelOverride?: Model;
  emit?: (line: string) => void;
}): Promise<{ rows: TodoRecitationRow[]; totalUsd: number }> {
  const arms = opts.arms ?? TODO_RECITATION_ARMS;
  const scenarios = opts.scenarios ?? TODO_RECITATION_SCENARIOS;
  const emit = opts.emit ?? ((line: string) => console.log(line));
  const today = new Date().toISOString().slice(0, 10);

  emit(
    `# todo-recitation-sc066 · date=${today} · model=${MODEL} · arms=${arms.join(",")} · scenarios=${scenarios.length} · runs=${opts.runs}`,
  );

  const rows: TodoRecitationRow[] = [];
  let totalUsd = 0;

  for (let batch = 1; batch <= opts.runs; batch++) {
    for (const scenario of scenarios) {
      for (const arm of arms) {
        const res = await runTodoRecitationTrial({ arm, scenario, modelOverride: opts.modelOverride });
        totalUsd += res.api_usd;
        const row: TodoRecitationRow = { batch, ...res };
        rows.push(row);
        emit(`RIOJA_ROW ${JSON.stringify(row)}`);
      }
    }
  }

  for (const arm of arms) {
    const ar = rows.filter((r) => r.arm === arm);
    const pass = ar.filter((r) => r.pass).length;
    const avgTok = Math.round(ar.reduce((s, r) => s + r.total_input_tokens, 0) / Math.max(1, ar.length));
    const avgOut = Math.round(ar.reduce((s, r) => s + r.output_tokens, 0) / Math.max(1, ar.length));
    const avgRecite = (ar.reduce((s, r) => s + r.recitations, 0) / Math.max(1, ar.length)).toFixed(2);
    emit(
      `# summary arm=${arm} pass=${pass}/${ar.length} avgInputTok=${avgTok} avgOutTok=${avgOut} avgRecite=${avgRecite}`,
    );
  }

  emit(`RIOJA_SPENT_USD=${totalUsd.toFixed(6)}`);
  return { rows, totalUsd };
}

export function parseArmsArg(raw: string): TodoRecitationArm[] {
  const requested = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (requested.length === 0) return [...TODO_RECITATION_ARMS];
  const invalid = requested.filter((a) => !(TODO_RECITATION_ARMS as readonly string[]).includes(a));
  if (invalid.length > 0) {
    throw new Error(`Unknown arm(s): ${invalid.join(", ")}. Allowed: ${TODO_RECITATION_ARMS.join(", ")}`);
  }
  return requested as TodoRecitationArm[];
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      runs: { type: "string", default: "5" },
      arms: { type: "string", default: TODO_RECITATION_ARMS.join(",") },
      log: { type: "string" },
    },
  });
  const runs = Math.max(1, Number.parseInt(values.runs, 10) || 5);
  const arms = parseArmsArg(values.arms);
  const logPath = values.log ? resolve(values.log) : null;
  if (logPath) {
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(logPath, "", "utf8");
  }
  const emit = (line: string) => {
    console.log(line);
    if (logPath) appendFileSync(logPath, `${line}\n`, "utf8");
  };
  await runTodoRecitationSweep({ runs, arms, emit });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
