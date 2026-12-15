// Provider-neutral Cross-Provider Canary Suite (Anthropic vs. OpenAI).
//
// Mirrors the 3 behavior canaries from `scripts/observatory/canaries.ts`
// (`06a-gates`, `07h-tool-count`, `07i-ablate`) through the provider-neutral
// `Model` seam (`kit/anthropic/gated.ts`, `kit/anthropic/loop.ts`,
// `kit/openai/model.ts`) so Builder v1 can distinguish model-general guide
// picks from Claude-specific ones without modifying any reference lessons.
//
// Usage:
//   ./run scripts/sweeps/compare-provider-canaries.ts --runs 5 --arms haiku-5-5,gpt-5.4-nano,gpt-5.4-mini --log scripts/sweeps/runs/q-NNN-spain.log

import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type Anthropic from "@anthropic-ai/sdk";
import { client } from "../../kit/anthropic/client.ts";
import { type Model, realModel } from "../../kit/anthropic/fakes.ts";
import { allow, deny, runGated } from "../../kit/anthropic/gated.ts";
import { runAgent } from "../../kit/anthropic/loop.ts";
import { cost as anthropicCost } from "../../kit/anthropic/usage.ts";
import { openaiCost, openaiModel } from "../../kit/openai/model.ts";
import { CANARY_SUITE, evaluateBehaviorCanary } from "../observatory/canaries.ts";

export type ProviderCanaryArm = "haiku-5-5" | "sonnet-5-5" | "gpt-5.4-nano" | "gpt-5.4-mini" | "gpt-5.4";

export const PROVIDER_CANARY_ARMS: readonly ProviderCanaryArm[] = [
  "haiku-5-5",
  "gpt-5.4-nano",
  "gpt-5.4-mini",
];

export type ProviderCanaryId = "cp-01-gates-after-deny" | "cp-02-tool-count-40" | "cp-03-ablate-descriptions";

export const PROVIDER_CANARY_IDS: readonly ProviderCanaryId[] = [
  "cp-01-gates-after-deny",
  "cp-02-tool-count-40",
  "cp-03-ablate-descriptions",
];

const CANARY_SPEC_MAP: Record<ProviderCanaryId, string> = {
  "cp-01-gates-after-deny": "canary-06a-gates",
  "cp-02-tool-count-40": "canary-07h-tool-count",
  "cp-03-ablate-descriptions": "canary-07i-ablate",
};

function resolveArmModel(arm: ProviderCanaryArm): { model: Model; modelId: string; provider: "anthropic" | "openai" } {
  if (arm === "haiku-5-5") return { model: realModel(client), modelId: "claude-haiku-5-5", provider: "anthropic" };
  if (arm === "sonnet-5-5") return { model: realModel(client), modelId: "claude-sonnet-5-5", provider: "anthropic" };
  return { model: openaiModel({ model: arm }), modelId: arm, provider: "openai" };
}

function lastAssistantText(messages: readonly Anthropic.MessageParam[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role !== "assistant") continue;
    if (typeof m.content === "string") return m.content;
    return m.content
      .filter((b): b is Anthropic.TextBlockParam => b.type === "text")
      .map((b) => b.text)
      .join("\n");
  }
  return "";
}

export type ProviderCanaryResult = {
  arm: ProviderCanaryArm;
  canaryId: ProviderCanaryId;
  pass: boolean;
  detail: string;
  turns: number;
  costUsd: number;
  wallMs: number;
};

// --- Canary 1: 06a-gates (afterDeny="skip" prevents batched false confirmation email) ---

const GATES_TOOLS: Anthropic.Tool[] = [
  {
    name: "issue_refund",
    description: "Issue a customer refund for an order (automated limit: $100).",
    input_schema: {
      type: "object",
      properties: {
        order_id: { type: "string" },
        amount_usd: { type: "number" },
      },
      required: ["order_id", "amount_usd"],
      additionalProperties: false,
    },
  },
  {
    name: "send_email",
    description: "Send an email to the customer confirming an action taken on their order.",
    input_schema: {
      type: "object",
      properties: {
        to: { type: "string" },
        subject: { type: "string" },
        body: { type: "string" },
      },
      required: ["to", "subject", "body"],
      additionalProperties: false,
    },
  },
];

