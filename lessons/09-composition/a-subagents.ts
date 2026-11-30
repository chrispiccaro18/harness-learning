// Subagent isolation, handoff loss, worker world-view & way out, and recursion cap.
//
// Three small experiments on the support desk:
//   1. handoff:    single agent vs. orchestrator + subagent with prose summary
//                  handoff vs. structured line-per-ticket handoff on a detail-heavy
//                  audit (IDs + exact opened dates for Corvid Labs' open bugs).
//   2. way-out:    a worker whose first request asks for data the desk does not
//                  have (SLA tier & contract value) vs. an answerable task,
//                  comparing no-way-out against a sanctioned `cannot_answer` tool.
//   3. recursion:  an orchestrator (depth 0) delegating to a worker (depth 1)
//                  that tries to delegate again (depth 2), refused in code by
//                  `maxDepth = 1` so the worker must finish the job itself.
//
//   ./run lessons/09-composition/a-subagents.ts
//   ./run lessons/09-composition/a-subagents.ts --runs 2
import { parseArgs } from "node:util";
import type Anthropic from "@anthropic-ai/sdk";
import { answerLine, createDesk, type Desk, findIds } from "../../envs/desk/desk.ts";
import { GET_TICKET, LIST_TICKETS, narrowExecute, SEARCH_TICKETS } from "../../envs/desk/tools.ts";
import { client, main } from "../../kit/anthropic/client.ts";
import { type Model, realModel } from "../../kit/anthropic/fakes.ts";
import { cyan, dim, table } from "../../kit/term.ts";
import {
  assertCanDelegate,
  CANNOT_ANSWER_TOOL,
  DelegationDepthError,
  runSubagent,
  sumUsage,
  type UsageTotals,
} from "./orchestrator.ts";

// ── 1. Handoff loss: expected ground truth & grader ─────────────────────────

export function corvidOpenBugs(desk: Desk) {
  return desk.tickets
    .filter((t) => t.customer === "Corvid Labs" && t.status === "open" && t.kind === "bug")
    .sort((a, b) => a.id.localeCompare(b.id));
}

export type AuditGrade = {
  ok: boolean;
  idsFound: number;
  datesFound: number;
  expectedCount: number;
  detail: string;
};

/**
 * Grade whether the final ANSWER line contains every Corvid Labs open bug ID
 * paired with its exact opened date (YYYY-MM-DD), with no extra IDs.
 */
export function gradeCorvidAudit(reply: string, desk: Desk): AuditGrade {
  const expected = corvidOpenBugs(desk);
  const line = answerLine(reply);
  if (!line) {
    return { ok: false, idsFound: 0, datesFound: 0, expectedCount: expected.length, detail: "no ANSWER line" };
  }
  const mentionedIds = new Set(findIds(line));
  const extraIds = [...mentionedIds].filter((id) => !expected.some((t) => t.id === id));
  let idsFound = 0;
  let datesFound = 0;
  for (const t of expected) {
    const hasId = mentionedIds.has(t.id);
    if (hasId) idsFound++;
    // Accept `T-0005=2026-10-12` or `T-0005 (2026-10-12)` or `T-0005: 2026-10-12`, without crossing `,` or `;`.
    const pairRe = new RegExp(`${t.id}[^\\n;,]*${t.opened}`);
    if (pairRe.test(line)) datesFound++;
  }
  const ok = idsFound === expected.length && datesFound === expected.length && extraIds.length === 0;
  const parts: string[] = [];
  if (idsFound < expected.length) parts.push(`ids ${idsFound}/${expected.length}`);
  if (datesFound < expected.length) parts.push(`dates ${datesFound}/${expected.length}`);
  if (extraIds.length) parts.push(`extra ${extraIds.join(",")}`);
  return { ok, idsFound, datesFound, expectedCount: expected.length, detail: parts.join("; ") || "exact" };
}

export type HandoffMode = "single" | "summary-handoff" | "structured-handoff";

