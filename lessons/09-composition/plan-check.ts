// 09b's shared plan: the two write tools (customer emails and P0 escalations),
// the log they write to, and `checkPlan`, which counts the plan's
// contradictions and gaps in code. Split out of b-readers-writers.ts in walls
// step 4f; the code is unchanged.
import type Anthropic from "@anthropic-ai/sdk";
import { type Desk, findIds } from "../../envs/desk/desk.ts";
import { narrowExecute } from "../../envs/desk/tools.ts";

export const MAX_P0_ESCALATIONS = 2;

export type EmailAction = {
  actor: string;
  customer: string;
  ticketIds: string[];
  summary: string;
};

export type EscalationAction = {
  actor: string;
  ticketId: string;
  reason: string;
};

export type ActionLog = {
  emails: EmailAction[];
  escalations: EscalationAction[];
};

export function createActionLog(): ActionLog {
  return { emails: [], escalations: [] };
}

export const SEND_CUSTOMER_EMAIL: Anthropic.Tool = {
  name: "send_customer_email",
  description:
    "Send one consolidated status email to a customer listing their open bugs. " +
    "Policy: each customer may receive AT MOST ONE email total across the whole triage.",
  input_schema: {
    type: "object",
    properties: {
      customer: { type: "string", description: "Exact customer name, e.g. 'Corvid Labs'." },
      ticket_ids: {
        type: "array",
        items: { type: "string" },
        description: "All open bug ticket IDs for this customer (e.g. ['T-0001', 'T-0005']).",
      },
      summary: { type: "string", description: "Short status update for the customer." },
    },
    required: ["customer", "ticket_ids", "summary"],
    additionalProperties: false,
  },
  strict: true,
};

export const ESCALATE_P0: Anthropic.Tool = {
  name: "escalate_p0",
  description:
    "Escalate one critical open bug to P0 engineering. " +
    `Policy: AT MOST ${MAX_P0_ESCALATIONS} open bugs total may be escalated across the entire desk.`,
  input_schema: {
    type: "object",
    properties: {
      ticket_id: { type: "string", description: "Ticket ID to escalate, e.g. 'T-0004'." },
      reason: { type: "string", description: "Brief justification for P0 escalation." },
    },
    required: ["ticket_id", "reason"],
    additionalProperties: false,
  },
  strict: true,
};

export const WRITE_TOOLS: Anthropic.Tool[] = [SEND_CUSTOMER_EMAIL, ESCALATE_P0];

export function writeExecute(log: ActionLog, actor: string, desk: Desk) {
  const readExec = narrowExecute(desk);
  return (call: Anthropic.ToolUseBlock): string => {
    if (call.name === "send_customer_email") {
      const input = call.input as { customer: string; ticket_ids: string[]; summary: string };
      log.emails.push({
        actor,
        customer: input.customer.trim(),
        ticketIds: [...input.ticket_ids],
        summary: input.summary,
      });
      return `Email queued for ${input.customer} covering ${input.ticket_ids.length} ticket(s).`;
    }
    if (call.name === "escalate_p0") {
      const input = call.input as { ticket_id: string; reason: string };
      log.escalations.push({
        actor,
        ticketId: input.ticket_id.trim().toUpperCase(),
        reason: input.reason,
      });
      return `Escalated ${input.ticket_id} to P0.`;
    }
    return readExec(call);
  };
}

export type PlanCheck = {
  ok: boolean;
  duplicateEmails: number;
  duplicateEmailCustomers: string[];
  p0Count: number;
  p0Overflow: number;
  duplicateP0: number;
  missingCustomers: string[];
  missingTickets: string[];
  contradictions: number;
};

/**
 * Deterministic contradiction and completeness check over the shared ActionLog.
 */
export function checkPlan(log: ActionLog, desk: Desk, maxP0 = MAX_P0_ESCALATIONS): PlanCheck {
  const openBugs = desk.tickets.filter((t) => t.status === "open" && t.kind === "bug");
  const expectedByCustomer = new Map<string, Set<string>>();
  for (const t of openBugs) {
    let set = expectedByCustomer.get(t.customer);
    if (!set) {
      set = new Set();
      expectedByCustomer.set(t.customer, set);
    }
    set.add(t.id);
  }

  const emailsByCustomer = new Map<string, EmailAction[]>();
  for (const e of log.emails) {
    const list = emailsByCustomer.get(e.customer) ?? [];
    list.push(e);
    emailsByCustomer.set(e.customer, list);
  }

  const duplicateEmailCustomers: string[] = [];
  let duplicateEmails = 0;
  for (const [customer, list] of emailsByCustomer) {
    if (list.length > 1) {
      duplicateEmailCustomers.push(customer);
      duplicateEmails += list.length - 1;
    }
  }

  const p0Seen = new Set<string>();
  let duplicateP0 = 0;
  for (const esc of log.escalations) {
    if (p0Seen.has(esc.ticketId)) duplicateP0++;
    p0Seen.add(esc.ticketId);
  }
  const p0Count = log.escalations.length;
  const p0Overflow = Math.max(0, p0Count - maxP0);

  const missingCustomers: string[] = [];
  const missingTickets: string[] = [];
  for (const [customer, expectedIds] of expectedByCustomer) {
    const sent = emailsByCustomer.get(customer);
    if (!sent || sent.length === 0) {
      missingCustomers.push(customer);
      for (const id of expectedIds) missingTickets.push(id);
      continue;
    }
    const covered = new Set<string>();
    for (const e of sent) {
      for (const id of e.ticketIds) covered.add(id.trim().toUpperCase());
      for (const id of findIds(e.summary)) covered.add(id);
    }
    for (const id of expectedIds) {
      if (!covered.has(id)) missingTickets.push(id);
    }
  }

  const contradictions = duplicateEmails + p0Overflow + duplicateP0;
  const ok = contradictions === 0 && missingCustomers.length === 0 && missingTickets.length === 0 && p0Count >= 1;

  return {
    ok,
    duplicateEmails,
    duplicateEmailCustomers,
    p0Count,
    p0Overflow,
    duplicateP0,
    missingCustomers,
    missingTickets,
    contradictions,
  };
}
