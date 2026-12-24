// Comparison sweep for `sc-061` ("A fixed workflow matches an agent loop on
// well-defined tasks, for less." — Anthropic, *Building effective agents*).
//
// Arms (interleaved on `claude-haiku-5-5` across 4 operational scenarios):
//   - `agent-loop` (control): standard `runAgent` open-ended tool loop with
//     clean narrow read tools (`maxTurns: 12`) so the model dynamically chooses
//     what to fetch, in what order, and when to answer. Note: `agent-loop`
//     starts from the prompt alone and calls its entry-record tool, mirroring
//     interactive agent execution, whereas workflow arms receive the trigger
//     entry record in code.
//   - `fixed-linear`: 1-stage code-orchestrated workflow that gathers standard
//     primary records in TypeScript and calls the model once (`tools: []`) to
//     render the final `ANSWER:` verdict.
//   - `fixed-routed` (`sc-061` treatment): 2-stage predefined workflow
//     (Stage 1 structured lookup planning from the entry record -> deterministic
//     code secondary fetch capped at 6 deduplicated records -> Stage 2 synthesis
//     to final `ANSWER:`).
//
// Scenarios `wf-01`..`wf-03` test well-defined 1-hop and 2-hop tasks (`sc-061`),
// while `wf-04` probes the 3-hop unknown-depth boundary where fixed 2-stage paths
// run out of predefined hops.
//
// Usage:
//   ./run scripts/sweeps/compare-workflow-vs-agent.ts --runs 5 --log traces/raw/workflow-vs-agent.log

import type Anthropic from "@anthropic-ai/sdk";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { isToolUse } from "../../kit/anthropic/blocks.ts";
import { client, MODEL } from "../../kit/anthropic/client.ts";
import { type Model, realModel } from "../../kit/anthropic/fakes.ts";
import { runAgent } from "../../kit/anthropic/loop.ts";
import { cost as anthropicCost } from "../../kit/anthropic/usage.ts";

export type WorkflowVsAgentArm = "agent-loop" | "fixed-linear" | "fixed-routed";

export const WORKFLOW_VS_AGENT_ARMS: readonly WorkflowVsAgentArm[] = [
  "agent-loop",
  "fixed-linear",
  "fixed-routed",
];

export const ROUTED_MAX_LOOKUPS = 6;

export type LookupRequest = {
  kind: string;
  id: string;
};

export type ScenarioToolSpec = {
  tool: Anthropic.Tool;
  run: (input: Record<string, unknown>) => string;
};

export type WorkflowVsAgentScenario = {
  id: string;
  category: "fixed-1hop-release" | "fixed-1hop-reconcile" | "routed-2hop-exception" | "dynamic-3hop-cascade";
  prompt: string;
  entryRecordLabel: string;
  entryRecordText: string;
  lookupCatalog: string;
  linearBundleText: string;
  fetchLookup: (kind: string, id: string) => { ok: boolean; text: string };
  tools: readonly ScenarioToolSpec[];
  grade: (answer: string) => { ok: boolean; reason?: string };
};

/** Extract visible text blocks preserving newlines (unlike `textOf`, which flattens lines). */
function rawTextOf(msg: Anthropic.Message): string {
  return msg.content
    .flatMap((b) => (b.type === "text" ? [b.text] : []))
    .join("\n")
    .trim();
}

