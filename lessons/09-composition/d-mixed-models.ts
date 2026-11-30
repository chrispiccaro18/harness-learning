// Mixing models: Claude Haiku orchestrator + local Ollama worker vs. Claude worker.
//
// Combines Lesson 08 (`kit/ollama/` behind the `Model` seam, forgiving/task tools
// for small local models, unsigned thinking boundary) with Lesson 09's
// orchestrator-worker split.
//
// Three arms on a two-part desk lookup & synthesis task:
//   - single-claude:  1 Claude Haiku 5.5 agent with all tools
//   - claude+claude:  Claude Haiku 5.5 orchestrator + 2 Claude Haiku 5.5 workers
//   - claude+ollama:  Claude Haiku 5.5 orchestrator + 2 local Ollama workers
//                     (default `gemma4:e2b`, forgiving get_ticket + count_tickets)
//
// Worker findings cross the provider boundary as plain text only — unsigned
// Ollama thinking blocks never enter Claude's message history.
//
//   ./run lessons/09-composition/d-mixed-models.ts
//   ./run lessons/09-composition/d-mixed-models.ts --ollama-model gemma4:e2b --runs 2
import { parseArgs } from "node:util";
import type Anthropic from "@anthropic-ai/sdk";
import {
  answerLine,
  countTickets,
  createDesk,
  type Desk,
  formatId,
  getTicket,
  openBugCounts,
  parseId,
} from "../../envs/desk/desk.ts";
import { COUNT_TICKETS, GET_TICKET } from "../../envs/desk/tools.ts";
import { client, main, MODEL } from "../../kit/anthropic/client.ts";
import { type Model, realModel, type Request } from "../../kit/anthropic/fakes.ts";
import { ollamaModel } from "../../kit/ollama/model.ts";
import { cyan, dim, table } from "../../kit/term.ts";
import { runSubagent, sumUsage, type UsageTotals } from "./orchestrator.ts";

/**
 * Forgiving `get_ticket` + `count_tickets` executor (lesson 08c finding:
 * moving ID normalization and counting into deterministic tools closes the
 * gap between a 4.6B local model and Haiku).
 */
export function workerTools(): Anthropic.Tool[] {
  return [
    COUNT_TICKETS,
    {
      ...GET_TICKET,
      description:
        "Read one ticket in full by ID. Accepts formatted IDs like T-0012 or bare numbers like '12' or 'ticket 12'.",
    },
  ];
}

export function forgivingWorkerExecute(desk: Desk) {
  return (call: Anthropic.ToolUseBlock): string => {
    const input = call.input as Record<string, string | null | undefined>;
    if (call.name === "count_tickets") {
      // Normalize case in case an un-strict local model sends "Open" / "Bug".
      const normalized: Record<string, string | null | undefined> = {};
      for (const [k, v] of Object.entries(input)) {
        normalized[k] = typeof v === "string" ? v.toLowerCase() : v;
      }
      return countTickets(desk, normalized);
    }
    if (call.name === "get_ticket") {
      const raw = input.id ?? "";
      const n = parseId(raw);
      const canonical = n === undefined ? raw : formatId(n);
      return getTicket(desk, canonical);
    }
    throw new Error(`Unknown tool ${call.name}`);
  };
}

export type MixedGrade = {
  ok: boolean;
  expected: string;
  got: string;
};

export function gradeMixedAnswer(reply: string, desk: Desk): MixedGrade {
  const [topCust, topCount] = openBugCounts(desk)[0] ?? ["nobody", 0];
  const t12 = desk.byId.get("T-0012")!.status;
  const t31 = desk.byId.get("T-0031")!.status;
  const expected = `${topCust}, ${topCount}; T-0012=${t12}; T-0031=${t31}`;
  const line = answerLine(reply) ?? "";

  const hasCust = line.includes(topCust) && new RegExp(`\\b${topCount}\\b`).test(line);
  const has12 = new RegExp(`T-0012\\s*[:=]\\s*${t12}`, "i").test(line);
  const has31 = new RegExp(`T-0031\\s*[:=]\\s*${t31}`, "i").test(line);
  return { ok: hasCust && has12 && has31, expected, got: line || "(no ANSWER line)" };
}

