// 09a's recursion experiment: an orchestrator delegates to a worker that tries
// to delegate again, and `maxDepth = 1` refuses it in code, so the worker must
// finish the job itself. Split out of a-subagents.ts in walls step 4f; the
// code is unchanged.
import type Anthropic from "@anthropic-ai/sdk";
import { answerLine, type Desk } from "../../envs/desk/desk.ts";
import { LIST_TICKETS, narrowExecute } from "../../envs/desk/tools.ts";
import type { Model } from "../../kit/anthropic/fakes.ts";
import { corvidOpenBugs } from "./handoff-loss.ts";
import { assertCanDelegate, DelegationDepthError, runSubagent, type UsageTotals } from "./orchestrator.ts";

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