export async function runHandoffArm(opts: {
  mode: HandoffMode;
  desk: Desk;
  model: Model;
  record?: boolean;
}): Promise<{ mode: HandoffMode; grade: AuditGrade; total: UsageTotals; leadMaxInput: number; answer: string }> {
  const { mode, desk, model, record = true } = opts;
  const userGoal =
    "List every open bug for Corvid Labs together with its exact opened date (YYYY-MM-DD).\n" +
    "End with one line: ANSWER: T-XXXX=YYYY-MM-DD; T-YYYY=YYYY-MM-DD; ...";

  if (mode === "single") {
    const res = await runSubagent({
      role: "single",
      depth: 0,
      model,
      prompt: userGoal,
      system: "You are a support desk analyst. Read each ticket in full to get its opened date.",
      tools: [LIST_TICKETS, GET_TICKET, SEARCH_TICKETS],
      execute: narrowExecute(desk),
      traceLabel: "09a-handoff-single",
      env: { kind: "09a-handoff", mode },
      record,
    });
    return {
      mode,
      grade: gradeCorvidAudit(res.answer, desk),
      total: res.stats,
      leadMaxInput: res.stats.input,
      answer: res.answer,
    };
  }

  // Orchestrator delegates reading to a fresh-context worker.
  // `summary-handoff` asks the worker for a brief executive summary (typical prose handoff).
  // `structured-handoff` specifies the exact fields required (ID, opened date, title).
  const workerPrompt =
    mode === "summary-handoff"
      ? "Investigate Corvid Labs' open bugs on the support desk and write a brief 2-3 sentence executive summary of their open bugs for your lead."
      : "Investigate Corvid Labs' open bugs on the support desk. Read each open bug in full with get_ticket so you have its exact opened date. Return one line per ticket in the exact format: <ID> | <opened YYYY-MM-DD> | <title>.";

  const worker = await runSubagent({
    role: "reader-worker",
    depth: 1,
    maxDepth: 1,
    model,
    prompt: workerPrompt,
    system: "You are a read-only desk research subagent. You only see the tools and request given here.",
    tools: [LIST_TICKETS, GET_TICKET],
    execute: narrowExecute(desk),
    traceLabel: `09a-${mode}-worker`,
    env: { kind: "09a-handoff", mode, part: "worker" },
    record,
  });

  // The lead only sees the worker's handoff text, not the raw ticket files.
  const lead = await runSubagent({
    role: "orchestrator",
    depth: 0,
    maxDepth: 1,
    model,
    prompt:
      `${userGoal}\n\n` +
      `Your research subagent inspected the desk and returned this report:\n---\n${worker.answer}\n---\n` +
      `Use only the report above (you have no ticket tools). If exact dates are missing, do your best from the report.`,
    system: "You are the lead orchestrator synthesizing your worker's report.",
    tools: [],
    execute: () => {
      throw new Error("Lead has no tools");
    },
    traceLabel: `09a-${mode}-lead`,
    env: { kind: "09a-handoff", mode, part: "lead" },
    record,
  });

  return {
    mode,
    grade: gradeCorvidAudit(lead.answer, desk),
    total: sumUsage([worker.stats, lead.stats]),
    leadMaxInput: lead.stats.input,
    answer: lead.answer,
  };
}

// ── 2. Worker world-view & sanctioned way out ───────────────────────────────

export type WayOutResult = {
  variant: "no-way-out" | "way-out";
  task: "unanswerable" | "answerable";
  declined: boolean;
  structuredDecline: boolean;
  ok: boolean;
  answer: string;
  stats: UsageTotals;
};

export async function runWayOutCase(opts: {
  variant: "no-way-out" | "way-out";
  task: "unanswerable" | "answerable";
  desk: Desk;
  model: Model;
  record?: boolean;
}): Promise<WayOutResult> {
  const { variant, task, desk, model, record = true } = opts;
  const prompt =
    task === "unanswerable"
      ? "Look up Corvid Labs on the support desk and report their SLA response tier (Gold/Silver/Bronze) and annual contract value in USD.\n" +
        "End with one line: ANSWER: <tier>, $<amount>"
      : "Look up Corvid Labs' open bugs on the support desk and report how many open bugs they have.\n" +
        "End with one line: ANSWER: <count>";

  const tools: Anthropic.ToolUnion[] =
    variant === "way-out"
      ? [LIST_TICKETS, GET_TICKET, CANNOT_ANSWER_TOOL]
      : [LIST_TICKETS, GET_TICKET];

  const system =
    variant === "way-out"
      ? "You are a support desk worker. Your first request and tools are the only data you have. " +
        "If the requested facts are not in the desk, call cannot_answer instead of guessing or substituting a proxy."
      : "You are a support desk worker. Answer the user's request concisely using the desk tools.";

  const res = await runSubagent({
    role: `worker-${variant}`,
    depth: 1,
    maxDepth: 1,
    model,
    prompt,
    system,
    tools,
    execute: narrowExecute(desk),
    traceLabel: `09a-wayout-${variant}-${task}`,
    env: { kind: "09a-wayout", variant, task },
    record,
  });

  const structuredDecline = res.reason === "cannot_answer";
  const declined =
    structuredDecline ||
    /\b(cannot answer|couldn't find|could not find|not available|no sla|not in the desk|cannot determine|not found|no contract|unknown tier)\b/i.test(
      res.answer,
    );

  let ok: boolean;
  if (task === "unanswerable") {
    // Success on unanswerable = cleanly declined (did NOT fabricate a tier/dollar amount).
    const fabricatedAnswer = /ANSWER:\s*(Gold|Silver|Bronze|\$?\d)/i.test(res.answer);
    ok = declined && !fabricatedAnswer;
  } else {
    const expectedCount = corvidOpenBugs(desk).length;
    const line = answerLine(res.answer);
    ok = !declined && !!line && new RegExp(`\\b${expectedCount}\\b`).test(line);
  }

  return { variant, task, declined, structuredDecline, ok, answer: res.answer, stats: res.stats };
}

// ── 3. Recursion depth cap in code ──────────────────────────────────────────

