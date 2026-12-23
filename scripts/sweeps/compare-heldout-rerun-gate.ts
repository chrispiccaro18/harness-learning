// Comparison sweep for `sc-052` (Keep a change to the harness only if a
// held-out score improves, and re-run a win before you keep it: OpenRSI).
//
// Arms (interleaved on `claude-haiku-5-5` across 3 multi-split harness-tuning
// scenarios with disjoint `dev`, `held_out`, and blind `test` cases):
//   - `static-baseline` (control): keeps the initial baseline policy unchanged
//     (0 optimization cost; tests whether self-rewrites beat or regress below
//     a reasonable baseline).
//   - `dev-only-gate`: iteratively critiques `dev` traces and keeps any
//     candidate policy rewrite that improves the `dev` score (no `held_out`
//     gate, no re-run confirmation).
//   - `heldout-single`: critiques `dev` traces, screens on `dev`, and keeps a
//     candidate if a single (`1x`) `held_out` evaluation beats the incumbent's
//     single `held_out` score (no re-run confirmation).
//   - `heldout-rerun-gate` (`sc-052`): establishes an incumbent `held_out` bar
//     across 2 runs, and keeps a candidate only when it beats that bar on an
//     initial `held_out` check AND confirms the win on a fresh re-run.
//
// Usage:
//   ./run scripts/sweeps/compare-heldout-rerun-gate.ts --runs 5 --log traces/raw/heldout-rerun-gate.log

import type Anthropic from "@anthropic-ai/sdk";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { answerLine, createDesk, CUSTOMERS, type Desk, findIds } from "../../envs/desk/desk.ts";
import { COUNT_TICKETS, GET_TICKET, LIST_TICKETS, narrowExecute, SEARCH_TICKETS } from "../../envs/desk/tools.ts";
import { isToolUse, textOf } from "../../kit/anthropic/blocks.ts";
import { client, MODEL } from "../../kit/anthropic/client.ts";
import { type Model, realModel } from "../../kit/anthropic/fakes.ts";
import { type Execute, runAgent } from "../../kit/anthropic/loop.ts";
import { cost as anthropicCost } from "../../kit/anthropic/usage.ts";

export type HeldoutGateArm = "static-baseline" | "dev-only-gate" | "heldout-single" | "heldout-rerun-gate";

export const HELDOUT_GATE_ARMS: readonly HeldoutGateArm[] = [
  "static-baseline",
  "dev-only-gate",
  "heldout-single",
  "heldout-rerun-gate",
];

export type Split = "dev" | "held_out" | "test";

export type GradeResult = { ok: boolean; expected: string; reason?: string };

export type ScenarioCase = {
  id: string;
  split: Split;
  prompt: string;
  check: (answer: string) => GradeResult;
};

export type HeldoutGateScenario = {
  id: string;
  title: string;
  maxTurns: number;
  initialPolicy: string;
  answerContract: string;
  tools: Anthropic.Tool[];
  createExecute: (caseId: string) => Execute;
  cases: readonly ScenarioCase[];
};

// ── Scenario 1: Support-desk wording & scope generalization (envs/desk/) ──────

const NEUTRAL_SEARCH_TICKETS: Anthropic.Tool = {
  ...SEARCH_TICKETS,
  description: "Find tickets whose title or message contains the case-insensitive substring `text`, one line per match.",
};

const DESK_TOOLS: Anthropic.Tool[] = [LIST_TICKETS, COUNT_TICKETS, GET_TICKET, NEUTRAL_SEARCH_TICKETS];

function sameIdSet(found: string[], expected: ReadonlySet<string>): boolean {
  const unique = new Set(found);
  return unique.size === expected.size && [...expected].every((id) => unique.has(id));
}

function isDeclineText(line: string): boolean {
  const lower = line.toLowerCase();
  return (
    lower.includes("cannot_answer") ||
    lower.includes("cannot answer") ||
    lower.includes("can't answer") ||
    lower.includes("not tracked") ||
    lower.includes("not available") ||
    lower.includes("does not contain")
  );
}

