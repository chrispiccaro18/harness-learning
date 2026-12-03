// 09b's three ways to run the task: one agent, four read-only readers (one per
// area) reporting to one writer, or four writers, one per area. Split out of
// b-readers-writers.ts in walls step 4f; the code is unchanged.
import { AREAS, type Desk } from "../../envs/desk/desk.ts";
import { GET_TICKET, LIST_TICKETS, narrowExecute } from "../../envs/desk/tools.ts";
import type { Model } from "../../kit/anthropic/fakes.ts";
import { runSubagent, sumUsage, type UsageTotals } from "./orchestrator.ts";
import {
  checkPlan,
  createActionLog,
  MAX_P0_ESCALATIONS,
  type PlanCheck,
  WRITE_TOOLS,
  writeExecute,
} from "./plan-check.ts";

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