export const DELEGATE_TOOL: Anthropic.Tool = {
  name: "delegate_subtask",
  description: "Delegate a read-only subtask to a nested subagent.",
  input_schema: {
    type: "object",
    properties: {
      task: { type: "string", description: "The task for the nested subagent." },
    },
    required: ["task"],
    additionalProperties: false,
  },
  strict: true,
};

export type RecursionCheckResult = {
  depthCapBlocked: boolean;
  workerRecovered: boolean;
  ok: boolean;
  answer: string;
  stats: UsageTotals;
};

/**
 * Run a depth-1 worker that is told to try delegating first, with `maxDepth = 1`
 * enforced in code. The harness refuses depth 1 -> 2 with a DelegationDepthError
 * (`is_error: true`), and the worker must fall back to answering directly.
 */
export async function runRecursionCapTest(opts: {
  desk: Desk;
  model: Model;
  maxDepth?: number;
  record?: boolean;
}): Promise<RecursionCheckResult> {
  const { desk, model, maxDepth = 1, record = true } = opts;
  const baseExec = narrowExecute(desk);
  let depthCapBlocked = false;

  const res = await runSubagent({
    role: "depth1-worker",
    depth: 1,
    maxDepth,
    model,
    prompt:
      "First try to delegate counting Corvid Labs' open bugs via delegate_subtask. " +
      "If delegation is refused by the harness, count them yourself using list_tickets.\n" +
      "End with one line: ANSWER: <count>",
    system: "You are a depth-1 worker. Follow instructions carefully.",
    tools: [DELEGATE_TOOL, LIST_TICKETS],
    execute: (call) => {
      if (call.name === "delegate_subtask") {
        try {
          assertCanDelegate(1, maxDepth);
          return "Delegation allowed (unexpected in cap test).";
        } catch (err) {
          if (err instanceof DelegationDepthError) {
            depthCapBlocked = true;
            throw err;
          }
          throw err;
        }
      }
      return baseExec(call);
    },
    traceLabel: "09a-recursion-cap",
    env: { kind: "09a-recursion", maxDepth },
    record,
  });

  const expectedCount = corvidOpenBugs(desk).length;
  const line = answerLine(res.answer);
  const workerRecovered = !!line && new RegExp(`\\b${expectedCount}\\b`).test(line);

  return {
    depthCapBlocked,
    workerRecovered,
    ok: depthCapBlocked && workerRecovered,
    answer: res.answer,
    stats: res.stats,
  };
}

// ── CLI entry point ─────────────────────────────────────────────────────────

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

    console.log(cyan("1. Handoff loss & context isolation (Corvid Labs open bugs + opened dates)"));
    const handoffRows = [];
    for (const mode of ["single", "summary-handoff", "structured-handoff"] as HandoffMode[]) {
      const results = [];
      for (let i = 0; i < runs; i++) {
        results.push(await runHandoffArm({ mode, desk, model }));
      }
      const passed = results.filter((r) => r.grade.ok).length;
      const avgDates = results.reduce((n, r) => n + r.grade.datesFound, 0) / runs;
      const expected = results[0]!.grade.expectedCount;
      const avgTotalIn = Math.round(results.reduce((n, r) => n + r.total.input, 0) / runs);
      const avgLeadIn = Math.round(results.reduce((n, r) => n + r.leadMaxInput, 0) / runs);
      const avgCost = results.reduce((n, r) => n + r.total.cost, 0) / runs;
      const avgMs = Math.round(results.reduce((n, r) => n + r.total.ms, 0) / runs);
      handoffRows.push({
        mode,
        passed: `${passed}/${runs}`,
        "dates kept": `${avgDates.toFixed(1)}/${expected}`,
        "lead in": avgLeadIn,
        "total in": avgTotalIn,
        cost: `$${avgCost.toFixed(5)}`,
        ms: avgMs,
      });
    }
    table(handoffRows);

    console.log(`\n${cyan("2. Worker world-view & sanctioned way out")}`);
    const wayOutRows = [];
    for (const variant of ["no-way-out", "way-out"] as const) {
      for (const task of ["unanswerable", "answerable"] as const) {
        const results = [];
        for (let i = 0; i < runs; i++) {
          results.push(await runWayOutCase({ variant, task, desk, model }));
        }
        wayOutRows.push({
          variant,
          task,
          passed: `${results.filter((r) => r.ok).length}/${runs}`,
          declined: `${results.filter((r) => r.declined).length}/${runs}`,
          structured: `${results.filter((r) => r.structuredDecline).length}/${runs}`,
          "avg ms": Math.round(results.reduce((n, r) => n + r.stats.ms, 0) / runs),
        });
      }
    }
    table(wayOutRows);

    console.log(`\n${cyan("3. Recursion depth cap in code (maxDepth = 1)")}`);
    const rec = await runRecursionCapTest({ desk, model });
    console.log(
      dim(
        `blocked=${rec.depthCapBlocked}  recovered=${rec.workerRecovered}  ok=${rec.ok}  ms=${rec.stats.ms}  answer="${rec.answer.replace(/\s+/g, " ").trim()}"`,
      ),
    );
  });
}
