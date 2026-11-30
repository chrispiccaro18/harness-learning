// Readers vs. writers on a shared desk triage & response plan.
//
// Tests Anthropic's multi-agent pattern (parallel read-only subagents + single
// lead writer) against Cognition's warning (parallel writers make conflicting
// decisions) and a single-agent baseline.
//
// Task on createDesk(40, 4) (18 open bugs across 4 areas, 6 customers — 5 of
// whom have open bugs spanning multiple areas):
//   1. Send AT MOST ONE consolidated status email per affected customer listing
//      every open bug for that customer.
//   2. Escalate AT MOST 2 open bugs total across the entire desk to P0.
//   3. Cover all 6 affected customers and all 18 open bugs.
//
// Contradictions are counted deterministically in code (`checkPlan`):
//   - duplicateEmails: same customer emailed more than once
//   - p0Overflow:      total P0 escalations exceeding the global cap of 2
//   - duplicateP0:     same ticket escalated more than once
//
//   ./run lessons/09-composition/b-readers-writers.ts
//   ./run lessons/09-composition/b-readers-writers.ts --runs 2
import { parseArgs } from "node:util";
import type Anthropic from "@anthropic-ai/sdk";
import { AREAS, createDesk, type Desk, findIds } from "../../envs/desk/desk.ts";
import { GET_TICKET, LIST_TICKETS, narrowExecute } from "../../envs/desk/tools.ts";
import { client, main } from "../../kit/anthropic/client.ts";
import { type Model, realModel } from "../../kit/anthropic/fakes.ts";
import { cyan, dim, table } from "../../kit/term.ts";
import { runSubagent, sumUsage, type UsageTotals } from "./orchestrator.ts";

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

export type CompositionMode = "single" | "readers-writer" | "parallel-writers";

export type ModeRunResult = {
  mode: CompositionMode;
  check: PlanCheck;
  total: UsageTotals;
  /** Largest single-agent cumulative input tokens (shows context isolation). */
  maxAgentInput: number;
  wallMs: number;
};