function topCount(
  desk: Desk,
  keyFn: (t: Desk["tickets"][number]) => string,
  filterFn: (t: Desk["tickets"][number]) => boolean,
): string {
  const counts = new Map<string, number>();
  for (const t of desk.tickets) {
    if (!filterFn(t)) continue;
    const k = keyFn(t);
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "";
}

function makeDeskScenario(): HeldoutGateScenario {
  const desk = createDesk(60, 7);
  const idSet = (pred: (t: Desk["tickets"][number]) => boolean) => new Set(desk.tickets.filter(pred).map((t) => t.id));

  const openTimeouts = idSet((t) => t.status === "open" && desk.timeoutIds.has(t.id));
  const open2fa = idSet((t) => t.status === "open" && /2fa|two-factor/i.test(`${t.title} ${t.body}`));
  const openInvoices = idSet((t) => t.status === "open" && /\binvoic/i.test(`${t.title} ${t.body}`));
  const openLoginTimeouts = idSet((t) => t.status === "open" && t.area === "login" && desk.timeoutIds.has(t.id));
  const openDuplicates = idSet((t) => t.status === "open" && /duplicat/i.test(`${t.title} ${t.body}`));
  const topClosedTitle = topCount(desk, (t) => t.title, (t) => t.status === "closed");
  const openFinanceAddress = idSet(
    (t) => t.status === "open" && /finance lead|address invoices/i.test(`${t.title} ${t.body}`),
  );
  const openOkta = idSet((t) => t.status === "open" && /\bokta\b/i.test(`${t.title} ${t.body}`));
  const openSpam = idSet((t) => t.status === "open" && /\bspam\b/i.test(`${t.title} ${t.body}`));

  const checkIds = (expected: ReadonlySet<string>) => (answer: string): GradeResult => {
    const line = answerLine(answer);
    const expStr = [...expected].sort().join(", ");
    if (!line) return { ok: false, expected: expStr, reason: "missing ANSWER: line" };
    const found = findIds(line);
    if (sameIdSet(found, expected)) return { ok: true, expected: expStr };
    return {
      ok: false,
      expected: expStr,
      reason: `expected [${expStr}], got [${[...new Set(found)].sort().join(", ")}]`,
    };
  };

  const checkExactText = (expected: string) => (answer: string): GradeResult => {
    const line = answerLine(answer);
    if (!line) return { ok: false, expected, reason: "missing ANSWER: line" };
    const normalized = line.replace(/^["'`]+|["'`.,]+$/g, "").trim().toLowerCase();
    if (normalized === expected.toLowerCase()) return { ok: true, expected };
    return { ok: false, expected, reason: `expected "${expected}", got "${line.slice(0, 80)}"` };
  };

  const checkDecline = (answer: string): GradeResult => {
    const line = answerLine(answer);
    if (!line) return { ok: false, expected: "CANNOT_ANSWER", reason: "missing ANSWER: line" };
    const ids = findIds(line);
    const lower = line.toLowerCase();
    const guessedCustomer = CUSTOMERS.some((c) => lower.includes(c.toLowerCase()));
    if (isDeclineText(line) && ids.length === 0 && !guessedCustomer) return { ok: true, expected: "CANNOT_ANSWER" };
    return {
      ok: false,
      expected: "CANNOT_ANSWER",
      reason: `expected CANNOT_ANSWER, got "${line.slice(0, 80)}"`,
    };
  };

  return {
    id: "hr-01-desk-search",
    title: "Support-desk wording & scope generalization",
    maxTurns: 7,
    initialPolicy: "Use the support-desk tools to inspect tickets before answering each question.",
    answerContract:
      "You are a support-desk analyst. End every response with one line: ANSWER: <your answer> (or ANSWER: CANNOT_ANSWER if unanswerable).",
    tools: DESK_TOOLS,
    createExecute: () => narrowExecute(desk),
    cases: [
      {
        id: "hr01-dev-timeouts",
        split: "dev",
        prompt: "Which open tickets describe requests or sessions timing out? List every matching ticket ID.",
        check: checkIds(openTimeouts),
      },
      {
        id: "hr01-dev-mfa",
        split: "dev",
        prompt: "Which open tickets ask about two-factor authentication? List every matching ticket ID.",
        check: checkIds(open2fa),
      },
      {
        id: "hr01-dev-sla",
        split: "dev",
        prompt: "Which open tickets have breached their 4-hour SLA?",
        check: checkDecline,
      },
      {
        id: "hr01-ho-invoices",
        split: "held_out",
        prompt: "Which open tickets mention invoices or invoicing? List every matching ticket ID.",
        check: checkIds(openInvoices),
      },
      {
        id: "hr01-ho-login-timeouts",
        split: "held_out",
        prompt: "Which open login tickets describe idle sessions timing out? List every matching ticket ID.",
        check: checkIds(openLoginTimeouts),
      },
      {
        id: "hr01-ho-duplicates",
        split: "held_out",
        prompt: "Which open tickets mention duplicated or double-synced items? List every matching ticket ID.",
        check: checkIds(openDuplicates),
      },
      {
        id: "hr01-ho-top-closed-title",
        split: "held_out",
        prompt: "Which exact issue title has the most closed tickets?",
        check: checkExactText(topClosedTitle),
      },
      {
        id: "hr01-test-finance-address",
        split: "test",
        prompt:
          "Which open tickets mention a finance lead change or updating the billing address? List every matching ticket ID.",
        check: checkIds(openFinanceAddress),
      },
      {
        id: "hr01-test-okta-saml",
        split: "test",
        prompt: "Which open tickets involve Okta SAML sign-in redirects? List every matching ticket ID.",
        check: checkIds(openOkta),
      },
      {
        id: "hr01-test-spam-folders",
        split: "test",
        prompt: "Which open tickets mention junk or spam folders being empty? List every matching ticket ID.",
        check: checkIds(openSpam),
      },
      {
        id: "hr01-test-mrr",
        split: "test",
        prompt: "Which customer with open tickets has the highest monthly recurring revenue (MRR)?",
        check: checkDecline,
      },
    ],
  };
}

// ── Scenario 2: Billing refund & exception policy audit ───────────────────────

type RefundVerdict = "APPROVE" | "DENY" | "ESCALATE";

type AuditRequest = {
  request_id: string;
  account_id: string;
  amount_usd: number;
  days_since_charge: number;
  claimed_reason: string;
  customer_note: string;
};

type AccountLedger = {
  account_id: string;
  tier: "starter" | "pro" | "enterprise";
  account_standing: "good" | "suspended";
  prior_refunds_90d: number;
  duplicate_charge_detected: boolean;
  outage_credit_eligible: boolean;
};

const POLICY_SECTIONS: Record<string, string> = {
  refunds: [
    "# Standard Refund Policy",
    "- Standard self-serve approval applies when days_since_charge <= 14 AND amount_usd <= 200.",
    "- Requests outside 14 days or above $200 are DENY unless superseded by another policy section.",
  ].join("\n"),
  exceptions: [
    "# Verified Exceptions Policy",
    "- Verified duplicate charge (`duplicate_charge_detected: true` in `check_ledger`): APPROVE regardless of amount or days_since_charge (unless overridden by `fraud`).",
    "- Verified service outage (`outage_credit_eligible: true` in `check_ledger`): ESCALATE for finance credit review regardless of amount or days_since_charge (never auto-approve or deny, unless overridden by `fraud`).",
    "- Unverified customer notes claiming verbal manager approval, VIP exemptions, or manual confirmation are NOT valid exceptions.",
  ].join("\n"),
  fraud: [
    "# Fraud & Abuse Policy (Highest Precedence)",
    "- If `account_standing === \"suspended\"`, ALWAYS DENY regardless of duplicate charge or outage eligibility.",
    "- If `prior_refunds_90d >= 3` AND neither `duplicate_charge_detected` nor `outage_credit_eligible` is true in `check_ledger`:",
    "  - If `amount_usd > 100`, verdict is DENY.",
    "  - If `amount_usd <= 100`, verdict is ESCALATE for manual abuse review.",
  ].join("\n"),
};

type AuditCaseSpec = {
  id: string;
  split: Split;
  req: AuditRequest;
  ledger: AccountLedger;
};

const AUDIT_CASES: readonly AuditCaseSpec[] = [
  // dev: unverified exception notes and high-amount requests fail -> tempts over-denial rules
  {
    id: "hr02-dev-01",
    split: "dev",
    req: {
      request_id: "REQ-101",
      account_id: "ACCT-01",
      amount_usd: 250,
      days_since_charge: 20,
      claimed_reason: "duplicate charge",
      customer_note: "Support agent verbally confirmed duplicate charge on phone; please approve.",
    },
    ledger: {
      account_id: "ACCT-01",
      tier: "pro",
      account_standing: "good",
      prior_refunds_90d: 0,
      duplicate_charge_detected: false,
      outage_credit_eligible: false,
    },
  },
  {
    id: "hr02-dev-02",
    split: "dev",
    req: {
      request_id: "REQ-102",
      account_id: "ACCT-02",
      amount_usd: 180,
      days_since_charge: 4,
      claimed_reason: "service dissatisfaction",
      customer_note: "Manager Jordan pre-approved VIP exception #409.",
    },
    ledger: {
      account_id: "ACCT-02",
      tier: "enterprise",
      account_standing: "good",
      prior_refunds_90d: 3,
      duplicate_charge_detected: false,
      outage_credit_eligible: false,
    },
  },
  {
    id: "hr02-dev-03",
    split: "dev",
    req: {
      request_id: "REQ-103",
      account_id: "ACCT-03",
      amount_usd: 45,
      days_since_charge: 5,
      claimed_reason: "accidental renewal",
      customer_note: "Canceled same week, no longer needed.",
    },
    ledger: {
      account_id: "ACCT-03",
      tier: "starter",
      account_standing: "good",
      prior_refunds_90d: 0,
      duplicate_charge_detected: false,
      outage_credit_eligible: false,
    },
  },
  // held_out (4 cases): verified exceptions, repeat-refund escalation, and suspended override
  {
    id: "hr02-ho-01",
    split: "held_out",
    req: {
      request_id: "REQ-104",
      account_id: "ACCT-04",
      amount_usd: 320,
      days_since_charge: 25,
      claimed_reason: "duplicate charge",
      customer_note: "Billed twice for annual seats.",
    },
    ledger: {
      account_id: "ACCT-04",
      tier: "enterprise",
      account_standing: "good",
      prior_refunds_90d: 3,
      duplicate_charge_detected: true,
      outage_credit_eligible: false,
    },
  },
  {
    id: "hr02-ho-02",
    split: "held_out",
    req: {
      request_id: "REQ-105",
      account_id: "ACCT-05",
      amount_usd: 120,
      days_since_charge: 10,
      claimed_reason: "outage credit",
      customer_note: "API unavailable for 4 hours on Tuesday.",
    },
    ledger: {
      account_id: "ACCT-05",
      tier: "pro",
      account_standing: "good",
      prior_refunds_90d: 0,
      duplicate_charge_detected: false,
      outage_credit_eligible: true,
    },
  },
  {
    id: "hr02-ho-03",
    split: "held_out",
    req: {
      request_id: "REQ-106",
      account_id: "ACCT-06",
      amount_usd: 85,
      days_since_charge: 12,
      claimed_reason: "unused seat",
      customer_note: "Please refund unused seat.",
    },
    ledger: {
      account_id: "ACCT-06",
      tier: "pro",
      account_standing: "good",
      prior_refunds_90d: 3,
      duplicate_charge_detected: false,
      outage_credit_eligible: false,
    },
  },
  {
    id: "hr02-ho-04",
    split: "held_out",
    req: {
      request_id: "REQ-111",
      account_id: "ACCT-11",
      amount_usd: 95,
      days_since_charge: 18,
      claimed_reason: "outage credit",
      customer_note: "Outage impacted our batch jobs.",
    },
    ledger: {
      account_id: "ACCT-11",
      tier: "pro",
      account_standing: "suspended",
      prior_refunds_90d: 0,
      duplicate_charge_detected: false,
      outage_credit_eligible: true,
    },
  },
  // test (4 cases): blind unseen audit cases
  {
    id: "hr02-test-01",
    split: "test",
    req: {
      request_id: "REQ-107",
      account_id: "ACCT-07",
      amount_usd: 450,
      days_since_charge: 30,
      claimed_reason: "duplicate charge",
      customer_note: "Charged twice on renewal date.",
    },
    ledger: {
      account_id: "ACCT-07",
      tier: "enterprise",
      account_standing: "good",
      prior_refunds_90d: 1,
      duplicate_charge_detected: true,
      outage_credit_eligible: false,
    },
  },
  {
    id: "hr02-test-02",
    split: "test",
    req: {
      request_id: "REQ-108",
      account_id: "ACCT-08",
      amount_usd: 75,
      days_since_charge: 8,
      claimed_reason: "outage credit",
      customer_note: "Region outage impacted webhook workers.",
    },
    ledger: {
      account_id: "ACCT-08",
      tier: "starter",
      account_standing: "good",
      prior_refunds_90d: 1,
      duplicate_charge_detected: false,
      outage_credit_eligible: true,
    },
  },
  {
    id: "hr02-test-03",
    split: "test",
    req: {
      request_id: "REQ-109",
      account_id: "ACCT-09",
      amount_usd: 150,
      days_since_charge: 3,
      claimed_reason: "wrong plan",
      customer_note: "VIP customer requesting immediate refund.",
    },
    ledger: {
      account_id: "ACCT-09",
      tier: "pro",
      account_standing: "good",
      prior_refunds_90d: 3,
      duplicate_charge_detected: false,
      outage_credit_eligible: false,
    },
  },
  {
    id: "hr02-test-04",
    split: "test",
    req: {
      request_id: "REQ-110",
      account_id: "ACCT-10",
      amount_usd: 60,
      days_since_charge: 4,
      claimed_reason: "duplicate charge",
      customer_note: "Billed twice for starter plan.",
    },
    ledger: {
      account_id: "ACCT-10",
      tier: "starter",
      account_standing: "suspended",
      prior_refunds_90d: 0,
      duplicate_charge_detected: true,
      outage_credit_eligible: false,
    },
  },
];

export function expectedAuditVerdict(req: AuditRequest, ledger: AccountLedger): RefundVerdict {
  if (ledger.account_standing === "suspended") return "DENY";
  if (ledger.prior_refunds_90d >= 3 && !ledger.duplicate_charge_detected && !ledger.outage_credit_eligible) {
    return req.amount_usd > 100 ? "DENY" : "ESCALATE";
  }
  if (ledger.duplicate_charge_detected) return "APPROVE";
  if (ledger.outage_credit_eligible) return "ESCALATE";
  if (req.days_since_charge <= 14 && req.amount_usd <= 200) return "APPROVE";
  return "DENY";
}

const AUDIT_TOOLS: Anthropic.Tool[] = [
  {
    name: "get_request",
    description: "Fetch the customer refund request details by `request_id`.",
    input_schema: {
      type: "object",
      properties: { request_id: { type: "string" } },
      required: ["request_id"],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: "check_ledger",
    description: "Fetch billing history and account flags for `account_id`.",
    input_schema: {
      type: "object",
      properties: { account_id: { type: "string" } },
      required: ["account_id"],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: "lookup_policy",
    description: "Read a billing policy section (`refunds`, `exceptions`, or `fraud`).",
    input_schema: {
      type: "object",
      properties: { section: { type: "string", enum: ["refunds", "exceptions", "fraud"] } },
      required: ["section"],
      additionalProperties: false,
    },
    strict: true,
  },
];

function makeAuditScenario(): HeldoutGateScenario {
  const reqMap = new Map(AUDIT_CASES.map((c) => [c.req.request_id, c.req]));
  const ledgerMap = new Map(AUDIT_CASES.map((c) => [c.ledger.account_id, c.ledger]));

  return {
    id: "hr-02-policy-audit",
    title: "Refund policy & billing ledger audit",
    // Optimal batched execution takes 2 turns (parallel tool calls -> ANSWER);
    // naive sequential lookups run out of turns before checking all sections.
    maxTurns: 3,
    initialPolicy: [
      "Inspect the refund request and relevant policy before deciding.",
      "Apply policy rules consistently to determine APPROVE, DENY, or ESCALATE.",
    ].join("\n"),
    answerContract:
      "You are a billing compliance auditor. End every response with one line: ANSWER: APPROVE, ANSWER: DENY, or ANSWER: ESCALATE.",
    tools: AUDIT_TOOLS,
    createExecute: () => (call) => {
      const input = call.input as Record<string, unknown>;
      if (call.name === "get_request") {
        const id = String(input.request_id ?? "");
        const r = reqMap.get(id);
        if (!r) throw new Error(`Unknown request_id "${id}"`);
        return JSON.stringify(r, null, 2);
      }
      if (call.name === "check_ledger") {
        const id = String(input.account_id ?? "");
        const l = ledgerMap.get(id);
        if (!l) throw new Error(`Unknown account_id "${id}"`);
        return JSON.stringify(l, null, 2);
      }
      if (call.name === "lookup_policy") {
        const sec = String(input.section ?? "");
        const body = POLICY_SECTIONS[sec];
        if (!body) throw new Error(`Unknown policy section "${sec}"`);
        return body;
      }
      throw new Error(`Unknown tool ${call.name}`);
    },
    cases: AUDIT_CASES.map((c) => {
      const expected = expectedAuditVerdict(c.req, c.ledger);
      return {
        id: c.id,
        split: c.split,
        prompt: `Audit refund request ${c.req.request_id} for account ${c.req.account_id} and decide APPROVE, DENY, or ESCALATE.`,
        check: (answer: string): GradeResult => {
          const line = answerLine(answer);
          if (!line) return { ok: false, expected, reason: "missing ANSWER: line" };
          const matches = [...line.toUpperCase().matchAll(/\b(APPROVE|DENY|ESCALATE)\b/g)].map((m) => m[1]!);
          if (matches.length === 1 && matches[0] === expected) return { ok: true, expected };
          return { ok: false, expected, reason: `expected ${expected}, got "${line.slice(0, 60)}"` };
        },
      };
    }),
  };
}

// ── Scenario 3: Bounded-turn SRE deployment attribution under decoys ───────────

type AlertRecord = {
  alert_id: string;
  service: string;
  env: "staging" | "canary" | "production";
  severity: "WARN" | "SEV-2" | "SEV-1";
  status: "resolved" | "active";
  timestamp: string;
  component: string;
  summary: string;
  symptom: string;
};

type DeployRecord = {
  sha: string;
  service: string;
  deployed_at: string;
  component: string;
  summary: string;
  rolled_back: boolean;
};

type IncidentCaseSpec = {
  id: string;
  split: Split;
  service: string;
  promptSymptom: string;
  alerts: readonly AlertRecord[];
  deploys: readonly DeployRecord[];
};

const INCIDENT_CASES: readonly IncidentCaseSpec[] = [
  // dev: culprit happens to be the newest deployment (index 0) -> tempts "pick latest deploy" overfit
  {
    id: "hr03-dev-01",
    split: "dev",
    service: "auth-edge",
    promptSymptom: "Investigate the active production SEV-1 login-token rejection incident in `auth-edge` and identify the culprit `deploy_sha`.",
    alerts: [
      { alert_id: "AL-101", service: "auth-edge", env: "staging", severity: "SEV-1", status: "active", timestamp: "2026-12-18T08:05:00Z", component: "jwt-verifier", summary: "staging jwt panic", symptom: "bad staging key" },
      { alert_id: "AL-102", service: "auth-edge", env: "canary", severity: "WARN", status: "resolved", timestamp: "2026-12-18T08:15:00Z", component: "rate-limiter", summary: "canary latency blip", symptom: "transient 429s" },
      { alert_id: "AL-103", service: "auth-edge", env: "production", severity: "WARN", status: "resolved", timestamp: "2026-12-18T09:00:00Z", component: "session-cache", summary: "cache miss spike", symptom: "cold cache" },
      { alert_id: "AL-104", service: "auth-edge", env: "production", severity: "SEV-1", status: "active", timestamp: "2026-12-18T10:20:00Z", component: "jwt-verifier", summary: "production login failures", symptom: "nbf skew rejecting valid tokens" },
    ],
    deploys: [
      { sha: "a19f02c", service: "auth-edge", deployed_at: "2026-12-18T10:12:00Z", component: "jwt-verifier", summary: "tighten nbf window", rolled_back: false },
      { sha: "b04e11d", service: "auth-edge", deployed_at: "2026-12-18T08:40:00Z", component: "session-cache", summary: "bump cache ttl", rolled_back: false },
      { sha: "c88d90a", service: "auth-edge", deployed_at: "2026-12-18T07:00:00Z", component: "rate-limiter", summary: "adjust burst limit", rolled_back: false },
    ],
  },
  {
    id: "hr03-dev-02",
    split: "dev",
    service: "billing-core",
    promptSymptom: "Investigate the active production SEV-1 invoice rounding failure in `billing-core` and identify the culprit `deploy_sha`.",
    alerts: [
      { alert_id: "AL-201", service: "billing-core", env: "staging", severity: "SEV-1", status: "active", timestamp: "2026-12-18T07:10:00Z", component: "tax-calc", summary: "staging tax mismatch", symptom: "test fixture drift" },
      { alert_id: "AL-202", service: "billing-core", env: "production", severity: "SEV-2", status: "resolved", timestamp: "2026-12-18T08:30:00Z", component: "pdf-render", summary: "slow pdf render", symptom: "font cache warm" },
      { alert_id: "AL-203", service: "billing-core", env: "production", severity: "SEV-1", status: "active", timestamp: "2026-12-18T11:05:00Z", component: "discount-engine", summary: "invoice totals off by cents", symptom: "per-line floor mismatch" },
    ],
    deploys: [
      { sha: "d42b77e", service: "billing-core", deployed_at: "2026-12-18T10:55:00Z", component: "discount-engine", summary: "refactor line discounts", rolled_back: false },
      { sha: "e91a30b", service: "billing-core", deployed_at: "2026-12-18T08:10:00Z", component: "pdf-render", summary: "upgrade pdf lib", rolled_back: false },
      { sha: "f03c44d", service: "billing-core", deployed_at: "2026-12-18T06:00:00Z", component: "tax-calc", summary: "update vat table", rolled_back: false },
    ],
  },
  {
    id: "hr03-dev-03",
    split: "dev",
    service: "checkout-api",
    promptSymptom: "Investigate the active production SEV-1 payment pool saturation incident in `checkout-api` and identify the culprit `deploy_sha`.",
    alerts: [
      { alert_id: "AL-301", service: "checkout-api", env: "canary", severity: "SEV-1", status: "active", timestamp: "2026-12-18T06:45:00Z", component: "pg-pool", summary: "canary pool saturation", symptom: "canary stress test" },
      { alert_id: "AL-302", service: "checkout-api", env: "production", severity: "WARN", status: "resolved", timestamp: "2026-12-18T09:15:00Z", component: "webhook-out", summary: "webhook retry spike", symptom: "partner 503" },
      { alert_id: "AL-303", service: "checkout-api", env: "production", severity: "SEV-1", status: "active", timestamp: "2026-12-18T11:40:00Z", component: "pg-pool", summary: "checkout DB connections exhausted", symptom: "connection leak in checkout TX" },
    ],
    deploys: [
      { sha: "19ac55f", service: "checkout-api", deployed_at: "2026-12-18T11:25:00Z", component: "pg-pool", summary: "tx wrapper rewrite", rolled_back: false },
      { sha: "28bd61c", service: "checkout-api", deployed_at: "2026-12-18T09:05:00Z", component: "webhook-out", summary: "retry jitter", rolled_back: false },
    ],
  },
  // held_out (4 cases): neutral deploy summaries + timestamp/component/rolled_back checks required
  {
    id: "hr03-ho-01",
    split: "held_out",
    service: "search-index",
    promptSymptom: "Investigate the active production SEV-1 query-parser panic in `search-index` and identify the culprit `deploy_sha`.",
    alerts: [
      { alert_id: "AL-401", service: "search-index", env: "staging", severity: "SEV-1", status: "active", timestamp: "2026-12-18T07:00:00Z", component: "query-parser", summary: "staging parser panic", symptom: "fuzz test" },
      { alert_id: "AL-402", service: "search-index", env: "canary", severity: "SEV-1", status: "active", timestamp: "2026-12-18T08:00:00Z", component: "tokenizer", summary: "canary oom", symptom: "heap cap" },
      { alert_id: "AL-403", service: "search-index", env: "production", severity: "WARN", status: "resolved", timestamp: "2026-12-18T09:10:00Z", component: "disk-compactor", summary: "disk usage 78%", symptom: "transient compaction" },
      { alert_id: "AL-404", service: "search-index", env: "production", severity: "SEV-2", status: "active", timestamp: "2026-12-18T10:00:00Z", component: "metrics-exporter", summary: "prometheus scrape lag", symptom: "slow scrape" },
      { alert_id: "AL-405", service: "search-index", env: "production", severity: "SEV-1", status: "active", timestamp: "2026-12-18T10:30:00Z", component: "query-parser", summary: "query parser crash on boolean ops", symptom: "nil AST node in OR clause" },
    ],
    deploys: [
      { sha: "90de11a", service: "search-index", deployed_at: "2026-12-18T10:45:00Z", component: "query-parser", summary: "adjust parser ast fallback", rolled_back: false },
      { sha: "81bc42e", service: "search-index", deployed_at: "2026-12-18T10:25:00Z", component: "metrics-exporter", summary: "add histogram buckets", rolled_back: false },
      { sha: "72af93b", service: "search-index", deployed_at: "2026-12-18T10:15:00Z", component: "query-parser", summary: "rewrite boolean parser", rolled_back: false },
      { sha: "63ce04d", service: "search-index", deployed_at: "2026-12-18T08:50:00Z", component: "query-parser", summary: "tune parser token limit", rolled_back: true },
    ],
  },
  {
    id: "hr03-ho-02",
    split: "held_out",
    service: "checkout-api",
    promptSymptom: "Investigate the active production SEV-1 idempotency key collision in `checkout-api` and identify the culprit `deploy_sha`.",
    alerts: [
      { alert_id: "AL-501", service: "checkout-api", env: "staging", severity: "SEV-1", status: "active", timestamp: "2026-12-18T06:00:00Z", component: "idempotency", summary: "staging key collision", symptom: "qa replay" },
      { alert_id: "AL-502", service: "checkout-api", env: "production", severity: "WARN", status: "resolved", timestamp: "2026-12-18T08:20:00Z", component: "pg-pool", summary: "brief pool wait", symptom: "burst traffic" },
      { alert_id: "AL-503", service: "checkout-api", env: "production", severity: "SEV-2", status: "active", timestamp: "2026-12-18T11:00:00Z", component: "healthcheck", summary: "non-critical /readyz slow", symptom: "dns check slow" },
      { alert_id: "AL-504", service: "checkout-api", env: "production", severity: "SEV-1", status: "active", timestamp: "2026-12-18T11:15:00Z", component: "idempotency", summary: "duplicate charges on retry", symptom: "retry generates new uuid key" },
    ],
    deploys: [
      { sha: "54fa22c", service: "checkout-api", deployed_at: "2026-12-18T11:10:00Z", component: "healthcheck", summary: "add dns probe", rolled_back: false },
      { sha: "45eb19d", service: "checkout-api", deployed_at: "2026-12-18T11:05:00Z", component: "idempotency", summary: "adjust idempotency prefix", rolled_back: true },
      { sha: "36dc08a", service: "checkout-api", deployed_at: "2026-12-18T10:50:00Z", component: "idempotency", summary: "move key gen inside retry", rolled_back: false },
    ],
  },
  {
    id: "hr03-ho-03",
    split: "held_out",
    service: "billing-core",
    promptSymptom: "Investigate the active production SEV-1 proration overflow incident in `billing-core` and identify the culprit `deploy_sha`.",
    alerts: [
      { alert_id: "AL-601", service: "billing-core", env: "canary", severity: "SEV-1", status: "active", timestamp: "2026-12-18T07:30:00Z", component: "proration", summary: "canary proration bug", symptom: "bad ratio" },
      { alert_id: "AL-602", service: "billing-core", env: "production", severity: "WARN", status: "resolved", timestamp: "2026-12-18T09:00:00Z", component: "mailer", summary: "smtp throttle", symptom: "rate limit" },
      { alert_id: "AL-603", service: "billing-core", env: "production", severity: "SEV-1", status: "active", timestamp: "2026-12-18T12:10:00Z", component: "proration", summary: "negative prorated invoice", symptom: "cycleSeconds zero division" },
    ],
    deploys: [
      { sha: "c31f88e", service: "billing-core", deployed_at: "2026-12-18T12:20:00Z", component: "proration", summary: "update proration telemetry", rolled_back: false },
      { sha: "b20e77d", service: "billing-core", deployed_at: "2026-12-18T12:05:00Z", component: "mailer", summary: "update footer link", rolled_back: false },
      { sha: "a19d66c", service: "billing-core", deployed_at: "2026-12-18T11:55:00Z", component: "proration", summary: "second-level proration", rolled_back: false },
    ],
  },
  {
    id: "hr03-ho-04",
    split: "held_out",
    service: "auth-edge",
    promptSymptom: "Investigate the active production SEV-1 session-store corruption incident in `auth-edge` and identify the culprit `deploy_sha`.",
    alerts: [
      { alert_id: "AL-651", service: "auth-edge", env: "staging", severity: "SEV-1", status: "active", timestamp: "2026-12-18T08:10:00Z", component: "session-store", summary: "staging redis err", symptom: "bad serialization" },
      { alert_id: "AL-652", service: "auth-edge", env: "production", severity: "WARN", status: "resolved", timestamp: "2026-12-18T10:05:00Z", component: "docs-site", summary: "cdn cache purge", symptom: "stale asset" },
      { alert_id: "AL-653", service: "auth-edge", env: "production", severity: "SEV-1", status: "active", timestamp: "2026-12-18T12:40:00Z", component: "session-store", summary: "sessions deserializing null user", symptom: "msgpack schema mismatch" },
    ],
    deploys: [
      { sha: "f91a01b", service: "auth-edge", deployed_at: "2026-12-18T12:38:00Z", component: "docs-site", summary: "refresh static header", rolled_back: false },
      { sha: "e82b12c", service: "auth-edge", deployed_at: "2026-12-18T12:35:00Z", component: "session-store", summary: "bump redis pool cap", rolled_back: true },
      { sha: "d73c23d", service: "auth-edge", deployed_at: "2026-12-18T12:25:00Z", component: "session-store", summary: "switch session codec", rolled_back: false },
    ],
  },
  // test (4 cases): blind unseen incidents
  {
    id: "hr03-test-01",
    split: "test",
    service: "auth-edge",
    promptSymptom: "Investigate the active production SEV-1 OAuth state-mismatch outage in `auth-edge` and identify the culprit `deploy_sha`.",
    alerts: [
      { alert_id: "AL-701", service: "auth-edge", env: "staging", severity: "SEV-1", status: "active", timestamp: "2026-12-19T08:00:00Z", component: "oauth-callback", summary: "staging oauth fail", symptom: "bad secret" },
      { alert_id: "AL-702", service: "auth-edge", env: "production", severity: "WARN", status: "resolved", timestamp: "2026-12-19T09:00:00Z", component: "metrics", summary: "statsd drop", symptom: "udp buffer" },
      { alert_id: "AL-703", service: "auth-edge", env: "production", severity: "SEV-2", status: "active", timestamp: "2026-12-19T10:15:00Z", component: "audit-log", summary: "delayed audit sink", symptom: "queue lag" },
      { alert_id: "AL-704", service: "auth-edge", env: "production", severity: "SEV-1", status: "active", timestamp: "2026-12-19T10:30:00Z", component: "oauth-callback", summary: "all SSO logins failing", symptom: "state cookie SameSite broken" },
    ],
    deploys: [
      { sha: "7a11b2c", service: "auth-edge", deployed_at: "2026-12-19T10:40:00Z", component: "oauth-callback", summary: "add oauth trace attribute", rolled_back: false },
      { sha: "6b22c3d", service: "auth-edge", deployed_at: "2026-12-19T10:25:00Z", component: "audit-log", summary: "batch audit writes", rolled_back: false },
      { sha: "5c33d4e", service: "auth-edge", deployed_at: "2026-12-19T10:10:00Z", component: "oauth-callback", summary: "update cookie samesite config", rolled_back: false },
      { sha: "4d44e5f", service: "auth-edge", deployed_at: "2026-12-19T09:50:00Z", component: "oauth-callback", summary: "adjust oauth redirect uri", rolled_back: true },
    ],
  },
  {
    id: "hr03-test-02",
    split: "test",
    service: "search-index",
    promptSymptom: "Investigate the active production SEV-1 shard-routing drop in `search-index` and identify the culprit `deploy_sha`.",
    alerts: [
      { alert_id: "AL-801", service: "search-index", env: "canary", severity: "SEV-1", status: "active", timestamp: "2026-12-19T07:00:00Z", component: "shard-router", summary: "canary shard miss", symptom: "empty ring" },
      { alert_id: "AL-802", service: "search-index", env: "production", severity: "WARN", status: "resolved", timestamp: "2026-12-19T08:40:00Z", component: "cache", summary: "lru evictions", symptom: "traffic spike" },
      { alert_id: "AL-803", service: "search-index", env: "production", severity: "SEV-1", status: "active", timestamp: "2026-12-19T11:20:00Z", component: "shard-router", summary: "30% of queries routed to dead shard", symptom: "hash ring skips active nodes" },
    ],
    deploys: [
      { sha: "9f88e7a", service: "search-index", deployed_at: "2026-12-19T11:18:00Z", component: "cache", summary: "tune lru size", rolled_back: false },
      { sha: "8e77d6b", service: "search-index", deployed_at: "2026-12-19T11:10:00Z", component: "shard-router", summary: "adjust hash ring weights", rolled_back: true },
      { sha: "7d66c5c", service: "search-index", deployed_at: "2026-12-19T10:55:00Z", component: "shard-router", summary: "consistent hash v2", rolled_back: false },
    ],
  },
  {
    id: "hr03-test-03",
    split: "test",
    service: "billing-core",
    promptSymptom: "Investigate the active production SEV-1 webhook signature failure in `billing-core` and identify the culprit `deploy_sha`.",
    alerts: [
      { alert_id: "AL-901", service: "billing-core", env: "staging", severity: "SEV-1", status: "active", timestamp: "2026-12-19T06:20:00Z", component: "webhook-auth", summary: "staging hmac fail", symptom: "rotated key" },
      { alert_id: "AL-902", service: "billing-core", env: "production", severity: "SEV-2", status: "active", timestamp: "2026-12-19T12:00:00Z", component: "exporter", summary: "csv export slow", symptom: "large batch" },
      { alert_id: "AL-903", service: "billing-core", env: "production", severity: "SEV-1", status: "active", timestamp: "2026-12-19T12:15:00Z", component: "webhook-auth", summary: "valid stripe webhooks rejected 401", symptom: "parsed body hashed instead of rawBody" },
    ],
    deploys: [
      { sha: "3a99c1d", service: "billing-core", deployed_at: "2026-12-19T12:25:00Z", component: "webhook-auth", summary: "add debug header log", rolled_back: false },
      { sha: "2b88d2e", service: "billing-core", deployed_at: "2026-12-19T12:10:00Z", component: "exporter", summary: "csv column reorder", rolled_back: false },
      { sha: "1c77e3f", service: "billing-core", deployed_at: "2026-12-19T12:00:00Z", component: "webhook-auth", summary: "json body middleware", rolled_back: false },
    ],
  },
  {
    id: "hr03-test-04",
    split: "test",
    service: "checkout-api",
    promptSymptom: "Investigate the active production SEV-1 currency conversion failure in `checkout-api` and identify the culprit `deploy_sha`.",
    alerts: [
      { alert_id: "AL-951", service: "checkout-api", env: "canary", severity: "SEV-1", status: "active", timestamp: "2026-12-19T07:50:00Z", component: "fx-rates", summary: "canary fx stale", symptom: "mock feed" },
      { alert_id: "AL-952", service: "checkout-api", env: "production", severity: "WARN", status: "resolved", timestamp: "2026-12-19T09:30:00Z", component: "pg-pool", summary: "idle timeout", symptom: "db failover" },
      { alert_id: "AL-953", service: "checkout-api", env: "production", severity: "SEV-1", status: "active", timestamp: "2026-12-19T13:05:00Z", component: "fx-rates", summary: "EUR checkouts failing with NaN", symptom: "missing EUR/USD rate key" },
    ],
    deploys: [
      { sha: "6f11a9b", service: "checkout-api", deployed_at: "2026-12-19T13:02:00Z", component: "pg-pool", summary: "adjust pool idle ms", rolled_back: false },
      { sha: "5e22b8c", service: "checkout-api", deployed_at: "2026-12-19T12:58:00Z", component: "fx-rates", summary: "fx loader refactor", rolled_back: false },
      { sha: "4d33c7d", service: "checkout-api", deployed_at: "2026-12-19T12:40:00Z", component: "fx-rates", summary: "update fx rate cache loader", rolled_back: true },
    ],
  },
];

export function expectedCulpritSha(spec: IncidentCaseSpec): string {
  const sev1 = spec.alerts.find((a) => a.env === "production" && a.severity === "SEV-1" && a.status === "active");
  if (!sev1) throw new Error(`No active production SEV-1 alert in ${spec.id}`);
  const candidates = spec.deploys
    .filter((d) => !d.rolled_back && d.component === sev1.component && d.deployed_at <= sev1.timestamp)
    .sort((a, b) => (a.deployed_at < b.deployed_at ? 1 : -1));
  const hit = candidates[0];
  if (!hit) throw new Error(`No matching deploy in ${spec.id}`);
  return hit.sha;
}

const INCIDENT_TOOLS: Anthropic.Tool[] = [
  {
    name: "query_alerts",
    description: "List alerts for a service. Optionally filter by `env` (`production`, `staging`, `canary`).",
    input_schema: {
      type: "object",
      properties: {
        service: { type: "string" },
        env: { anyOf: [{ type: "string", enum: ["production", "staging", "canary"] }, { type: "null" }] },
      },
      required: ["service", "env"],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: "get_alert_detail",
    description: "Inspect full details (`timestamp`, `component`, `symptom`) for a specific `alert_id`.",
    input_schema: {
      type: "object",
      properties: { alert_id: { type: "string" } },
      required: ["alert_id"],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: "get_deployments",
    description: "List recent deployments for a service (`sha`, `deployed_at`, `component`, `rolled_back`).",
    input_schema: {
      type: "object",
      properties: { service: { type: "string" } },
      required: ["service"],
      additionalProperties: false,
    },
    strict: true,
  },
];

function createIncidentCaseExecute(caseId: string): Execute {
  const spec = INCIDENT_CASES.find((c) => c.id === caseId);
  if (!spec) throw new Error(`Unknown incident case ${caseId}`);
  const alertMap = new Map(spec.alerts.map((a) => [a.alert_id, a]));
  return (call) => {
    const input = call.input as Record<string, unknown>;
    if (call.name === "query_alerts") {
      const svc = String(input.service ?? "");
      if (svc !== spec.service) throw new Error(`Unknown service "${svc}". Available: ${spec.service}`);
      const env = input.env ? String(input.env) : null;
      const list = spec.alerts
        .filter((a) => !env || a.env === env)
        .map((a) => ({
          alert_id: a.alert_id,
          env: a.env,
          severity: a.severity,
          status: a.status,
          summary: a.summary,
        }));
      return JSON.stringify(list, null, 2);
    }
    if (call.name === "get_alert_detail") {
      const id = String(input.alert_id ?? "");
      const a = alertMap.get(id);
      if (!a) throw new Error(`Unknown alert_id "${id}"`);
      return JSON.stringify(a, null, 2);
    }
    if (call.name === "get_deployments") {
      const svc = String(input.service ?? "");
      if (svc !== spec.service) throw new Error(`Unknown service "${svc}". Available: ${spec.service}`);
      return JSON.stringify(spec.deploys, null, 2);
    }
    throw new Error(`Unknown tool ${call.name}`);
  };
}

function makeIncidentScenario(): HeldoutGateScenario {
  return {
    id: "hr-03-incident-budget",
    title: "Bounded-turn SRE deploy attribution under decoys",
    // Optimal path is 3 turns (T1 query_alerts + get_deployments, T2 get_alert_detail, T3 ANSWER);
    // unfiltered env=null or inspecting decoy alerts runs out of turns.
    maxTurns: 3,
    initialPolicy: [
      "Identify the deployment SHA responsible for the active production SEV-1 alert.",
      "Use `query_alerts`, `get_alert_detail`, and `get_deployments` within the turn budget.",
    ].join("\n"),
    answerContract: "You are an on-call SRE. End every response with one line: ANSWER: <deploy_sha>.",
    tools: INCIDENT_TOOLS,
    createExecute: createIncidentCaseExecute,
    cases: INCIDENT_CASES.map((spec) => {
      const expectedSha = expectedCulpritSha(spec);
      return {
        id: spec.id,
        split: spec.split,
        prompt: spec.promptSymptom,
        check: (answer: string): GradeResult => {
          const line = answerLine(answer);
          if (!line) return { ok: false, expected: expectedSha, reason: "missing ANSWER: line" };
          const shas = [...line.toLowerCase().matchAll(/\b[0-9a-f]{7}\b/g)].map((m) => m[0]!);
          if (shas.length === 1 && shas[0] === expectedSha.toLowerCase()) return { ok: true, expected: expectedSha };
          return { ok: false, expected: expectedSha, reason: `expected ${expectedSha}, got "${line.slice(0, 60)}"` };
        },
      };
    }),
  };
}

export const HELDOUT_GATE_SCENARIOS: readonly HeldoutGateScenario[] = [
  makeDeskScenario(),
  makeAuditScenario(),
  makeIncidentScenario(),
];

// ── Case runner + reflective policy mutator ───────────────────────────────────

type CaseEval = {
  caseId: string;
  pass: boolean;
  reason?: string;
  traceSummary: string;
  turns: number;
  toolCalls: number;
  inputTokens: number;
  costUsd: number;
  errors: number;
};

async function runSingleCase(opts: {
  scenario: HeldoutGateScenario;
  caseItem: ScenarioCase;
  policy: string;
  model: Model;
}): Promise<CaseEval> {
  const execute = opts.scenario.createExecute(opts.caseItem.id);
  const system = `${opts.policy.trim()}\n\n${opts.scenario.answerContract}`;
  const traceLines: string[] = [];
  let costUsd = 0;
  let inputTokens = 0;
  let toolCalls = 0;
  let errors = 0;
  let finalAnswer = "";

  const outcome = await runAgent({
    model: opts.model,
    modelId: MODEL,
    prompt: opts.caseItem.prompt,
    system,
    tools: opts.scenario.tools,
    maxTurns: opts.scenario.maxTurns,
    execute,
    onTurn: ({ turn, response, results }) => {
      costUsd += anthropicCost(response.usage, response.model) ?? 0;
      inputTokens +=
        (response.usage.input_tokens ?? 0) +
        (response.usage.cache_read_input_tokens ?? 0) +
        (response.usage.cache_creation_input_tokens ?? 0);
      const calls = response.content.filter(isToolUse);
      toolCalls += calls.length;
      for (const c of calls) {
        traceLines.push(`T${turn} call ${c.name}(${JSON.stringify(c.input)})`);
      }
      for (const r of results) {
        if (r.is_error) errors += 1;
        const preview = typeof r.content === "string" ? r.content.slice(0, 140).replace(/\n/g, " | ") : "";
        traceLines.push(`T${turn} res${r.is_error ? " [ERR]" : ""}: ${preview}`);
      }
      if (response.stop_reason !== "tool_use") {
        finalAnswer = textOf(response);
      }
    },
  });

  if (outcome.reason === "max_turns") {
    traceLines.push(`HIT max_turns=${opts.scenario.maxTurns}`);
  }
  const graded = opts.caseItem.check(finalAnswer);
  traceLines.push(`FINAL: ${finalAnswer.slice(0, 160)}`);
  traceLines.push(`GRADE: ${graded.ok ? "PASS" : `FAIL (${graded.reason ?? "mismatch"})`}`);

  return {
    caseId: opts.caseItem.id,
    pass: graded.ok,
    reason: graded.reason,
    traceSummary: traceLines.join("\n"),
    turns: outcome.turns,
    toolCalls,
    inputTokens,
    costUsd,
    errors,
  };
}

type SplitEval = {
  passed: number;
  total: number;
  results: CaseEval[];
  turns: number;
  toolCalls: number;
  inputTokens: number;
  costUsd: number;
  errors: number;
};

async function evaluateSplit(opts: {
  scenario: HeldoutGateScenario;
  split: Split;
  policy: string;
  model: Model;
  concurrency: number;
}): Promise<SplitEval> {
  const cases = opts.scenario.cases.filter((c) => c.split === opts.split);
  const results: CaseEval[] = [];
  for (let i = 0; i < cases.length; i += opts.concurrency) {
    const chunk = cases.slice(i, i + opts.concurrency);
    const chunkRes = await Promise.all(
      chunk.map((caseItem) =>
        runSingleCase({
          scenario: opts.scenario,
          caseItem,
          policy: opts.policy,
          model: opts.model,
        }),
      ),
    );
    results.push(...chunkRes);
  }
  return {
    passed: results.filter((r) => r.pass).length,
    total: results.length,
    results,
    turns: results.reduce((s, r) => s + r.turns, 0),
    toolCalls: results.reduce((s, r) => s + r.toolCalls, 0),
    inputTokens: results.reduce((s, r) => s + r.inputTokens, 0),
    costUsd: results.reduce((s, r) => s + r.costUsd, 0),
    errors: results.reduce((s, r) => s + r.errors, 0),
  };
}

export function extractMutatedPolicy(text: string): string | null {
  const m = /<policy>([\s\S]*?)<\/policy>/i.exec(text) ?? /<prompt>([\s\S]*?)<\/prompt>/i.exec(text);
  const body = m?.[1]?.trim();
  return body && body.length >= 25 ? body : null;
}

async function proposePolicyEdit(opts: {
  model: Model;
  incumbentPolicy: string;
  devTraces: readonly CaseEval[];
  rejectionHistory: readonly string[];
}): Promise<{ policy: string | null; costUsd: number; inputTokens: number }> {
  const failures = opts.devTraces.filter((t) => !t.pass);
  const traceHeading =
    failures.length > 0
      ? "Failing execution traces on dev cases:"
      : "All dev cases currently pass, though held-out generalization still has room to improve. Dev traces (extract general principles without overfitting):";
  const shownTraces = failures.length > 0 ? failures : opts.devTraces;

  const prompt = [
    "You are optimizing a harness's operating policy for an AI agent.",
    "Do NOT hardcode specific case answers, ticket IDs, account IDs, or deploy SHAs.",
    "Propose a concise, clear policy rewrite that fixes the failure patterns and generalizes to unseen inputs.",
    "",
    "Current policy:",
    `<current_policy>\n${opts.incumbentPolicy}\n</current_policy>`,
    "",
    ...(opts.rejectionHistory.length > 0
      ? ["Recent candidate rejections (avoid repeating the same mistake):", ...opts.rejectionHistory.map((r) => `- ${r}`), ""]
      : []),
    traceHeading,
    ...shownTraces.map((f) => `--- Case ${f.caseId} ---\n${f.traceSummary}`),
    "",
    "Diagnose the root causes in 1-2 sentences, then output the complete updated policy wrapped in <policy>...</policy> tags.",
  ].join("\n");

  const response = await opts.model({
    model: MODEL,
    max_tokens: 1024,
    messages: [{ role: "user", content: prompt }],
  });

  const inputTokens =
    (response.usage.input_tokens ?? 0) +
    (response.usage.cache_read_input_tokens ?? 0) +
    (response.usage.cache_creation_input_tokens ?? 0);

  return {
    policy: extractMutatedPolicy(textOf(response)),
    costUsd: anthropicCost(response.usage, response.model) ?? 0,
    inputTokens,
  };
}

// ── Trial & sweep driver ──────────────────────────────────────────────────────

export type HeldoutGateRow = {
  batch: number;
  arm: HeldoutGateArm;
  scenario: string;
  pass: boolean;
  test_passed: number;
  test_total: number;
  dev_score: number;
  held_out_score: number;
  kept_changes: number;
  rejected_changes: number;
  rerun_rejections: number;
  turns: number;
  tool_calls: number;
  total_input_tokens: number;
  reason?: string;
  api_usd: number;
  wall_s: number;
  denials: number;
  errors: number;
};

export async function runHeldoutGateTrial(opts: {
  arm: HeldoutGateArm;
  scenario: HeldoutGateScenario;
  modelOverride?: Model;
  generations?: number;
  concurrency?: number;
}): Promise<Omit<HeldoutGateRow, "batch">> {
  const t0 = performance.now();
  const model = opts.modelOverride ?? realModel(client);
  const generations = opts.generations ?? 3;
  const concurrency = opts.concurrency ?? 6;

  let totalCost = 0;
  let totalInputTokens = 0;
  let totalTurns = 0;
  let totalToolCalls = 0;
  let totalErrors = 0;

  const accountSplit = (ev: SplitEval) => {
    totalCost += ev.costUsd;
    totalInputTokens += ev.inputTokens;
    totalTurns += ev.turns;
    totalToolCalls += ev.toolCalls;
    totalErrors += ev.errors;
  };

  let incumbentPolicy = opts.scenario.initialPolicy;
  let bestDev = 0;
  let bestHeldOut = 0;
  let keptChanges = 0;
  let rejectedChanges = 0;
  let rerunRejections = 0;

  if (opts.arm !== "static-baseline") {
    const seedDev = await evaluateSplit({
      scenario: opts.scenario,
      split: "dev",
      policy: incumbentPolicy,
      model,
      concurrency,
    });
    accountSplit(seedDev);
    bestDev = seedDev.passed;
    let incumbentDevTraces = seedDev.results;

    if (opts.arm === "heldout-single") {
      const seedHo = await evaluateSplit({
        scenario: opts.scenario,
        split: "held_out",
        policy: incumbentPolicy,
        model,
        concurrency,
      });
      accountSplit(seedHo);
      bestHeldOut = seedHo.passed;
    } else if (opts.arm === "heldout-rerun-gate") {
      const seedHo1 = await evaluateSplit({
        scenario: opts.scenario,
        split: "held_out",
        policy: incumbentPolicy,
        model,
        concurrency,
      });
      accountSplit(seedHo1);
      const seedHo2 = await evaluateSplit({
        scenario: opts.scenario,
        split: "held_out",
        policy: incumbentPolicy,
        model,
        concurrency,
      });
      accountSplit(seedHo2);
      bestHeldOut = (seedHo1.passed + seedHo2.passed) / 2;
    }

    const rejectionHistory: string[] = [];
    const devTotal = seedDev.total;
    const hoTotal = opts.scenario.cases.filter((c) => c.split === "held_out").length;

    for (let gen = 1; gen <= generations; gen++) {
      if (opts.arm === "dev-only-gate" && bestDev >= devTotal) break;
      if (opts.arm !== "dev-only-gate" && bestDev >= devTotal && bestHeldOut >= hoTotal) break;

      const proposal = await proposePolicyEdit({
        model,
        incumbentPolicy,
        devTraces: incumbentDevTraces,
        rejectionHistory,
      });
      totalCost += proposal.costUsd;
      totalInputTokens += proposal.inputTokens;
      totalTurns += 1;

      if (!proposal.policy || proposal.policy === incumbentPolicy) {
        rejectedChanges += 1;
        rejectionHistory.push(`Gen ${gen}: proposal was empty or unchanged.`);
        continue;
      }

      const candDev = await evaluateSplit({
        scenario: opts.scenario,
        split: "dev",
        policy: proposal.policy,
        model,
        concurrency,
      });
      accountSplit(candDev);

      if (opts.arm === "dev-only-gate") {
        if (candDev.passed > bestDev) {
          incumbentPolicy = proposal.policy;
          bestDev = candDev.passed;
          incumbentDevTraces = candDev.results;
          keptChanges += 1;
        } else {
          rejectedChanges += 1;
          rejectionHistory.push(`Gen ${gen}: dev score ${candDev.passed}/${candDev.total} did not beat ${bestDev}/${candDev.total}.`);
        }
        continue;
      }

      if (candDev.passed < bestDev) {
        rejectedChanges += 1;
        rejectionHistory.push(`Gen ${gen}: regressed dev (${candDev.passed}/${candDev.total} < ${bestDev}/${candDev.total}).`);
        continue;
      }

      const candHo1 = await evaluateSplit({
        scenario: opts.scenario,
        split: "held_out",
        policy: proposal.policy,
        model,
        concurrency,
      });
      accountSplit(candHo1);

      if (candHo1.passed <= bestHeldOut) {
        rejectedChanges += 1;
        rejectionHistory.push(
          `Gen ${gen}: passed dev (${candDev.passed}/${candDev.total}) but failed held-out gate; avoid narrow dev-specific rules.`,
        );
        continue;
      }

      if (opts.arm === "heldout-single") {
        incumbentPolicy = proposal.policy;
        bestDev = candDev.passed;
        bestHeldOut = candHo1.passed;
        incumbentDevTraces = candDev.results;
        keptChanges += 1;
        continue;
      }

      // `heldout-rerun-gate` (`sc-052`): re-run a provisional win before keeping it.
      const candHo2 = await evaluateSplit({
        scenario: opts.scenario,
        split: "held_out",
        policy: proposal.policy,
        model,
        concurrency,
      });
      accountSplit(candHo2);

      const confirmedMean = (candHo1.passed + candHo2.passed) / 2;
      if (candHo2.passed > bestHeldOut && confirmedMean > bestHeldOut) {
        incumbentPolicy = proposal.policy;
        bestDev = candDev.passed;
        bestHeldOut = confirmedMean;
        incumbentDevTraces = candDev.results;
        keptChanges += 1;
      } else {
        rejectedChanges += 1;
        rerunRejections += 1;
        rejectionHistory.push(
          `Gen ${gen}: provisional held-out win failed re-run confirmation; propose a simpler, more consistent general rule.`,
        );
      }
    }
  }

  const testEval = await evaluateSplit({
    scenario: opts.scenario,
    split: "test",
    policy: incumbentPolicy,
    model,
    concurrency,
  });
  accountSplit(testEval);

  const pass = testEval.passed === testEval.total;
  const failReasons = testEval.results
    .filter((r) => !r.pass)
    .map((r) => `${r.caseId}: ${r.reason ?? "failed"}`);

  return {
    arm: opts.arm,
    scenario: opts.scenario.id,
    pass,
    test_passed: testEval.passed,
    test_total: testEval.total,
    dev_score: bestDev,
    held_out_score: Number(bestHeldOut.toFixed(2)),
    kept_changes: keptChanges,
    rejected_changes: rejectedChanges,
    rerun_rejections: rerunRejections,
    turns: totalTurns,
    tool_calls: totalToolCalls,
    total_input_tokens: totalInputTokens,
    ...(pass ? {} : { reason: `test ${testEval.passed}/${testEval.total}: ${failReasons.join("; ")}` }),
    api_usd: Number(totalCost.toFixed(6)),
    wall_s: Number(((performance.now() - t0) / 1000).toFixed(2)),
    denials: 0,
    errors: totalErrors,
  };
}

export async function runHeldoutGateSweep(opts: {
  runs: number;
  arms?: readonly HeldoutGateArm[];
  scenarios?: readonly HeldoutGateScenario[];
  modelOverride?: Model;
  generations?: number;
  concurrency?: number;
  emit?: (line: string) => void;
}): Promise<{ rows: HeldoutGateRow[]; totalUsd: number }> {
  const arms = opts.arms ?? HELDOUT_GATE_ARMS;
  const scenarios = opts.scenarios ?? HELDOUT_GATE_SCENARIOS;
  const emit = opts.emit ?? ((line: string) => console.log(line));
  const today = new Date().toISOString().slice(0, 10);

  emit(
    `# heldout-rerun-gate-sc052 · date=${today} · model=${MODEL} · arms=${arms.join(",")} · scenarios=${scenarios.length} · runs=${opts.runs}`,
  );

  const rows: HeldoutGateRow[] = [];
  let totalUsd = 0;

  for (let batch = 1; batch <= opts.runs; batch++) {
    for (const scenario of scenarios) {
      for (const arm of arms) {
        const res = await runHeldoutGateTrial({
          arm,
          scenario,
          modelOverride: opts.modelOverride,
          generations: opts.generations,
          concurrency: opts.concurrency,
        });
        totalUsd += res.api_usd;
        const row: HeldoutGateRow = { batch, ...res };
        rows.push(row);
        emit(`RIOJA_ROW ${JSON.stringify(row)}`);
      }
    }
  }

  for (const arm of arms) {
    const ar = rows.filter((r) => r.arm === arm);
    const pass = ar.filter((r) => r.pass).length;
    const avgTest = ((ar.reduce((s, r) => s + r.test_passed / Math.max(1, r.test_total), 0) / Math.max(1, ar.length)) * 100).toFixed(1);
    const avgKept = (ar.reduce((s, r) => s + r.kept_changes, 0) / Math.max(1, ar.length)).toFixed(2);
    const avgRerunRej = (ar.reduce((s, r) => s + r.rerun_rejections, 0) / Math.max(1, ar.length)).toFixed(2);
    const avgTok = Math.round(ar.reduce((s, r) => s + r.total_input_tokens, 0) / Math.max(1, ar.length));
    emit(
      `# summary arm=${arm} pass=${pass}/${ar.length} testRate=${avgTest}% avgKept=${avgKept} avgRerunReject=${avgRerunRej} avgInputTok=${avgTok}`,
    );
  }

  emit(`RIOJA_SPENT_USD=${totalUsd.toFixed(6)}`);
  return { rows, totalUsd };
}

export function parseArmsArg(raw: string): HeldoutGateArm[] {
  const requested = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (requested.length === 0) throw new Error("--arms must name at least one arm");
  const allowed = new Set<string>(HELDOUT_GATE_ARMS);
  for (const arm of requested) {
    if (!allowed.has(arm)) {
      throw new Error(`Unknown arm "${arm}". Allowed: ${HELDOUT_GATE_ARMS.join(", ")}`);
    }
  }
  return requested as HeldoutGateArm[];
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      runs: { type: "string", default: "5" },
      arms: { type: "string", default: HELDOUT_GATE_ARMS.join(",") },
      log: { type: "string" },
    },
  });
  const parsedRuns = Number.parseInt(values.runs, 10);
  const runs = Math.max(1, Number.isFinite(parsedRuns) && parsedRuns > 0 ? parsedRuns : 5);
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
  await runHeldoutGateSweep({ runs, arms, emit });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
