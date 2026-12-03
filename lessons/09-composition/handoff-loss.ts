// 09a's handoff experiment: the answer key and grader for the Corvid Labs
// audit (each open bug's ID and exact opened date), and the three arms that
// run it: one agent, or a worker that hands a lead a prose summary or one line
// per ticket. Split out of a-subagents.ts in walls step 4f; the code is
// unchanged.
import { answerLine, type Desk, findIds } from "../../envs/desk/desk.ts";
import { GET_TICKET, LIST_TICKETS, narrowExecute, SEARCH_TICKETS } from "../../envs/desk/tools.ts";
import type { Model } from "../../kit/anthropic/fakes.ts";
import { runSubagent, sumUsage, type UsageTotals } from "./orchestrator.ts";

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