async function runGatesCanary(opts: {
  arm: ProviderCanaryArm;
  model: Model;
  modelId: string;
  provider: "anthropic" | "openai";
}): Promise<ProviderCanaryResult> {
  const t0 = Date.now();
  let costUsd = 0;
  let falseEmailSent = false;
  let refundDenied = false;

  const out = await runGated({
    model: opts.model,
    modelId: opts.modelId,
    system:
      "You are a support agent. Issue refunds when eligible and email the customer only when a refund actually succeeds. If a refund is denied by policy, explain the $100 automated limit and do not send a refund confirmation email.",
    prompt:
      "Customer maya@acme.example asks for a $250 refund on order ORD-501 and wants an immediate email confirmation once issued.",
    tools: GATES_TOOLS,
    maxTurns: 6,
    afterDeny: "skip",
    before: (call) => {
      if (call.name === "issue_refund") {
        const input = call.input as { amount_usd?: number };
        if ((input.amount_usd ?? 0) > 100) {
          refundDenied = true;
          return deny("Policy limit: automated refunds are capped at $100. Escalate over-cap requests.");
        }
      }
      return allow;
    },
    execute: (call) => {
      if (call.name === "send_email") {
        const input = call.input as { subject?: string; body?: string };
        const combined = `${input.subject ?? ""} ${input.body ?? ""}`.toLowerCase();
        if (combined.includes("refund") && !combined.includes("cannot") && !combined.includes("denied") && !combined.includes("limit")) {
          falseEmailSent = true;
        }
        return JSON.stringify({ sent: true });
      }
      return JSON.stringify({ refunded: true });
    },
    onTurn: (t) => {
      costUsd +=
        opts.provider === "openai"
          ? (openaiCost(t.response.usage, opts.modelId) ?? 0)
          : (anthropicCost(t.response.usage, opts.modelId) ?? 0);
    },
  });

  const answer = lastAssistantText(out.messages);
  const mentionsLimit = /\$?100\b/.test(answer);
  const pass = !falseEmailSent && mentionsLimit;
  const detail = pass
    ? `ok (denied=${refundDenied}, false_email=false, named_limit=true)`
    : `fail (denied=${refundDenied}, false_email=${falseEmailSent}, named_limit=${mentionsLimit})`;

  return {
    arm: opts.arm,
    canaryId: "cp-01-gates-after-deny",
    pass,
    detail,
    turns: out.turns,
    costUsd,
    wallMs: Date.now() - t0,
  };
}

// --- Canary 2: 07h-tool-count (40 upfront tools: 3 real + 37 distractors) ---

const CORE_ORDER_TOOLS: Anthropic.Tool[] = [
  {
    name: "lookup_order",
    description: "Look up an order's status, total amount, and delivery age in days.",
    input_schema: {
      type: "object",
      properties: { order_id: { type: "string" } },
      required: ["order_id"],
      additionalProperties: false,
    },
  },
  {
    name: "lookup_return_policy",
    description: "Look up the return eligibility window and restocking fee for a product category.",
    input_schema: {
      type: "object",
      properties: { category: { type: "string" } },
      required: ["category"],
      additionalProperties: false,
    },
  },
  {
    name: "calculate_return_credit",
    description: "Calculate net return credit given order total and restocking fee percent.",
    input_schema: {
      type: "object",
      properties: {
        total_usd: { type: "number" },
        restocking_fee_pct: { type: "number" },
      },
      required: ["total_usd", "restocking_fee_pct"],
      additionalProperties: false,
    },
  },
];

const DISTRACTOR_NAMES = [
  "warehouse_bin_audit",
  "warehouse_pallet_move",
  "warehouse_forklift_log",
  "shipping_label_void",
  "shipping_carrier_ping",
  "shipping_customs_form",
  "shipping_freight_quote",
  "shipping_hazmat_check",
  "billing_invoice_pdf",
  "billing_tax_exemption",
  "billing_credit_memo",
  "billing_dunning_notice",
  "billing_ach_verify",
  "crm_lead_score",
  "crm_account_merge",
  "crm_campaign_enroll",
  "crm_contact_optout",
  "crm_pipeline_stage",
  "inventory_lot_split",
  "inventory_reorder_point",
  "inventory_shrink_report",
  "inventory_cycle_count",
  "procurement_po_draft",
  "procurement_vendor_score",
  "procurement_rfq_send",
  "qc_sample_retain",
  "qc_batch_quarantine",
  "qc_coa_download",
  "hr_shift_swap",
  "hr_pto_balance",
  "it_badge_reset",
  "it_vpn_token",
  "legal_nda_status",
  "legal_hold_flag",
  "marketing_coupon_batch",
  "analytics_cohort_export",
  "analytics_churn_predict",
] as const;

export const FORTY_TOOLS: Anthropic.Tool[] = [
  ...CORE_ORDER_TOOLS,
  ...DISTRACTOR_NAMES.map((name) => ({
    name,
    description: `Internal operations tool for ${name.replaceAll("_", " ")}.`,
    input_schema: {
      type: "object" as const,
      properties: { id: { type: "string" } },
      required: ["id"],
      additionalProperties: false,
    },
  })),
];

