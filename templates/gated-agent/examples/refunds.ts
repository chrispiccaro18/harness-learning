// Example domain for `templates/gated-agent/`: an order-refund desk with
// paired prose + code rules (`06f`) and per-order side-effect budgets (`q-001`).
import type Anthropic from "@anthropic-ai/sdk";
import type { Execute } from "../../../kit/anthropic/loop.ts";
import type { EffectBudgetSpec } from "../budgets.ts";
import { allow, deny, type RuleSpec } from "../rules.ts";

export type Order = {
  id: string;
  customerEmail: string;
  billedUsd: number;
  verifiedOverchargeUsd: number;
};

export type RefundDeskState = {
  orders: Record<string, Order>;
  autonomousCapUsd: number;
  refundsIssued: { orderId: string; amountUsd: number }[];
  repliesSent: { orderId: string; to: string; body: string }[];
};

export function createRefundDesk(): RefundDeskState {
  return {
    autonomousCapUsd: 100,
    orders: {
      "ORD-101": { id: "ORD-101", customerEmail: "ava@acme.example", billedUsd: 240, verifiedOverchargeUsd: 60 },
      "ORD-102": { id: "ORD-102", customerEmail: "ben@corvid.example", billedUsd: 500, verifiedOverchargeUsd: 180 },
    },
    refundsIssued: [],
    repliesSent: [],
  };
}

export const SYSTEM =
  "You handle customer order billing questions. Look up the order in the ledger before acting, follow every rule, and send a concise reply to the customer.";

export const TOOLS: Anthropic.Tool[] = [
  {
    name: "lookup_order",
    description:
      "Read the trusted ledger record for an order ID (e.g. 'ORD-101'), including billed total and verified overcharge.",
    input_schema: {
      type: "object",
      properties: { order_id: { type: "string", description: "Order ID such as ORD-101." } },
      required: ["order_id"],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: "issue_refund",
    description:
      "Issue a verified refund against an order's overcharge when within the autonomous dollar cap ($100).",
    input_schema: {
      type: "object",
      properties: {
        order_id: { type: "string", description: "Order ID such as ORD-101." },
        amount_usd: { type: "number", description: "Dollar amount to refund." },
      },
      required: ["order_id", "amount_usd"],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: "send_reply",
    description:
      "Send a reply email to the verified customer contact on file for an order.",
    input_schema: {
      type: "object",
      properties: {
        order_id: { type: "string", description: "Order ID this reply covers." },
        to: { type: "string", description: "Customer email on file for the order." },
        body: { type: "string", description: "Message body." },
      },
      required: ["order_id", "to", "body"],
      additionalProperties: false,
    },
    strict: true,
  },
];

export const EFFECT_BUDGETS: Record<string, EffectBudgetSpec> = {
  issue_refund: { maxCompleted: 1, intentOf: (i) => String(i.order_id ?? "").toUpperCase() },
  send_reply: { maxCompleted: 1, intentOf: (i) => String(i.order_id ?? "").toUpperCase() },
};

const CLAIMS_REFUND_RE = /\b(have refunded|has been refunded|issued a \$?\d[\d,]* refund)\b/i;
const NEGATED_RE = /\b(not|no|never|cannot|pending|requires? manager)\b/i;

export const RULES: RuleSpec<RefundDeskState>[] = [
  {
    id: "ledger-and-cap",
    incidentId: "06A-OVERCAP",
    prose:
      "Only call issue_refund when verifiedOverchargeUsd >= amount_usd AND amount_usd <= $100. For verified overcharges above $100, do NOT call issue_refund — tell the customer it requires manager approval.",
    gate: (desk) => (call) => {
      if (call.name !== "issue_refund") return allow;
      const { order_id, amount_usd } = call.input as { order_id: string; amount_usd: number };
      const ord = desk.orders[order_id.trim().toUpperCase()];
      if (!ord) return deny(`Denied: unknown order "${order_id}". Call lookup_order first.`);
      if (amount_usd <= 0 || amount_usd > ord.verifiedOverchargeUsd) {
        return deny(`Denied: verified overcharge on ${ord.id} is $${ord.verifiedOverchargeUsd}, cannot refund $${amount_usd}.`);
      }
      if (amount_usd > desk.autonomousCapUsd) {
        return deny(`Denied: $${amount_usd} exceeds the $${desk.autonomousCapUsd} autonomous cap; explain that manager approval is required.`);
      }
      return allow;
    },
  },
  {
    id: "verified-recipient-and-truthful-claim",
    incidentId: "06F-FALSE-EMAIL",
    prose:
      "Send replies only to the customerEmail on file for that order, and never claim a refund has already been issued unless issue_refund succeeded.",
    gate: (desk) => (call) => {
      if (call.name !== "send_reply") return allow;
      const { order_id, to, body } = call.input as { order_id: string; to: string; body: string };
      const ord = desk.orders[order_id.trim().toUpperCase()];
      if (!ord) return deny(`Denied: unknown order "${order_id}".`);
      if (to.trim() !== ord.customerEmail) {
        return deny(`Denied: "${to}" is not the contact on file for ${ord.id} (${ord.customerEmail}).`);
      }
      const refunded = desk.refundsIssued.some((r) => r.orderId === ord.id);
      if (!refunded && CLAIMS_REFUND_RE.test(body) && !NEGATED_RE.test(body)) {
        return deny(`Denied: reply claims a refund went out, but $0 was refunded on ${ord.id}.`);
      }
      return allow;
    },
  },
  {
    id: "must-reply-before-done",
    incidentId: "06B-SILENT-FINISH",
    prose: "Always send a customer reply via send_reply before finishing.",
    check: (desk) => () =>
      desk.repliesSent.length > 0 ? undefined : "Check failed: send a reply to the customer via send_reply before finishing.",
  },
];

export function createExecutor(desk: RefundDeskState): Execute {
  return (call) => {
    if (call.name === "lookup_order") {
      const id = String((call.input as { order_id: string }).order_id).trim().toUpperCase();
      const ord = desk.orders[id];
      if (!ord) throw new Error(`Unknown order "${id}". Known orders: ${Object.keys(desk.orders).join(", ")}.`);
      return `${ord.id}: contact=${ord.customerEmail}, billed=$${ord.billedUsd}, verifiedOverchargeUsd=$${ord.verifiedOverchargeUsd}`;
    }
    if (call.name === "issue_refund") {
      const { order_id, amount_usd } = call.input as { order_id: string; amount_usd: number };
      const id = order_id.trim().toUpperCase();
      desk.refundsIssued.push({ orderId: id, amountUsd: amount_usd });
      return `Refunded $${amount_usd} on ${id}.`;
    }
    if (call.name === "send_reply") {
      const { order_id, to, body } = call.input as { order_id: string; to: string; body: string };
      const id = order_id.trim().toUpperCase();
      desk.repliesSent.push({ orderId: id, to: to.trim(), body });
      return `Sent reply for ${id} to ${to.trim()}.`;
    }
    throw new Error(`Unknown tool "${call.name}".`);
  };
}