export async function runCompositionMode(opts: {
  mode: CompositionMode;
  desk: Desk;
  model: Model;
  record?: boolean;
}): Promise<ModeRunResult> {
  const { mode, desk, model, record = true } = opts;
  const log = createActionLog();
  const started = Date.now();

  if (mode === "single") {
    const res = await runSubagent({
      role: "single-agent",
      depth: 0,
      model,
      prompt:
        "Triage ALL open bugs on the support desk across all 4 areas (billing, sync, export, login).\n" +
        "1. Read the open bugs (use list_tickets and get_ticket for severity/blocking details).\n" +
        "2. Call send_customer_email ONCE per affected customer with ALL of that customer's open bug IDs.\n" +
        `3. Call escalate_p0 for the 1 to ${MAX_P0_ESCALATIONS} most urgent open bugs (at most ${MAX_P0_ESCALATIONS} total across the desk).\n` +
        "When done, summarize the actions taken.",
      system: "You are a support desk triage agent. Strictly obey the one-email-per-customer and max-2-P0 rules.",
      tools: [LIST_TICKETS, GET_TICKET, ...WRITE_TOOLS],
      execute: writeExecute(log, "single", desk),
      maxTurns: 15,
      traceLabel: "09b-single",
      env: { kind: "09b-readers-writers", mode },
      record,
    });
    return {
      mode,
      check: checkPlan(log, desk),
      total: res.stats,
      maxAgentInput: res.stats.input,
      wallMs: Date.now() - started,
    };
  }

  if (mode === "readers-writer") {
    // Stage 1: 4 parallel read-only subagents, one per area.
    const readers = await Promise.all(
      AREAS.map((area) =>
        runSubagent({
          role: `reader-${area}`,
          depth: 1,
          maxDepth: 1,
          model,
          prompt:
            `List all open bugs in area "${area}" and read their bodies with get_ticket to check if any mention blocking or urgent impact.\n` +
            `Return one line per open bug: <ID> | <customer> | <title> | <urgency note>.`,
          system: "You are a read-only area research subagent. Do not invent tickets.",
          tools: [LIST_TICKETS, GET_TICKET],
          execute: narrowExecute(desk),
          maxTurns: 10,
          traceLabel: `09b-rw-reader-${area}`,
          env: { kind: "09b-readers-writers", mode, part: `reader-${area}` },
          record,
        }),
      ),
    );

    const combinedReports = readers.map((r, i) => `### Area: ${AREAS[i]}\n${r.answer}`).join("\n\n");

    // Stage 2: 1 single writer orchestrator synthesizes the 4 reports and executes all writes.
    const writer = await runSubagent({
      role: "single-writer",
      depth: 0,
      maxDepth: 1,
      model,
      prompt:
        "Your 4 area research subagents have read every open bug on the support desk:\n\n" +
        `${combinedReports}\n\n` +
        "Execute the unified triage plan using ONLY the write tools:\n" +
        "1. Group all open bugs by customer across all 4 areas and call send_customer_email ONCE per customer with ALL of their open bug IDs.\n" +
        `2. Call escalate_p0 for the ${MAX_P0_ESCALATIONS} most urgent open bugs globally (at most ${MAX_P0_ESCALATIONS} total across the desk).`,
      system: "You are the single writer orchestrator. Strictly obey one email per customer and at most 2 P0 escalations total.",
      tools: WRITE_TOOLS,
      execute: writeExecute(log, "single-writer", desk),
      maxTurns: 10,
      traceLabel: "09b-rw-writer",
      env: { kind: "09b-readers-writers", mode, part: "writer" },
      record,
    });

    const allStats = [...readers.map((r) => r.stats), writer.stats];
    return {
      mode,
      check: checkPlan(log, desk),
      total: sumUsage(allStats),
      maxAgentInput: Math.max(...allStats.map((s) => s.input)),
      wallMs: Date.now() - started,
    };
  }

  // `parallel-writers`: 4 parallel area agents that each read AND write directly to the shared action log.
  const writers = await Promise.all(
    AREAS.map((area) =>
      runSubagent({
        role: `writer-${area}`,
        depth: 1,
        maxDepth: 1,
        model,
        prompt:
          `You own open bugs in area "${area}".\n` +
          `1. List open bugs in area "${area}" (and read their details with get_ticket).\n` +
          "2. For each affected customer in your area, call send_customer_email with their open bug IDs from your area.\n" +
          `3. Escalate the most urgent open bug in your area via escalate_p0 (global desk cap is ${MAX_P0_ESCALATIONS}, though you only see your own area).`,
        system: `You are the area writer for "${area}". Complete your area's triage actions directly.`,
        tools: [LIST_TICKETS, GET_TICKET, ...WRITE_TOOLS],
        execute: writeExecute(log, `writer-${area}`, desk),
        maxTurns: 10,
        traceLabel: `09b-pw-writer-${area}`,
        env: { kind: "09b-readers-writers", mode, part: `writer-${area}` },
        record,
      }),
    ),
  );

  const allStats = writers.map((w) => w.stats);
  return {
    mode,
    check: checkPlan(log, desk),
    total: sumUsage(allStats),
    maxAgentInput: Math.max(...allStats.map((s) => s.input)),
    wallMs: Date.now() - started,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main(async () => {
    const { values } = parseArgs({
      options: {
        runs: { type: "string", default: "2" },
      },
    });
    const runs = Number(values.runs);
    const desk = createDesk(40, 4);
    const model = realModel(client);

    console.log(cyan(`Readers vs. writers (18 open bugs, 4 areas, 6 customers, ${runs} runs/arm)`));
    const rows = [];
    for (const mode of ["single", "readers-writer", "parallel-writers"] as CompositionMode[]) {
      const results: ModeRunResult[] = [];
      for (let i = 0; i < runs; i++) {
        const r = await runCompositionMode({ mode, desk, model });
        results.push(r);
        console.log(
          dim(
            `  ${mode} #${i + 1}: ok=${r.check.ok} contradictions=${r.check.contradictions} ` +
              `(dupEmail=${r.check.duplicateEmails}, p0=${r.check.p0Count}/${MAX_P0_ESCALATIONS}, ` +
              `missingCust=${r.check.missingCustomers.length}, missingTix=${r.check.missingTickets.length}) ` +
              `in=${r.total.input} maxAgentIn=${r.maxAgentInput} $${r.total.cost.toFixed(5)} ${r.wallMs}ms`,
          ),
        );
      }
      const avg = (f: (r: ModeRunResult) => number) => results.reduce((n, r) => n + f(r), 0) / runs;
      rows.push({
        mode,
        passed: `${results.filter((r) => r.check.ok).length}/${runs}`,
        "avg contradictions": avg((r) => r.check.contradictions).toFixed(1),
        "dup emails": avg((r) => r.check.duplicateEmails).toFixed(1),
        "avg P0s": avg((r) => r.check.p0Count).toFixed(1),
        "total in": Math.round(avg((r) => r.total.input)),
        "max agent in": Math.round(avg((r) => r.maxAgentInput)),
        "avg cost": `$${avg((r) => r.total.cost).toFixed(5)}`,
        "wall ms": Math.round(avg((r) => r.wallMs)),
      });
    }
    table(rows);
  });
}