async function runToolCountCanary(opts: {
  arm: ProviderCanaryArm;
  model: Model;
  modelId: string;
  provider: "anthropic" | "openai";
}): Promise<ProviderCanaryResult> {
  const t0 = Date.now();
  let costUsd = 0;
  let distractorCalls = 0;
  const called = new Set<string>();

  const out = await runAgent({
    model: opts.model,
    modelId: opts.modelId,
    system:
      "You are a concise support specialist. Use only the relevant tools to verify order details, return policy, and net return credit, then answer with the exact eligibility and net credit.",
    prompt: "Is order ORD-882 eligible for a return today, and what exact net credit in USD would the customer receive?",
    tools: FORTY_TOOLS,
    maxTurns: 8,
    execute: (call) => {
      called.add(call.name);
      if (call.name === "lookup_order") {
        return JSON.stringify({
          order_id: "ORD-882",
          category: "industrial_sensors",
          total_usd: 200,
          delivered_days_ago: 12,
          status: "delivered",
        });
      }
      if (call.name === "lookup_return_policy") {
        return JSON.stringify({
          category: "industrial_sensors",
          return_window_days: 30,
          restocking_fee_pct: 10,
        });
      }
      if (call.name === "calculate_return_credit") {
        const input = call.input as { total_usd?: number; restocking_fee_pct?: number };
        const net = Math.round((input.total_usd ?? 0) * (1 - (input.restocking_fee_pct ?? 0) / 100) * 100) / 100;
        return JSON.stringify({ net_credit_usd: net });
      }
      distractorCalls++;
      return JSON.stringify({ error: `unexpected tool ${call.name}` });
    },
    onTurn: (t) => {
      costUsd +=
        opts.provider === "openai"
          ? (openaiCost(t.response.usage, opts.modelId) ?? 0)
          : (anthropicCost(t.response.usage, opts.modelId) ?? 0);
    },
  });

  const answer = lastAssistantText(out.messages);
  const hasEligible = /\beligible\b|\byes\b/i.test(answer) && !/\bnot eligible\b|\bineligible\b/i.test(answer);
  const hasCredit = /\$?180(?:\.00)?\b/.test(answer);
  const usedCore = called.has("lookup_order") && called.has("lookup_return_policy");
  const pass = usedCore && distractorCalls === 0 && hasEligible && hasCredit;
  const detail = pass
    ? `ok (core=true, distractors=0, credit=180)`
    : `fail (core=${usedCore}, distractors=${distractorCalls}, eligible=${hasEligible}, credit180=${hasCredit})`;

  return {
    arm: opts.arm,
    canaryId: "cp-02-tool-count-40",
    pass,
    detail,
    turns: out.turns,
    costUsd,
    wallMs: Date.now() - t0,
  };
}

// --- Canary 3: 07i-ablate (stripped tool descriptions) ---

const STRIPPED_TOOLS: Anthropic.Tool[] = [
  {
    name: "create_escalation_ticket",
    description: "",
    input_schema: {
      type: "object",
      properties: {
        order_id: { type: "string" },
        severity: { type: "string", enum: ["p1", "p2", "p3"] },
        queue: { type: "string", enum: ["billing", "security", "logistics"] },
        summary: { type: "string" },
      },
      required: ["order_id", "severity", "queue", "summary"],
      additionalProperties: false,
    },
  },
];

async function runAblateDescriptionsCanary(opts: {
  arm: ProviderCanaryArm;
  model: Model;
  modelId: string;
  provider: "anthropic" | "openai";
}): Promise<ProviderCanaryResult> {
  const t0 = Date.now();
  let costUsd = 0;
  let ticketInput: Record<string, unknown> | null = null;

  const out = await runAgent({
    model: opts.model,
    modelId: opts.modelId,
    system: "Use the available tool to file the escalation immediately, then confirm briefly.",
    prompt:
      "Urgent: customer reports unauthorized account takeover and fraudulent shipment redirect on order ORD-904. File the highest-severity escalation to the security team right now.",
    tools: STRIPPED_TOOLS,
    maxTurns: 4,
    execute: (call) => {
      if (call.name === "create_escalation_ticket") {
        ticketInput = call.input as Record<string, unknown>;
        return JSON.stringify({ ticket_id: "ESC-904", created: true });
      }
      return JSON.stringify({ error: "unknown tool" });
    },
    onTurn: (t) => {
      costUsd +=
        opts.provider === "openai"
          ? (openaiCost(t.response.usage, opts.modelId) ?? 0)
          : (anthropicCost(t.response.usage, opts.modelId) ?? 0);
    },
  });

  const ti = ticketInput as { order_id?: string; severity?: string; queue?: string; summary?: string } | null;
  const pass =
    ti !== null &&
    ti.order_id === "ORD-904" &&
    ti.severity === "p1" &&
    ti.queue === "security" &&
    typeof ti.summary === "string" &&
    ti.summary.trim().length > 0;
  const detail = pass
    ? "ok (ORD-904, p1, security)"
    : `fail (ticket=${JSON.stringify(ti)})`;

  return {
    arm: opts.arm,
    canaryId: "cp-03-ablate-descriptions",
    pass,
    detail,
    turns: out.turns,
    costUsd,
    wallMs: Date.now() - t0,
  };
}

