// 09e's between-sessions gate: the check that a run's tools never change
// mid-session, the `HandoffBundle` (rules, proposals and eval cases), and the
// eval that runs a worker on the bundle's cases with the baseline or the
// candidate tools. Split out of e-trace-mining.ts in walls step 4f; the code
// is unchanged.
import type Anthropic from "@anthropic-ai/sdk";
import {
  answerLine,
  type Desk,
  findIds,
  formatId,
  getTicket,
  listResult,
  parseId,
} from "../../envs/desk/desk.ts";
import { GET_TICKET, LIST_TICKETS, narrowExecute, SEARCH_TICKETS } from "../../envs/desk/tools.ts";
import type { Model, Request } from "../../kit/anthropic/fakes.ts";
import { runSubagent } from "./orchestrator.ts";
import type { HarnessProposal } from "./trace-miner.ts";

// ── 2. Invariant: never hot-install tools mid-session ───────────────────────

/**
 * Verify that `tools` never changed mid-session across a run's requests.
 * Mutating tools mid-session invalidates prompt caches and thinking blocks (01d).
 */
export function assertToolsStableAcrossSession(requests: Request[]): { stable: boolean; divergedAtTurn?: number } {
  if (requests.length <= 1) return { stable: true };
  const baseline = JSON.stringify(requests[0]!.tools ?? []);
  for (let i = 1; i < requests.length; i++) {
    if (JSON.stringify(requests[i]!.tools ?? []) !== baseline) {
      return { stable: false, divergedAtTurn: i + 1 };
    }
  }
  return { stable: true };
}

// ── 3. Prototype -> Production HandoffBundle & Between-Sessions Eval Gate ───

export type EvalCase = {
  id: string;
  prompt: string;
  grade: (answer: string, desk: Desk) => boolean;
};

/**
 * The handoff artifact from a prototyping agent / trace miner to a production
 * harness: rules, deterministic checks, and eval cases — NOT prototype code.
 */
export type HandoffBundle = {
  version: string;
  rules: string[];
  proposals: HarnessProposal[];
  evalCases: EvalCase[];
};

export function buildHandoffBundle(proposals: HarnessProposal[]): HandoffBundle {
  return {
    version: "09e-v1",
    rules: [
      "Normalize ticket IDs (e.g. '12' -> 'T-0012') inside get_ticket.",
      "Match timeout word forms ('timeout', 'timed out', 'times out') inside search_tickets.",
      "Require a final ANSWER: line on every worker report.",
    ],
    proposals,
    evalCases: [
      {
        id: "bare-id-lookup",
        prompt: "What is the status (open or closed) of ticket 12 and ticket 31?\nEnd with one line: ANSWER: T-0012=<status>, T-0031=<status>",
        grade(answer, desk) {
          const line = answerLine(answer) ?? "";
          const s12 = desk.byId.get("T-0012")!.status;
          const s31 = desk.byId.get("T-0031")!.status;
          return new RegExp(`T-0012\\s*[:=]\\s*${s12}`, "i").test(line) && new RegExp(`T-0031\\s*[:=]\\s*${s31}`, "i").test(line);
        },
      },
      {
        id: "timeout-word-forms",
        prompt:
          "List every open ticket about something timing out.\nEnd with one line: ANSWER: <space-separated IDs>",
        grade(answer, desk) {
          const expected = desk.tickets.filter((t) => t.status === "open" && desk.timeoutIds.has(t.id)).map((t) => t.id);
          const line = answerLine(answer) ?? "";
          const got = new Set(findIds(line));
          return expected.every((id) => got.has(id)) && got.size === expected.length;
        },
      },
    ],
  };
}

/** Improved ("candidate") tool executor implementing the mined proposals. */
export function candidateExecute(desk: Desk) {
  const base = narrowExecute(desk);
  return (call: Anthropic.ToolUseBlock): string => {
    const input = call.input as Record<string, string | null | undefined>;
    if (call.name === "get_ticket") {
      const raw = input.id ?? "";
      const n = parseId(raw);
      return getTicket(desk, n === undefined ? raw : formatId(n));
    }
    if (call.name === "search_tickets") {
      const text = (input.text ?? "").toLowerCase();
      const isTimeoutQuery = /time.?out|timed out|times out|timing out/.test(text);
      const hits = desk.tickets.filter((t) => {
        const hay = `${t.title}\n${t.body}`.toLowerCase();
        if (isTimeoutQuery) return /time.?out|timed out|times out|timing out/.test(hay);
        return hay.includes(text);
      });
      return listResult(hits, `containing "${input.text}" (word-form matched)`);
    }
    return base(call);
  };
}

/** Baseline ("terse") tool executor before the mined proposals are applied. */
export function baselineExecute(desk: Desk) {
  const base = narrowExecute(desk);
  return (call: Anthropic.ToolUseBlock): string => {
    if (call.name === "get_ticket") {
      const id = String((call.input as { id?: string }).id ?? "");
      const t = desk.byId.get(id);
      if (!t) throw new Error(`Not found: ${id}`);
      return base(call);
    }
    return base(call);
  };
}

export type EvalComparison = {
  arm: "baseline" | "candidate";
  passed: number;
  total: number;
  errors: number;
  calls: number;
  traces: string[];
  toolsStable: boolean;
};

export async function runBetweenSessionsEval(opts: {
  arm: "baseline" | "candidate";
  bundle: HandoffBundle;
  desk: Desk;
  model: Model;
  record?: boolean;
}): Promise<EvalComparison> {
  const { arm, bundle, desk, model, record = true } = opts;
  const tools: Anthropic.Tool[] = [
    LIST_TICKETS,
    arm === "baseline"
      ? {
          ...GET_TICKET,
          description: "Read one ticket in full by its ID.",
        }
      : {
          ...GET_TICKET,
          description: "Read one ticket in full by ID (accepts 'T-0012' or '12').",
        },
    arm === "baseline"
      ? {
          ...SEARCH_TICKETS,
          description: "Find tickets whose title or body contains exact text.",
        }
      : {
          ...SEARCH_TICKETS,
          description: "Find tickets whose title or body contains text (matches common word forms like timeout/timed out/times out).",
        },
  ];
  const execute = arm === "baseline" ? baselineExecute(desk) : candidateExecute(desk);

  let passed = 0;
  let errors = 0;
  let calls = 0;
  const traces: string[] = [];
  let toolsStable = true;

  for (const c of bundle.evalCases) {
    const seenRequests: Request[] = [];
    const res = await runSubagent({
      role: `${arm}-${c.id}`,
      depth: 1,
      model,
      prompt: c.prompt,
      system: "You are a support desk worker. Answer concisely and end with the exact ANSWER line.",
      tools,
      execute,
      maxTurns: 6,
      prepare: (req) => {
        seenRequests.push(structuredClone(req));
        return req;
      },
      traceLabel: `09e-${arm}-${c.id}`,
      env: { kind: "09e-trace-mining", arm, caseId: c.id },
      record,
    });
    if (!assertToolsStableAcrossSession(seenRequests).stable) toolsStable = false;
    if (c.grade(res.answer, desk)) passed++;
    errors += res.stats.errors;
    calls += res.stats.calls;
    if (res.trace) traces.push(res.trace);
  }

  return { arm, passed, total: bundle.evalCases.length, errors, calls, traces, toolsStable };
}