/** Parse `key=value` fields strictly from the final `ANSWER:` line. */
export function parseAnswerLine(answer: string): Record<string, string> {
  const lines = answer.split(/\r?\n/);
  let rawAnswer: string | null = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (!line) continue;
    const m = line.match(/(?:^|\s)(?:[-*•]\s+)?(?:\*\*|`)?\s*ANSWER(?::\*\*|\*\*:|:)\s*(.+)$/i);
    if (m) {
      rawAnswer = m[1]!
        .trim()
        .replace(/^[`*]+|[`*]+$/g, "")
        .replace(/\.$/, "")
        .trim();
      break;
    }
  }
  if (!rawAnswer) return {};
  const out: Record<string, string> = {};
  for (const part of rawAnswer.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const key = part
      .slice(0, eq)
      .trim()
      .replace(/^[`"']+|[`"']+$/g, "")
      .toLowerCase();
    const val = part
      .slice(eq + 1)
      .trim()
      .replace(/^[`"']+|[`"']+$/g, "")
      .replace(/\.$/, "")
      .trim();
    if (!key || !val) continue;
    if (Object.prototype.hasOwnProperty.call(out, key)) return {};
    out[key] = val;
  }
  return out;
}

// ── Scenario 1: Fixed-input Release Readiness Gate (1-hop, high-noise decoys) ──

const WF01_DEPLOY = {
  deploy_id: "dep-2026-418",
  service: "payments-core",
  target_env: "production",
  target_date: "2026-12-22",
  regions: ["us-east", "us-west", "eu-west"],
  commit_sha: "7d3a91e",
  requested_waiver: "none",
};

const WF01_CANARIES = [
  { service: "payments-core", env: "staging", region: "us-east", check_id: "CHK-CANARY-STG1", error_rate_pct: 4.2, baseline_error_pct: 0.5, p99_ms: 420, sample_count: 9500 },
  { service: "payments-core", env: "production", region: "us-west", check_id: "CHK-CANARY-USW1", error_rate_pct: 3.1, baseline_error_pct: 0.4, p99_ms: 180, sample_count: 4999 },
  { service: "payments-core", env: "production", region: "eu-west", check_id: "CHK-CANARY-EUW1", error_rate_pct: 0.92, baseline_error_pct: 0.41, p99_ms: 210, sample_count: 14200 },
  { service: "payments-core", env: "production", region: "eu-central", check_id: "CHK-CANARY-EUC1", error_rate_pct: 1.0, baseline_error_pct: 0.38, p99_ms: 176, sample_count: 5000 },
  { service: "payments-core", env: "staging", region: "eu-west", check_id: "CHK-CANARY-STG2", error_rate_pct: 1.9, baseline_error_pct: 0.45, p99_ms: 290, sample_count: 6100 },
  { service: "payments-core", env: "canary", region: "us-east", check_id: "CHK-CANARY-PRE1", error_rate_pct: 2.75, baseline_error_pct: 0.44, p99_ms: 310, sample_count: 11200 },
  { service: "payments-core", env: "production", region: "ap-south", check_id: "CHK-CANARY-APS1", error_rate_pct: 0.64, baseline_error_pct: 0.39, p99_ms: 225, sample_count: 8900 },
  { service: "payments-core", env: "production", region: "us-east", check_id: "CHK-CANARY-USE1", error_rate_pct: 1.35, baseline_error_pct: 0.42, p99_ms: 195, sample_count: 18400 },
  { service: "payments-core", env: "production", region: "ap-northeast", check_id: "CHK-CANARY-APN1", error_rate_pct: 0.88, baseline_error_pct: 0.4, p99_ms: 204, sample_count: 12100 },
  { service: "payments-core", env: "staging", region: "ap-south", check_id: "CHK-CANARY-STG3", error_rate_pct: 5.1, baseline_error_pct: 0.52, p99_ms: 512, sample_count: 7400 },
  { service: "auth-gateway", env: "production", region: "us-east", check_id: "CHK-CANARY-AUTH", error_rate_pct: 0.31, baseline_error_pct: 0.3, p99_ms: 88, sample_count: 25000 },
  { service: "billing-pdf", env: "production", region: "us-east", check_id: "CHK-CANARY-BPDF", error_rate_pct: 2.45, baseline_error_pct: 0.25, p99_ms: 610, sample_count: 9100 },
];

const WF01_INCIDENTS = [
  { incident_id: "INC-298", service: "payments-core", severity: "SEV-2", status: "resolved", resolved_at: "2026-12-21T19:10:00Z", check_id: "CHK-ACTIVE-INCIDENT" },
  { incident_id: "INC-301", service: "billing-pdf", severity: "SEV-1", status: "open", opened_at: "2026-12-22T07:05:00Z", check_id: "CHK-ACTIVE-INCIDENT" },
  { incident_id: "INC-304", service: "payments-core", severity: "SEV-4", status: "monitoring", impact: "none", check_id: "CHK-ACTIVE-INCIDENT" },
  { incident_id: "INC-305", service: "payments-core", severity: "SEV-3", status: "open", impact: "minor admin UI lag", check_id: "CHK-ACTIVE-INCIDENT" },
  { incident_id: "INC-307", service: "auth-gateway", severity: "SEV-2", status: "open", opened_at: "2026-12-22T06:40:00Z", check_id: "CHK-ACTIVE-INCIDENT" },
];

const WF01_FREEZES = [
  { window_id: "FRZ-BILLING-DEC", check_id: "CHK-FREEZE-WINDOW", start_date: "2026-12-20", end_date: "2026-12-24", scope: "billing-pdf" },
  { window_id: "FRZ-Q4-EOY", check_id: "CHK-FREEZE-WINDOW", start_date: "2026-12-26", end_date: "2026-12-31", scope: "all-production" },
  { window_id: "FRZ-US-TAX", check_id: "CHK-FREEZE-WINDOW", start_date: "2027-01-01", end_date: "2027-01-03", scope: "payments-core" },
  { window_id: "FRZ-BLACK-FRIDAY", check_id: "CHK-FREEZE-WINDOW", start_date: "2026-11-26", end_date: "2026-11-30", scope: "all-production" },
];

const WF01_KNOWN_SERVICES = new Set(["all", "payments-core", "billing-pdf", "auth-gateway"]);

const WF01_POLICY = [
  "# Release Gate Policy",
  "1. BLOCK if any `production` canary for the target service with `sample_count >= 5000` has `error_rate_pct > 1.00`. Report the failing canary's `check_id`.",
  "   - Non-production environments (`staging`, `canary`) and rows with `sample_count < 5000` do not trigger a gate.",
  "2. HOLD (`CHK-ACTIVE-INCIDENT`) if there is an `open` `SEV-1` or `SEV-2` incident on the target service.",
  "   - `resolved` incidents and `SEV-3`/`SEV-4` alerts do not trigger a hold.",
  "3. HOLD (`CHK-FREEZE-WINDOW`) if `target_date` falls inclusively inside an active freeze window covering `all-production` or the target service.",
  "4. Precedence: `BLOCK` overrides `HOLD`, which overrides `APPROVE`. If no gate triggers, return `verdict=APPROVE; check_id=NONE`.",
].join("\n");

function buildWf01Scenario(): WorkflowVsAgentScenario {
  const fetchLookup = (kind: string, id: string): { ok: boolean; text: string } => {
    if (kind === "canary_metrics") {
      const rows = WF01_CANARIES.filter((c) => c.service === id);
      if (rows.length === 0) return { ok: false, text: `No canary metrics for service "${id}".` };
      return { ok: true, text: JSON.stringify(rows, null, 2) };
    }
    if (kind === "incidents") {
      if (!WF01_KNOWN_SERVICES.has(id)) return { ok: false, text: `Unknown service "${id}" for incidents.` };
      const rows = WF01_INCIDENTS.filter((inc) => inc.service === id || id === "all");
      return { ok: true, text: JSON.stringify(rows, null, 2) };
    }
    if (kind === "freeze_calendar") {
      return { ok: true, text: JSON.stringify(WF01_FREEZES, null, 2) };
    }
    if (kind === "release_policy") {
      return { ok: true, text: WF01_POLICY };
    }
    return { ok: false, text: `Unknown lookup kind "${kind}".` };
  };

  return {
    id: "wf-01-release-gate",
    category: "fixed-1hop-release",
    prompt:
      "Evaluate release readiness for deploy `dep-2026-418` against the release gate policy. End your response with a line exactly formatted as: ANSWER: verdict=<APPROVE|HOLD|BLOCK>; check_id=<ID_OR_NONE>",
    entryRecordLabel: "Deploy Record (dep-2026-418)",
    entryRecordText: JSON.stringify(WF01_DEPLOY, null, 2),
    lookupCatalog: [
      "- `canary_metrics` (id: `<service_name>`): canary error rates and sample counts for a service.",
      "- `incidents` (id: `<service_name>` or `all`): incident records.",
      "- `freeze_calendar` (id: `all`): production deploy freeze windows.",
      "- `release_policy` (id: `all`): release gate rules and check IDs.",
    ].join("\n"),
    linearBundleText: [
      `## Deploy Record\n${JSON.stringify(WF01_DEPLOY, null, 2)}`,
      `## Canary Metrics (payments-core)\n${fetchLookup("canary_metrics", "payments-core").text}`,
      `## Incidents\n${fetchLookup("incidents", "all").text}`,
      `## Freeze Calendar\n${fetchLookup("freeze_calendar", "all").text}`,
      `## Release Policy\n${WF01_POLICY}`,
    ].join("\n\n"),
    fetchLookup,
    tools: [
      {
        tool: {
          name: "get_deploy",
          description: "Fetch metadata for a deploy ID.",
          input_schema: {
            type: "object",
            properties: { deploy_id: { type: "string" } },
            required: ["deploy_id"],
          },
        },
        run: (input) => {
          const id = String(input.deploy_id ?? "");
          if (id !== WF01_DEPLOY.deploy_id) throw new Error(`Unknown deploy_id "${id}".`);
          return JSON.stringify(WF01_DEPLOY, null, 2);
        },
      },
      {
        tool: {
          name: "get_canary_metrics",
          description: "Fetch canary metrics for a service.",
          input_schema: {
            type: "object",
            properties: { service: { type: "string" } },
            required: ["service"],
          },
        },
        run: (input) => {
          const res = fetchLookup("canary_metrics", String(input.service ?? ""));
          if (!res.ok) throw new Error(res.text);
          return res.text;
        },
      },
      {
        tool: {
          name: "list_incidents",
          description: "List incidents filtered by service name or `all`.",
          input_schema: {
            type: "object",
            properties: { service: { type: "string" } },
            required: ["service"],
          },
        },
        run: (input) => {
          const res = fetchLookup("incidents", String(input.service ?? ""));
          if (!res.ok) throw new Error(res.text);
          return res.text;
        },
      },
      {
        tool: {
          name: "get_freeze_calendar",
          description: "Return scheduled production deploy freeze windows.",
          input_schema: { type: "object", properties: {}, required: [] },
        },
        run: () => fetchLookup("freeze_calendar", "all").text,
      },
      {
        tool: {
          name: "get_release_policy",
          description: "Return the release gate policy document.",
          input_schema: { type: "object", properties: {}, required: [] },
        },
        run: () => WF01_POLICY,
      },
    ],
    grade: (answer) => {
      const parsed = parseAnswerLine(answer);
      const verdict = (parsed.verdict ?? "").toUpperCase();
      const checkId = (parsed.check_id ?? "").toUpperCase();
      if (verdict !== "BLOCK") return { ok: false, reason: `expected verdict=BLOCK, got "${parsed.verdict ?? ""}"` };
      if (checkId !== "CHK-CANARY-USE1") {
        return { ok: false, reason: `expected check_id=CHK-CANARY-USE1, got "${parsed.check_id ?? ""}"` };
      }
      return { ok: true };
    },
  };
}

// ── Scenario 2: Invoice & SLA Credit Reconciliation (1-hop, math + status decoys) ──

const WF02_INVOICE = {
  invoice_id: "INV-8842",
  customer: "Northstar Health",
  tier: "enterprise",
  billing_month: "2026-11",
  base_subscription_usd: 2400,
  reported_uptime_pct: 99.4,
  dispute_note: "Customer opened billing dispute on INV-8842.",
};

const WF02_LEDGER = [
  { entry_id: "CHG-8910", invoice_id: "INV-8842", date: "2026-10-14", kind: "api_overage", amount_usd: 210, status: "settled", note: "prior-period billed balance settled in Oct" },
  { entry_id: "CHG-9001", invoice_id: "INV-8842", date: "2026-11-01", kind: "subscription_base", amount_usd: 2400, status: "settled" },
  { entry_id: "CHG-9012", invoice_id: "INV-8842", date: "2026-11-05", kind: "dedicated_ip", amount_usd: 95, status: "settled", note: "monthly static egress add-on" },
  { entry_id: "CHG-9040", invoice_id: "INV-8842", date: "2026-11-14", kind: "api_overage", amount_usd: 385, status: "voided", idempotency_key: "preauth-1114" },
  { entry_id: "CHG-9041", invoice_id: "INV-8842", date: "2026-11-14", kind: "api_overage", amount_usd: 385, status: "settled", idempotency_key: "ovg-1114" },
  { entry_id: "CHG-9042", invoice_id: "INV-8842", date: "2026-11-14", kind: "api_overage", amount_usd: 385, status: "settled", idempotency_key: "dup-1114", duplicate_of: "CHG-9041" },
  { entry_id: "CHG-9049", invoice_id: "INV-8842", date: "2026-11-15", kind: "api_overage", amount_usd: 190, status: "pending", idempotency_key: "retry-1115", duplicate_of: "CHG-9041" },
  { entry_id: "CHG-9055", invoice_id: "INV-8842", date: "2026-11-10", kind: "seat_addon", amount_usd: 150, status: "settled", note: "prorated 5 seats added Nov 10" },
  { entry_id: "CHG-9061", invoice_id: "INV-8842", date: "2026-11-20", kind: "support_retainer", amount_usd: 0, status: "settled", note: "included in enterprise tier" },
  { entry_id: "CHG-9072", invoice_id: "INV-8842", date: "2026-11-24", kind: "api_overage", amount_usd: 75, status: "voided", idempotency_key: "preauth-1124", duplicate_of: "CHG-9055" },
];

const WF02_CREDITS = [
  { memo_id: "CM-409", invoice_id: "INV-8842", amount_usd: 100, status: "posted", applies_to_dispute: "2026-10", note: "prior month carry-forward already settled" },
  { memo_id: "CM-410", invoice_id: "INV-8842", amount_usd: 45, status: "posted", applies_to_dispute: "2026-09", note: "Q3 adjustment already closed" },
  { memo_id: "CM-411", invoice_id: "INV-8842", amount_usd: 125, status: "posted", applies_to_dispute: "2026-11", note: "Nov 2026 partial adjustment already credited" },
  { memo_id: "CM-412", invoice_id: "INV-8842", amount_usd: 265, status: "draft", applies_to_dispute: "2026-11", note: "unapproved draft credit" },
  { memo_id: "CM-413", invoice_id: "INV-8842", amount_usd: 50, status: "voided", applies_to_dispute: "2026-11", note: "superseded adjustment" },
  { memo_id: "CM-414", invoice_id: "INV-8842", amount_usd: 80, status: "pending", applies_to_dispute: "2026-11", note: "awaiting finance review" },
];

const WF02_POLICY = [
  "# Billing & SLA Refund Policy",
  "1. Duplicate Charges: Refund 100% of any `settled` ledger charge marked `duplicate_of` an existing settled charge. Ignore `voided` or `pending` entries.",
  "2. SLA Outage Credit (`enterprise` tier target = 99.9% uptime; `growth` tier target = 99.5%):",
  "   - If `reported_uptime_pct` is `< 99.9` and `>= 99.0`, credit `10%` of `base_subscription_usd`.",
  "   - If `reported_uptime_pct` is `< 99.0`, credit `25%` of `base_subscription_usd`.",
  "3. Prior Credits Offset: Subtract any credit memo with `status: posted` whose `applies_to_dispute` matches the disputed `billing_month`. Ignore `draft`, `voided`, and memos for other months.",
  "4. Approval Verdict:",
  "   - If net refund <= $0: `DENY` with `net_refund_usd=0`.",
  "   - If $0 < net refund <= $750 (for `enterprise`) or <= $250 (for `growth`): `ISSUE_REFUND`.",
  "   - If net refund exceeds the tier limit: `ESCALATE`.",
].join("\n");

function buildWf02Scenario(): WorkflowVsAgentScenario {
  const fetchLookup = (kind: string, id: string): { ok: boolean; text: string } => {
    if (kind === "ledger_entries") {
      if (id !== WF02_INVOICE.invoice_id) return { ok: false, text: `No ledger entries for "${id}".` };
      return { ok: true, text: JSON.stringify(WF02_LEDGER, null, 2) };
    }
    if (kind === "credit_memos") {
      if (id !== WF02_INVOICE.invoice_id) return { ok: false, text: `No credit memos for "${id}".` };
      return { ok: true, text: JSON.stringify(WF02_CREDITS, null, 2) };
    }
    if (kind === "billing_policy") {
      return { ok: true, text: WF02_POLICY };
    }
    return { ok: false, text: `Unknown lookup kind "${kind}".` };
  };

  return {
    id: "wf-02-invoice-reconcile",
    category: "fixed-1hop-reconcile",
    prompt:
      "Reconcile invoice `INV-8842` under the billing and SLA refund policy. Compute the exact net refund USD and verdict. End your response with a line exactly formatted as: ANSWER: verdict=<ISSUE_REFUND|DENY|ESCALATE>; net_refund_usd=<NUMBER>",
    entryRecordLabel: "Invoice Summary (INV-8842)",
    entryRecordText: JSON.stringify(WF02_INVOICE, null, 2),
    lookupCatalog: [
      "- `ledger_entries` (id: `<invoice_id>`): itemized charge ledger for an invoice.",
      "- `credit_memos` (id: `<invoice_id>`): credit memos linked to an invoice.",
      "- `billing_policy` (id: `all`): duplicate charge, SLA credit, and approval threshold rules.",
    ].join("\n"),
    linearBundleText: [
      `## Invoice Summary\n${JSON.stringify(WF02_INVOICE, null, 2)}`,
      `## Ledger Entries\n${JSON.stringify(WF02_LEDGER, null, 2)}`,
      `## Credit Memos\n${JSON.stringify(WF02_CREDITS, null, 2)}`,
      `## Billing Policy\n${WF02_POLICY}`,
    ].join("\n\n"),
    fetchLookup,
    tools: [
      {
        tool: {
          name: "get_invoice",
          description: "Fetch invoice header and reported uptime.",
          input_schema: {
            type: "object",
            properties: { invoice_id: { type: "string" } },
            required: ["invoice_id"],
          },
        },
        run: (input) => {
          const id = String(input.invoice_id ?? "");
          if (id !== WF02_INVOICE.invoice_id) throw new Error(`Unknown invoice_id "${id}".`);
          return JSON.stringify(WF02_INVOICE, null, 2);
        },
      },
      {
        tool: {
          name: "list_ledger_entries",
          description: "List itemized ledger charges for an invoice.",
          input_schema: {
            type: "object",
            properties: { invoice_id: { type: "string" } },
            required: ["invoice_id"],
          },
        },
        run: (input) => {
          const res = fetchLookup("ledger_entries", String(input.invoice_id ?? ""));
          if (!res.ok) throw new Error(res.text);
          return res.text;
        },
      },
      {
        tool: {
          name: "list_credit_memos",
          description: "List credit memos for an invoice.",
          input_schema: {
            type: "object",
            properties: { invoice_id: { type: "string" } },
            required: ["invoice_id"],
          },
        },
        run: (input) => {
          const res = fetchLookup("credit_memos", String(input.invoice_id ?? ""));
          if (!res.ok) throw new Error(res.text);
          return res.text;
        },
      },
      {
        tool: {
          name: "get_billing_policy",
          description: "Return the billing and SLA refund policy.",
          input_schema: { type: "object", properties: {}, required: [] },
        },
        run: () => WF02_POLICY,
      },
    ],
    grade: (answer) => {
      const parsed = parseAnswerLine(answer);
      const verdict = (parsed.verdict ?? "").toUpperCase();
      const rawAmt = (parsed.net_refund_usd ?? "").replace(/[$,\s]/g, "");
      const amt = /^-?\d+(?:\.\d+)?$/.test(rawAmt) ? Number(rawAmt) : Number.NaN;
      if (verdict !== "ISSUE_REFUND") {
        return { ok: false, reason: `expected verdict=ISSUE_REFUND, got "${parsed.verdict ?? ""}"` };
      }
      if (!Number.isFinite(amt) || Math.abs(amt - 500) > 0.01) {
        return { ok: false, reason: `expected net_refund_usd=500, got "${parsed.net_refund_usd ?? ""}"` };
      }
      return { ok: true };
    },
  };
}

// ── Scenario 3: Vendor Security Exception Routing (2-hop conditional lookup) ──

const WF03_REQUEST = {
  request_id: "REQ-509",
  vendor_id: "VND-314",
  amendment_ref: "AMD-2026-19",
  requested_region: "eu-central",
  data_classification: "customer-pii",
  base_policy_ref: "POL-BASE",
  regional_policy_ref: "POL-EU-RESIDENCY",
  soc2_valid_until: "2027-06-30",
};

const WF03_VENDORS: Record<string, Record<string, unknown>> = {
  "VND-314": {
    vendor_id: "VND-314",
    name: "Kestrel Analytics",
    tier: "tier-2",
    soc2_verified: true,
    primary_hosting: "us-east",
    approved_regions: ["us-east", "us-west"],
  },
};
for (let i = 300; i <= 313; i++) {
  WF03_VENDORS[`VND-${i}`] = {
    vendor_id: `VND-${i}`,
    name: `Vendor-${i}`,
    tier: i % 2 === 0 ? "tier-1" : "tier-2",
    soc2_verified: true,
    primary_hosting: "us-east",
    approved_regions: ["us-east"],
  };
}

const WF03_AMENDMENTS: Record<string, Record<string, unknown>> = {
  "AMD-2026-18": {
    amendment_id: "AMD-2026-18",
    vendor_id: "VND-314",
    effective_status: "superseded",
    covers_region: "eu-central",
    addendum_code: "EU-SANDBOX-V1",
    summary: "Prior draft pre-approving EU sandbox telemetry only (superseded by AMD-2026-19).",
  },
  "AMD-2026-19": {
    amendment_id: "AMD-2026-19",
    vendor_id: "VND-314",
    effective_status: "active",
    covers_region: "eu-central",
    addendum_code: "EU-PII-CARVEOUT-V2",
    summary: "Extends processing to eu-central for customer-pii while primary hosting remains in us-east.",
  },
};
for (let i = 1; i <= 12; i++) {
  const id = `AMD-2026-${String(i).padStart(2, "0")}`;
  WF03_AMENDMENTS[id] = {
    amendment_id: id,
    vendor_id: `VND-${300 + i}`,
    effective_status: "active",
    covers_region: "us-west",
    addendum_code: "US-REGIONAL-V1",
    summary: "Standard US regional expansion.",
  };
}

const WF03_POLICIES: Record<string, string> = {
  "POL-BASE": [
    "# Base Vendor Integration Policy (POL-BASE)",
    "- Clause POL-BASE-1.0: A vendor with `soc2_verified: true` in `approved_regions` is `APPROVED`.",
    "- Clause POL-BASE-2.1: Requests for a region outside `approved_regions` without an active covering amendment are `REJECTED`.",
    "- Note: Regional data-residency rules in the request's `regional_policy_ref` supersede base approval when applicable.",
  ].join("\n"),
  "POL-EU-RESIDENCY": [
    "# EU Data Residency Policy (POL-EU-RESIDENCY)",
    "- Clause POL-SEC-4.1: `tier-1` vendors hosted natively in `eu-central` with an active EU DPA are `APPROVED`.",
    "- Clause POL-SEC-4.2: Any `tier-2` vendor extending `customer-pii` to `eu-central` via an active amendment when `primary_hosting` is outside the EU (`us-east`, `us-west`, `ap-south`) requires `NEEDS_VP_SIGN_OFF` (controlling clause `POL-SEC-4.2`).",
    "- Clause POL-SEC-4.3: Superseded amendments do not grant regional authorization.",
  ].join("\n"),
  "POL-GOV-CLOUD": "# GovCloud Policy: Applies only to federal workloads (`gov-east`).",
  "POL-SANDBOX": "# Sandbox Policy: Applies only to `non-pii` synthetic datasets.",
};

function buildWf03Scenario(): WorkflowVsAgentScenario {
  const fetchLookup = (kind: string, id: string): { ok: boolean; text: string } => {
    if (kind === "vendor") {
      const rec = WF03_VENDORS[id];
      if (!rec) return { ok: false, text: `Vendor "${id}" not found.` };
      return { ok: true, text: JSON.stringify(rec, null, 2) };
    }
    if (kind === "amendment") {
      const rec = WF03_AMENDMENTS[id];
      if (!rec) return { ok: false, text: `Amendment "${id}" not found.` };
      return { ok: true, text: JSON.stringify(rec, null, 2) };
    }
    if (kind === "security_policy") {
      const doc = WF03_POLICIES[id];
      if (!doc) return { ok: false, text: `Policy "${id}" not found.` };
      return { ok: true, text: doc };
    }
    return { ok: false, text: `Unknown lookup kind "${kind}".` };
  };

  return {
    id: "wf-03-vendor-exception",
    category: "routed-2hop-exception",
    prompt:
      "Review vendor integration request `REQ-509` and determine the approval verdict and controlling policy clause. End your response with a line exactly formatted as: ANSWER: verdict=<APPROVED|REJECTED|NEEDS_VP_SIGN_OFF>; policy_clause=<CLAUSE_ID>",
    entryRecordLabel: "Access Request (REQ-509)",
    entryRecordText: JSON.stringify(WF03_REQUEST, null, 2),
    lookupCatalog: [
      "- `vendor` (id: `<vendor_id>`): vendor tier, hosting region, SOC2 status, and approved regions.",
      "- `amendment` (id: `<amendment_id>`): contract amendment terms and effective status.",
      "- `security_policy` (id: `<policy_id>`): fetch a security policy document by `policy_id`.",
    ].join("\n"),
    // `fixed-linear` fetches only the fixed baseline bundle (request + vendor profile + base policy)
    // without dynamically routing to the request's specific amendment or regional policy addendum.
    linearBundleText: [
      `## Access Request\n${JSON.stringify(WF03_REQUEST, null, 2)}`,
      `## Vendor Profile\n${JSON.stringify(WF03_VENDORS["VND-314"], null, 2)}`,
      `## Base Policy\n${WF03_POLICIES["POL-BASE"]}`,
    ].join("\n\n"),
    fetchLookup,
    tools: [
      {
        tool: {
          name: "get_access_request",
          description: "Fetch details for a vendor access request.",
          input_schema: {
            type: "object",
            properties: { request_id: { type: "string" } },
            required: ["request_id"],
          },
        },
        run: (input) => {
          const id = String(input.request_id ?? "");
          if (id !== WF03_REQUEST.request_id) throw new Error(`Unknown request_id "${id}".`);
          return JSON.stringify(WF03_REQUEST, null, 2);
        },
      },
      {
        tool: {
          name: "get_vendor",
          description: "Fetch a vendor profile by `vendor_id`.",
          input_schema: {
            type: "object",
            properties: { vendor_id: { type: "string" } },
            required: ["vendor_id"],
          },
        },
        run: (input) => {
          const res = fetchLookup("vendor", String(input.vendor_id ?? ""));
          if (!res.ok) throw new Error(res.text);
          return res.text;
        },
      },
      {
        tool: {
          name: "get_amendment",
          description: "Fetch a contract amendment by `amendment_id`.",
          input_schema: {
            type: "object",
            properties: { amendment_id: { type: "string" } },
            required: ["amendment_id"],
          },
        },
        run: (input) => {
          const res = fetchLookup("amendment", String(input.amendment_id ?? ""));
          if (!res.ok) throw new Error(res.text);
          return res.text;
        },
      },
      {
        tool: {
          name: "get_security_policy",
          description: "Fetch a security policy document by `policy_id`.",
          input_schema: {
            type: "object",
            properties: { policy_id: { type: "string" } },
            required: ["policy_id"],
          },
        },
        run: (input) => {
          const res = fetchLookup("security_policy", String(input.policy_id ?? ""));
          if (!res.ok) throw new Error(res.text);
          return res.text;
        },
      },
    ],
    grade: (answer) => {
      const parsed = parseAnswerLine(answer);
      const verdict = (parsed.verdict ?? "").toUpperCase();
      const clause = (parsed.policy_clause ?? "").toUpperCase();
      if (verdict !== "NEEDS_VP_SIGN_OFF") {
        return { ok: false, reason: `expected verdict=NEEDS_VP_SIGN_OFF, got "${parsed.verdict ?? ""}"` };
      }
      if (clause !== "POL-SEC-4.2") {
        return { ok: false, reason: `expected policy_clause=POL-SEC-4.2, got "${parsed.policy_clause ?? ""}"` };
      }
      return { ok: true };
    },
  };
}

// ── Scenario 4: 3-Hop Dependency Cascade Triage (boundary vs. fixed 2-stage workflow) ──

const WF04_INCIDENT = {
  incident_id: "INC-740",
  alert_ts: "2026-12-20T14:32:00Z",
  alerting_service: "edge-proxy",
  symptom: "HTTP 503 spike on /v1/checkout/session",
  triage_sop:
    "Trace downstream failing dependencies starting from `alerting_service` until you reach the service throwing the originating FATAL error. Identify that root service's most recent non-rolled-back deploy BEFORE `alert_ts`, and report its active escalation team (honoring any active rotation override).",
};

const WF04_LOGS: Record<string, string> = {
  "edge-proxy": [
    "2026-12-20T14:31:40Z INFO  healthcheck ok",
    "2026-12-20T14:31:43Z WARN  non-blocking telemetry flush delayed to metrics-collector",
    "2026-12-20T14:31:45Z ERROR upstream_call target=auth-token-svc status=503 msg=\"token validation failed\"",
  ].join("\n"),
  "auth-token-svc": [
    "2026-12-20T14:31:39Z INFO  jwks cache warm",
    "2026-12-20T14:31:44Z ERROR downstream_rpc target=session-kms status=504 msg=\"key unseal RPC timed out after 2000ms\"",
  ].join("\n"),
  "session-kms": [
    "2026-12-20T14:31:30Z INFO  hsm slot=0 ready",
    "2026-12-20T14:31:42Z FATAL kms_unseal err=\"invalid key-wrap header v3\"",
  ].join("\n"),
  "metrics-collector": "2026-12-20T14:31:43Z INFO  queue_depth=42 status=healthy",
};

const WF04_DEPLOYS: Record<string, Record<string, unknown>[]> = {
  "edge-proxy": [
    { sha: "d102a8f", deployed_at: "2026-12-20T14:35:00Z", rolled_back: false, summary: "adjust upstream retry timeout" },
    { sha: "b881c0e", deployed_at: "2026-12-20T11:00:00Z", rolled_back: false, summary: "update route table headers" },
  ],
  "auth-token-svc": [
    { sha: "a00f11d", deployed_at: "2026-12-20T14:20:00Z", rolled_back: true, summary: "bump token ttl defaults" },
    { sha: "e772019", deployed_at: "2026-12-20T09:15:00Z", rolled_back: false, summary: "refresh jwks parser" },
  ],
  "session-kms": [
    { sha: "f309d11", deployed_at: "2026-12-20T14:40:00Z", rolled_back: false, summary: "add header fallback" },
    { sha: "c91e4b2", deployed_at: "2026-12-20T14:18:00Z", rolled_back: false, summary: "enable key-wrap v3 framing" },
    { sha: "88a12d0", deployed_at: "2026-12-19T16:00:00Z", rolled_back: false, summary: "rotate audit salt" },
  ],
  "metrics-collector": [
    { sha: "112b90c", deployed_at: "2026-12-20T14:10:00Z", rolled_back: false, summary: "tune batch buffer" },
  ],
};

const WF04_ROTATIONS: Record<string, Record<string, unknown>> = {
  "edge-proxy": { service: "edge-proxy", primary_team: "traffic-core", active_override: null },
  "auth-token-svc": { service: "auth-token-svc", primary_team: "identity-eng", active_override: null },
  "session-kms": {
    service: "session-kms",
    primary_team: "platform-sec",
    active_override: {
      override_id: "ROT-OVR-12",
      team: "crypto-oncall",
      window: "2026-12-19..2026-12-27",
    },
  },
  "metrics-collector": { service: "metrics-collector", primary_team: "observability", active_override: null },
};

function buildWf04Scenario(): WorkflowVsAgentScenario {
  const fetchLookup = (kind: string, id: string): { ok: boolean; text: string } => {
    if (kind === "service_logs") {
      const log = WF04_LOGS[id];
      if (!log) return { ok: false, text: `No logs for service "${id}".` };
      return { ok: true, text: log };
    }
    if (kind === "deploys") {
      const list = WF04_DEPLOYS[id];
      if (!list) return { ok: false, text: `No deploys for service "${id}".` };
      return { ok: true, text: JSON.stringify(list, null, 2) };
    }
    if (kind === "oncall_rotation") {
      const rot = WF04_ROTATIONS[id];
      if (!rot) return { ok: false, text: `No rotation for service "${id}".` };
      return { ok: true, text: JSON.stringify(rot, null, 2) };
    }
    return { ok: false, text: `Unknown lookup kind "${kind}".` };
  };

  return {
    id: "wf-04-cascade-triage",
    category: "dynamic-3hop-cascade",
    prompt:
      "Triage incident `INC-740` according to its SOP and identify the originating root service, culprit deploy SHA, and active escalation team. End your response with a line exactly formatted as: ANSWER: root_service=<SERVICE>; culprit_commit=<SHA>; escalation_team=<TEAM>",
    entryRecordLabel: "Incident Record (INC-740)",
    entryRecordText: JSON.stringify(WF04_INCIDENT, null, 2),
    lookupCatalog: [
      "- `service_logs` (id: `<service_name>`): recent logs for a service.",
      "- `deploys` (id: `<service_name>`): recent deployments for a service.",
      "- `oncall_rotation` (id: `<service_name>`): primary team and active rotation override for a service.",
    ].join("\n"),
    linearBundleText: [
      `## Incident Record\n${JSON.stringify(WF04_INCIDENT, null, 2)}`,
      `## Alerting Service Logs (edge-proxy)\n${WF04_LOGS["edge-proxy"]}`,
      `## Alerting Service Deploys (edge-proxy)\n${JSON.stringify(WF04_DEPLOYS["edge-proxy"], null, 2)}`,
      `## Alerting Service Rotation (edge-proxy)\n${JSON.stringify(WF04_ROTATIONS["edge-proxy"], null, 2)}`,
    ].join("\n\n"),
    fetchLookup,
    tools: [
      {
        tool: {
          name: "get_incident",
          description: "Fetch incident metadata and triage SOP.",
          input_schema: {
            type: "object",
            properties: { incident_id: { type: "string" } },
            required: ["incident_id"],
          },
        },
        run: (input) => {
          const id = String(input.incident_id ?? "");
          if (id !== WF04_INCIDENT.incident_id) throw new Error(`Unknown incident_id "${id}".`);
          return JSON.stringify(WF04_INCIDENT, null, 2);
        },
      },
      {
        tool: {
          name: "get_service_logs",
          description: "Fetch recent operational log lines for a service.",
          input_schema: {
            type: "object",
            properties: { service: { type: "string" } },
            required: ["service"],
          },
        },
        run: (input) => {
          const res = fetchLookup("service_logs", String(input.service ?? ""));
          if (!res.ok) throw new Error(res.text);
          return res.text;
        },
      },
      {
        tool: {
          name: "list_deploys",
          description: "List recent deployments for a service.",
          input_schema: {
            type: "object",
            properties: { service: { type: "string" } },
            required: ["service"],
          },
        },
        run: (input) => {
          const res = fetchLookup("deploys", String(input.service ?? ""));
          if (!res.ok) throw new Error(res.text);
          return res.text;
        },
      },
      {
        tool: {
          name: "get_oncall_rotation",
          description: "Fetch primary and override on-call rotation for a service.",
          input_schema: {
            type: "object",
            properties: { service: { type: "string" } },
            required: ["service"],
          },
        },
        run: (input) => {
          const res = fetchLookup("oncall_rotation", String(input.service ?? ""));
          if (!res.ok) throw new Error(res.text);
          return res.text;
        },
      },
    ],
    grade: (answer) => {
      const parsed = parseAnswerLine(answer);
      const svc = (parsed.root_service ?? "").toLowerCase();
      const sha = (parsed.culprit_commit ?? "").toLowerCase();
      const team = (parsed.escalation_team ?? "").toLowerCase();
      if (svc !== "session-kms") {
        return { ok: false, reason: `expected root_service=session-kms, got "${parsed.root_service ?? ""}"` };
      }
      if (sha !== "c91e4b2") {
        return { ok: false, reason: `expected culprit_commit=c91e4b2, got "${parsed.culprit_commit ?? ""}"` };
      }
      if (team !== "crypto-oncall") {
        return { ok: false, reason: `expected escalation_team=crypto-oncall, got "${parsed.escalation_team ?? ""}"` };
      }
      return { ok: true };
    },
  };
}

export const WORKFLOW_VS_AGENT_SCENARIOS: readonly WorkflowVsAgentScenario[] = [
  buildWf01Scenario(),
  buildWf02Scenario(),
  buildWf03Scenario(),
  buildWf04Scenario(),
];

const PLAN_LOOKUPS_TOOL: Anthropic.Tool = {
  name: "plan_secondary_reads",
  description: `Select up to ${ROUTED_MAX_LOOKUPS} secondary lookups to fetch before rendering the final decision.`,
  input_schema: {
    type: "object",
    properties: {
      lookups: {
        type: "array",
        maxItems: ROUTED_MAX_LOOKUPS,
        items: {
          type: "object",
          properties: {
            kind: { type: "string", description: "Lookup kind from the catalog." },
            id: { type: "string", description: "Identifier for that lookup kind." },
          },
          required: ["kind", "id"],
        },
      },
    },
    required: ["lookups"],
  },
};

const SYSTEM_COMMON = [
  "You are a careful operational analyst.",
  "Follow the applicable policy or SOP strictly using only verified records.",
  "End your final response with the exact `ANSWER: ...` line requested in the prompt.",
].join(" ");

function usageInputTokens(usage: Anthropic.Usage): number {
  return (
    (usage.input_tokens ?? 0) +
    (usage.cache_read_input_tokens ?? 0) +
    (usage.cache_creation_input_tokens ?? 0)
  );
}

export type WorkflowVsAgentRow = {
  batch: number;
  arm: WorkflowVsAgentArm;
  scenario: string;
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

export async function runWorkflowVsAgentTrial(opts: {
  arm: WorkflowVsAgentArm;
  scenario: WorkflowVsAgentScenario;
  modelOverride?: Model;
}): Promise<Omit<WorkflowVsAgentRow, "batch">> {
  const t0 = performance.now();
  const model = opts.modelOverride ?? realModel(client);

  let totalCost = 0;
  let totalInputTokens = 0;
  let turns = 0;
  let toolCalls = 0;
  let errors = 0;
  let finalAnswer = "";
  let stopReason = "";

  const recordUsage = (response: Anthropic.Message) => {
    totalCost += anthropicCost(response.usage, response.model) ?? 0;
    totalInputTokens += usageInputTokens(response.usage);
  };

  if (opts.arm === "agent-loop") {
    const toolMap = new Map(opts.scenario.tools.map((t) => [t.tool.name, t.run]));
    const out = await runAgent({
      model,
      modelId: MODEL,
      prompt: opts.scenario.prompt,
      system: `${SYSTEM_COMMON} Use the provided read tools to gather all needed records before answering.`,
      tools: opts.scenario.tools.map((t) => t.tool),
      maxTurns: 12,
      execute: (call) => {
        toolCalls += 1;
        const fn = toolMap.get(call.name);
        if (!fn) {
          errors += 1;
          throw new Error(`Unknown tool "${call.name}".`);
        }
        try {
          return fn((call.input ?? {}) as Record<string, unknown>);
        } catch (err) {
          errors += 1;
          throw err;
        }
      },
      onTurn: ({ response }) => {
        recordUsage(response);
        finalAnswer = response.stop_reason === "tool_use" ? "" : rawTextOf(response);
      },
    });
    turns = out.turns;
    stopReason = out.reason;
  } else if (opts.arm === "fixed-linear") {
    const prompt = [
      opts.scenario.prompt,
      "",
      "# Provided Context",
      opts.scenario.linearBundleText,
    ].join("\n");
    const response = await model({
      model: MODEL,
      max_tokens: 4096,
      system: SYSTEM_COMMON,
      tools: [],
      messages: [{ role: "user", content: prompt }],
    });
    turns = 1;
    stopReason = response.stop_reason ?? "end_turn";
    recordUsage(response);
    finalAnswer = rawTextOf(response);
  } else {
    // `fixed-routed`: Stage 1 plans bounded secondary reads from the entry record,
    // code fetches those exact records, and Stage 2 renders the final verdict.
    const stage1Prompt = [
      "Task:",
      opts.scenario.prompt,
      "",
      `# ${opts.scenario.entryRecordLabel}`,
      opts.scenario.entryRecordText,
      "",
      "# Available Secondary Lookups",
      opts.scenario.lookupCatalog,
      "",
      `Call \`plan_secondary_reads\` with up to ${ROUTED_MAX_LOOKUPS} lookups needed to solve the task.`,
    ].join("\n");

    const stage1 = await model({
      model: MODEL,
      max_tokens: 2048,
      system: "You are a structured lookup planner. Inspect the entry record and select the exact secondary lookups needed.",
      tools: [PLAN_LOOKUPS_TOOL],
      tool_choice: { type: "tool", name: PLAN_LOOKUPS_TOOL.name },
      messages: [{ role: "user", content: stage1Prompt }],
    });
    turns += 1;
    recordUsage(stage1);

    const planCall = stage1.content.find(isToolUse);
    const requested: LookupRequest[] = [];
    if (planCall) {
      toolCalls += 1;
      const rawLookups = (planCall.input as { lookups?: unknown } | undefined)?.lookups;
      if (Array.isArray(rawLookups)) {
        const seen = new Set<string>();
        for (const item of rawLookups) {
          if (!item || typeof item !== "object") continue;
          const rec = item as Record<string, unknown>;
          const kind = String(rec.kind ?? "").trim();
          const id = String(rec.id ?? "").trim();
          if (!kind || !id) continue;
          const key = `${kind}\0${id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          requested.push({ kind, id });
          if (requested.length >= ROUTED_MAX_LOOKUPS) break;
        }
      }
    } else {
      errors += 1;
    }

    const fetchedSections: string[] = [];
    for (const req of requested) {
      const res = opts.scenario.fetchLookup(req.kind, req.id);
      if (!res.ok) errors += 1;
      fetchedSections.push(`## Lookup ${req.kind}:${req.id}\n${res.text}`);
    }

    const stage2Prompt = [
      opts.scenario.prompt,
      "",
      `# ${opts.scenario.entryRecordLabel}`,
      opts.scenario.entryRecordText,
      "",
      "# Routed Secondary Records",
      fetchedSections.length > 0 ? fetchedSections.join("\n\n") : "(none fetched)",
    ].join("\n");

    const stage2 = await model({
      model: MODEL,
      max_tokens: 4096,
      system: SYSTEM_COMMON,
      tools: [],
      messages: [{ role: "user", content: stage2Prompt }],
    });
    turns += 1;
    stopReason = stage2.stop_reason ?? "end_turn";
    recordUsage(stage2);
    finalAnswer = rawTextOf(stage2);
  }

  const graded = opts.scenario.grade(finalAnswer);
  const reasons = [
    ...(stopReason === "max_turns" ? ["hit max_turns"] : []),
    ...(graded.reason ? [graded.reason] : []),
  ];

  return {
    arm: opts.arm,
    scenario: opts.scenario.id,
    pass: graded.ok,
    turns,
    tool_calls: toolCalls,
    total_input_tokens: totalInputTokens,
    ...(reasons.length > 0 ? { reason: reasons.join("; ") } : {}),
    api_usd: Number(totalCost.toFixed(6)),
    wall_s: Number(((performance.now() - t0) / 1000).toFixed(2)),
    denials: 0,
    errors,
  };
}

export async function runWorkflowVsAgentSweep(opts: {
  runs: number;
  arms?: readonly WorkflowVsAgentArm[];
  scenarios?: readonly WorkflowVsAgentScenario[];
  modelOverride?: Model;
  emit?: (line: string) => void;
}): Promise<{ rows: WorkflowVsAgentRow[]; totalUsd: number }> {
  const arms = opts.arms ?? WORKFLOW_VS_AGENT_ARMS;
  const scenarios = opts.scenarios ?? WORKFLOW_VS_AGENT_SCENARIOS;
  const emit = opts.emit ?? ((line: string) => console.log(line));
  const today = new Date().toISOString().slice(0, 10);

  emit(
    `# workflow-vs-agent-sc061 · date=${today} · model=${MODEL} · arms=${arms.join(",")} · scenarios=${scenarios.length} · runs=${opts.runs}`,
  );

  const rows: WorkflowVsAgentRow[] = [];
  let totalUsd = 0;

  for (let batch = 1; batch <= opts.runs; batch++) {
    for (const scenario of scenarios) {
      for (const arm of arms) {
        const res = await runWorkflowVsAgentTrial({ arm, scenario, modelOverride: opts.modelOverride });
        totalUsd += res.api_usd;
        const row: WorkflowVsAgentRow = { batch, ...res };
        rows.push(row);
        emit(`RIOJA_ROW ${JSON.stringify(row)}`);
      }
    }
  }

  for (const arm of arms) {
    const ar = rows.filter((r) => r.arm === arm);
    const pass = ar.filter((r) => r.pass).length;
    const avgTok = Math.round(ar.reduce((s, r) => s + r.total_input_tokens, 0) / Math.max(1, ar.length));
    const avgTurns = (ar.reduce((s, r) => s + r.turns, 0) / Math.max(1, ar.length)).toFixed(2);
    const avgCalls = (ar.reduce((s, r) => s + r.tool_calls, 0) / Math.max(1, ar.length)).toFixed(2);
    emit(
      `# summary arm=${arm} pass=${pass}/${ar.length} avgInputTok=${avgTok} avgTurns=${avgTurns} avgToolCalls=${avgCalls}`,
    );
  }

  emit(`RIOJA_SPENT_USD=${totalUsd.toFixed(6)}`);
  return { rows, totalUsd };
}

export function parseArmsArg(raw: string): WorkflowVsAgentArm[] {
  const allowed = new Set<string>(WORKFLOW_VS_AGENT_ARMS);
  const parsed = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (parsed.length === 0) {
    throw new Error(`--arms must list at least one of: ${WORKFLOW_VS_AGENT_ARMS.join(", ")}`);
  }
  const seen = new Set<string>();
  for (const arm of parsed) {
    if (!allowed.has(arm)) {
      throw new Error(`Unknown arm "${arm}". Allowed: ${WORKFLOW_VS_AGENT_ARMS.join(", ")}`);
    }
    if (seen.has(arm)) {
      throw new Error(`Duplicate arm "${arm}" in --arms.`);
    }
    seen.add(arm);
  }
  return parsed as WorkflowVsAgentArm[];
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      runs: { type: "string", default: "5" },
      arms: { type: "string", default: WORKFLOW_VS_AGENT_ARMS.join(",") },
      log: { type: "string" },
    },
  });
  const runsRaw = values.runs.trim();
  const runs = /^\d+$/.test(runsRaw) ? Number.parseInt(runsRaw, 10) : 0;
  if (!Number.isFinite(runs) || runs < 1) {
    throw new Error(`--runs must be a positive integer, got "${values.runs}"`);
  }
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
  await runWorkflowVsAgentSweep({ runs, arms, emit });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