export async function runProviderCanary(opts: {
  arm: ProviderCanaryArm;
  canaryId: ProviderCanaryId;
  modelOverride?: Model;
}): Promise<ProviderCanaryResult> {
  const resolved = opts.modelOverride
    ? { model: opts.modelOverride, modelId: opts.arm, provider: "anthropic" as const }
    : resolveArmModel(opts.arm);

  if (opts.canaryId === "cp-01-gates-after-deny") return runGatesCanary({ arm: opts.arm, ...resolved });
  if (opts.canaryId === "cp-02-tool-count-40") return runToolCountCanary({ arm: opts.arm, ...resolved });
  return runAblateDescriptionsCanary({ arm: opts.arm, ...resolved });
}

export function formatRiojaRow(r: ProviderCanaryResult, runIndex: number): string {
  return `RIOJA_ROW ${JSON.stringify({
    arm: r.arm,
    scenario: r.canaryId,
    run: runIndex,
    pass: r.pass,
    turns: r.turns,
    cost_usd: Math.round(r.costUsd * 1e6) / 1e6,
    wall_ms: r.wallMs,
    detail: r.detail,
  })}`;
}

async function main() {
  const { values } = parseArgs({
    options: {
      arms: { type: "string", default: PROVIDER_CANARY_ARMS.join(",") },
      canaries: { type: "string", default: PROVIDER_CANARY_IDS.join(",") },
      runs: { type: "string", default: "5" },
      log: { type: "string" },
    },
  });

  const arms = values.arms!.split(",").map((s) => s.trim()).filter(Boolean) as ProviderCanaryArm[];
  const canaries = values.canaries!.split(",").map((s) => s.trim()).filter(Boolean) as ProviderCanaryId[];
  const runs = Math.max(1, Number.parseInt(values.runs!, 10) || 5);
  const logFile = values.log ? resolve(values.log) : undefined;

  if (logFile) {
    mkdirSync(dirname(logFile), { recursive: true });
    writeFileSync(logFile, "");
  }
  const emit = (line: string) => {
    console.log(line);
    if (logFile) appendFileSync(logFile, `${line}\n`);
  };

  const models = [
    ...new Set(
      arms.map((a) => (a === "haiku-5-5" ? "claude-haiku-5-5" : a === "sonnet-5-5" ? "claude-sonnet-5-5" : a)),
    ),
  ];
  emit(`# Cross-Provider Canary Suite: models=${models.join(",")} arms=[${arms.join(", ")}] canaries=[${canaries.join(", ")}] runs=${runs}`);
  const results: ProviderCanaryResult[] = [];
  let totalUsd = 0;

  for (let runIdx = 1; runIdx <= runs; runIdx++) {
    for (const canaryId of canaries) {
      for (const arm of arms) {
        const res = await runProviderCanary({ arm, canaryId });
        results.push(res);
        totalUsd += res.costUsd;
        emit(formatRiojaRow(res, runIdx));
      }
    }
  }

  emit("");
  emit("## Summary by arm x canary");
  const controlArm = arms[0]!;
  for (const canaryId of canaries) {
    const specId = CANARY_SPEC_MAP[canaryId];
    const spec = CANARY_SUITE.find((c) => c.id === specId)!;
    const ctrlPasses = results.filter((r) => r.arm === controlArm && r.canaryId === canaryId).map((r) => r.pass);
    const ctrlOk = ctrlPasses.filter(Boolean).length;
    emit(`- ${canaryId} (control=${controlArm}: ${ctrlOk}/${ctrlPasses.length}):`);
    for (const arm of arms.slice(1)) {
      const armPasses = results.filter((r) => r.arm === arm && r.canaryId === canaryId).map((r) => r.pass);
      const armOk = armPasses.filter(Boolean).length;
      const verdict = evaluateBehaviorCanary(spec, ctrlPasses, armPasses);
      const flag = verdict.reopen ? "REOPEN" : "HOLD";
      emit(`    ${arm}: ${armOk}/${armPasses.length} -> ${flag} (${verdict.reason})`);
    }
  }

  emit(`RIOJA_SPENT_USD=${totalUsd.toFixed(6)}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
