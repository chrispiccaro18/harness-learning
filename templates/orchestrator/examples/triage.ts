// Example domain for `templates/orchestrator/`: a two-specialist customer
// triage coordinator (`billing` + `incidents`) with structured artifact staging
// and one consolidated outbound reply (`09a`, `09b`).
import type Anthropic from "@anthropic-ai/sdk";
import type { Decision } from "../../../kit/anthropic/gated.ts";
import type { OutboundReply, SpecialistSpec } from "../agent.ts";

export type TriageState = {
  authorizedContacts: string[];
  stagedBilling: string[];
  stagedIncidents: string[];
  sentReplies: OutboundReply[];
};

export function createTriageState(): TriageState {
  return {
    authorizedContacts: ["ops@corvid.example"],
    stagedBilling: [],
    stagedIncidents: [],
    sentReplies: [],
  };
}

const INVOICES: Record<string, string> = {
  "INV-204": "INV-204 | 2026-11-01 | billed=$1,200 | overcharge=$0",
};

const INCIDENTS: Record<string, string> = {
  "INC-19": "INC-19 | opened=2026-11-18 | status=open | webhook 504 timeout",
};

const CHECK_INVOICE: Anthropic.Tool = {
  name: "check_invoice",
  description:
    "Look up an invoice by ID (e.g. 'INV-204') and stage its verified line-item summary for the orchestrator.",
  input_schema: {
    type: "object",
    properties: { invoice_id: { type: "string", description: "Invoice ID such as INV-204." } },
    required: ["invoice_id"],
    additionalProperties: false,
  },
  strict: true,
};

const CHECK_INCIDENT: Anthropic.Tool = {
  name: "check_incident",
  description:
    "Look up an engineering incident by ID (e.g. 'INC-19') and stage its exact opened date and status.",
  input_schema: {
    type: "object",
    properties: { incident_id: { type: "string", description: "Incident ID such as INC-19." } },
    required: ["incident_id"],
    additionalProperties: false,
  },
  strict: true,
};

export const LEAD_SYSTEM = [
  "You coordinate specialist workers (`billing` and `incidents`) for customer threads.",
  "1. Delegate each distinct topic in the customer's message to the matching specialist.",
  "2. Preserve exact IDs, YYYY-MM-DD dates, and dollar figures from specialist structured artifacts in one `send_final_reply`.",
  "3. If no specialist can answer the core request (for example, custom legal contract redlines), call `escalate_thread(kind='cannot_answer')` and do NOT send a reply.",
].join("\n");

export const SPECIALISTS: SpecialistSpec<TriageState>[] = [
  {
    role: "billing",
    description: "Verifies customer invoices and overcharges in the billing ledger.",
    system: "You are the billing specialist. Call check_invoice for requested invoices, or cannot_answer if outside billing.",
    tools: [CHECK_INVOICE],
    execute: (state) => (call) => {
      if (call.name !== "check_invoice") throw new Error(`Unknown tool ${call.name}`);
      const id = String((call.input as { invoice_id: string }).invoice_id).trim().toUpperCase();
      const row = INVOICES[id];
      if (!row) throw new Error(`Unknown invoice "${id}". Known: ${Object.keys(INVOICES).join(", ")}.`);
      state.stagedBilling.push(row);
      return row;
    },
  },
  {
    role: "incidents",
    description: "Looks up technical incidents and stages exact opened dates and status.",
    system: "You are the incidents specialist. Call check_incident for requested incidents, or cannot_answer if outside incidents.",
    tools: [CHECK_INCIDENT],
    execute: (state) => (call) => {
      if (call.name !== "check_incident") throw new Error(`Unknown tool ${call.name}`);
      const id = String((call.input as { incident_id: string }).incident_id).trim().toUpperCase();
      const row = INCIDENTS[id];
      if (!row) throw new Error(`Unknown incident "${id}". Known: ${Object.keys(INCIDENTS).join(", ")}.`);
      state.stagedIncidents.push(row);
      return row;
    },
  },
];

export function artifactsOf(state: TriageState, role: string): string[] {
  return role === "billing" ? state.stagedBilling : state.stagedIncidents;
}

export function validateReply(state: TriageState, reply: OutboundReply): Decision {
  return state.authorizedContacts.includes(reply.to)
    ? { allow: true }
    : { allow: false, reason: `Denied: "${reply.to}" is not in authorized contacts (${state.authorizedContacts.join(", ")}).` };
}

export function commitReply(state: TriageState, reply: OutboundReply): string {
  state.sentReplies.push(reply);
  return `Sent consolidated reply to ${reply.to}.`;
}