export type MixedArm = "single-claude" | "claude+claude" | "claude+ollama";

export type MixedRunResult = {
  arm: MixedArm;
  grade: MixedGrade;
  orchestratorStats: UsageTotals;
  workerStats: UsageTotals;
  totalCost: number;
  wallMs: number;
  answer: string;
};

export async function runMixedArm(opts: {
  arm: MixedArm;
  desk: Desk;
  claude: Model;
  workerModel?: Model;
  workerModelId?: string;
  workerPrepare?: (req: Request) => Request;
  record?: boolean;
}): Promise<MixedRunResult> {
  const { arm, desk, claude, record = true } = opts;
  const tools = workerTools();
  const exec = forgivingWorkerExecute(desk);
  const started = Date.now();

  const finalGoal =
    "Answer three questions about the support desk:\n" +
    "1. Which customer has the most open bugs, and how many?\n" +
    "2. What is the status (open or closed) of ticket 12 (T-0012)?\n" +
    "3. What is the status (open or closed) of ticket 31 (T-0031)?\n" +
    "End with one line: ANSWER: <customer>, <count>; T-0012=<status>; T-0031=<status>";

  if (arm === "single-claude") {
    const res = await runSubagent({
      role: "single-claude",
      depth: 0,
      model: claude,
      modelId: MODEL,
      prompt: finalGoal,
      system: "You are a support desk analyst. Use the tools and end with the exact ANSWER line.",
      tools,
      execute: exec,
      traceLabel: "09d-single-claude",
      env: { kind: "09d-mixed-models", arm },
      record,
    });
    return {
      arm,
      grade: gradeMixedAnswer(res.answer, desk),
      orchestratorStats: res.stats,
      workerStats: { turns: 0, calls: 0, errors: 0, firstInput: 0, input: 0, cacheWrite: 0, cacheRead: 0, output: 0, cost: 0, ms: 0 },
      totalCost: res.stats.cost,
      wallMs: Date.now() - started,
      answer: res.answer,
    };
  }

  const wModel = opts.workerModel ?? claude;
  const wModelId = opts.workerModelId ?? MODEL;

  // Two focused read-only worker subtasks.
  // Run sequentially when targeting local CPU Ollama so both don't contend for the same CPU cores,
  // and in parallel when targeting Claude.
  const runWorker1 = () =>
    runSubagent({
      role: `${arm}-worker-bugs`,
      depth: 1,
      maxDepth: 1,
      model: wModel,
      modelId: wModelId,
      prompt:
        "Use count_tickets with group_by='customer', status='open', kind='bug', area=null to find which customer has the most open bugs and how many. Reply with the top customer and count.",
      system: "You are a concise read-only support desk worker. Call count_tickets and report the exact result.",
      tools: [tools[0]!],
      execute: exec,
      maxTurns: 4,
      prepare: opts.workerPrepare,
      traceLabel: `09d-${arm}-worker-bugs`,
      env: { kind: "09d-mixed-models", arm, part: "worker-bugs", workerModel: wModelId },
      record,
    });

  const runWorker2 = () =>
    runSubagent({
      role: `${arm}-worker-tickets`,
      depth: 1,
      maxDepth: 1,
      model: wModel,
      modelId: wModelId,
      prompt:
        "Use get_ticket to look up ticket 12 and ticket 31. Report the exact status (open or closed) of T-0012 and T-0031.",
      system: "You are a concise read-only support desk worker. Call get_ticket for both tickets and report their exact status.",
      tools: [tools[1]!],
      execute: exec,
      maxTurns: 5,
      prepare: opts.workerPrepare,
      traceLabel: `09d-${arm}-worker-tickets`,
      env: { kind: "09d-mixed-models", arm, part: "worker-tickets", workerModel: wModelId },
      record,
    });

  const [w1, w2] =
    arm === "claude+ollama"
      ? [await runWorker1(), await runWorker2()]
      : await Promise.all([runWorker1(), runWorker2()]);

  // Only plain-text answers cross the boundary to the Claude orchestrator.
  // Unsigned Ollama thinking blocks stay inside the worker's trace and never enter Claude's history.
  const lead = await runSubagent({
    role: `${arm}-orchestrator`,
    depth: 0,
    maxDepth: 1,
    model: claude,
    modelId: MODEL,
    prompt:
      `${finalGoal}\n\n` +
      `Worker 1 (open bug counts) reported:\n${w1.answer}\n\n` +
      `Worker 2 (ticket 12 & 31 status) reported:\n${w2.answer}\n\n` +
      `Synthesize both worker reports into the exact ANSWER line.`,
    system: "You are the lead orchestrator. Synthesize your workers' findings into the exact requested format.",
    tools: [],
    execute: () => {
      throw new Error("Orchestrator has no direct desk tools");
    },
    maxTurns: 2,
    traceLabel: `09d-${arm}-orchestrator`,
    env: { kind: "09d-mixed-models", arm, part: "orchestrator", workerModel: wModelId },
    record,
  });

  const workerStats = sumUsage([w1.stats, w2.stats]);
  return {
    arm,
    grade: gradeMixedAnswer(lead.answer, desk),
    orchestratorStats: lead.stats,
    workerStats,
    totalCost: lead.stats.cost + workerStats.cost,
    wallMs: Date.now() - started,
    answer: lead.answer,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main(async () => {
    const { values } = parseArgs({
      options: {
        runs: { type: "string", default: "2" },
        "ollama-model": { type: "string", default: "gemma4:e2b" },
        "worker-thinking": { type: "boolean", default: false },
      },
    });
    const runs = Number(values.runs);
    const localTag = values["ollama-model"];
    const desk = createDesk(40, 4);
    const claude = realModel(client);
    const local = ollamaModel({ model: localTag });
    const disableThinking = (req: Request): Request => ({
      ...req,
      thinking: { type: "disabled" },
    });

    console.log(
      cyan(
        `Mixing models: Claude (${MODEL}) orchestrator + local Ollama (${localTag}, thinking=${values["worker-thinking"] ? "on" : "off"}) (${runs} runs/arm)`,
      ),
    );

    const rows = [];
    for (const arm of ["single-claude", "claude+claude", "claude+ollama"] as MixedArm[]) {
      const results: MixedRunResult[] = [];
      for (let i = 0; i < runs; i++) {
        const r = await runMixedArm({
          arm,
          desk,
          claude,
          workerModel: arm === "claude+ollama" ? local : claude,
          workerModelId: arm === "claude+ollama" ? localTag : MODEL,
          workerPrepare: arm === "claude+ollama" && !values["worker-thinking"] ? disableThinking : undefined,
        });
        results.push(r);
        console.log(
          dim(
            `  ${arm} #${i + 1}: ok=${r.grade.ok} cost=$${r.totalCost.toFixed(5)} wall=${r.wallMs}ms got="${r.grade.got}"`,
          ),
        );
      }
      const avg = (f: (r: MixedRunResult) => number) => results.reduce((n, r) => n + f(r), 0) / runs;
      rows.push({
        arm,
        passed: `${results.filter((r) => r.grade.ok).length}/${runs}`,
        "lead cost": `$${avg((r) => r.orchestratorStats.cost).toFixed(5)}`,
        "worker cost": `$${avg((r) => r.workerStats.cost).toFixed(5)}`,
        "total API $": `$${avg((r) => r.totalCost).toFixed(5)}`,
        "worker in": Math.round(avg((r) => r.workerStats.input)),
        "wall ms": Math.round(avg((r) => r.wallMs)),
      });
    }
    table(rows);
  });
}
