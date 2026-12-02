// Subagent & composition primitives graduated from lessons/09-composition/.
//
// Provides bounded delegation (`assertCanDelegate`, `DelegationDepthError`),
// machine-readable worker declines (`CANNOT_ANSWER_TOOL`), cross-provider
// thinking-block hygiene (`stripUnsignedThinking`), session tool-stability
// verification (`assertToolsStableAcrossSession`), and `runSubagent` (supporting
// both plain `runAgent` and gated `runGated` execution).
import type Anthropic from "@anthropic-ai/sdk";
import { textOf } from "./blocks.ts";
import { MODEL } from "./client.ts";
import { type Model, recording, type Request } from "./fakes.ts";
import { type After, type Before, type Check, runGated } from "./gated.ts";
import { type ExecuteBlocks, runAgent } from "./loop.ts";
import { promptTokens } from "./measure.ts";
import { newTraceFile, type TraceEnv } from "./trace.ts";
import { cost } from "./usage.ts";

export type UsageTotals = {
  turns: number;
  calls: number;
  errors: number;
  denials: number;
  checks: number;
  firstInput: number;
  input: number;
  cacheWrite: number;
  cacheRead: number;
  output: number;
  cost: number;
  ms: number;
};

export type CannotAnswer = {
  reason: string;
  missing: string;
};

export type SubagentResult = {
  role: string;
  depth: number;
  reason: string;
  answer: string;
  cannotAnswer?: CannotAnswer;
  stats: UsageTotals;
  trace: string;
  messages: Anthropic.MessageParam[];
};

/**
 * Sanctioned way-out tool (lessons 07g & 09a): lets a worker report that its
 * brief or tools lack what is needed instead of guessing or inventing a proxy.
 */
export const CANNOT_ANSWER_TOOL: Anthropic.Tool = {
  name: "cannot_answer",
  description:
    "Call this ONLY when the customer's core question cannot be answered at all with the data, authority, or tools you were given (for example, binding legal contract redlines or unrecorded external programs). " +
    "Never call cannot_answer alongside other tools or when you can answer the customer's actual question from your records.",
  input_schema: {
    type: "object",
    properties: {
      reason: { type: "string", description: "Why the task cannot be completed safely or accurately." },
      missing: { type: "string", description: "What specific data, permission, or capability is missing." },
    },
    required: ["reason", "missing"],
    additionalProperties: false,
  },
  strict: true,
};

export class DelegationDepthError extends Error {
  readonly depth: number;
  readonly maxDepth: number;
  constructor(depth: number, maxDepth: number) {
    super(`Delegation refused: current depth ${depth} has reached maxDepth ${maxDepth}. Finish the task directly.`);
    this.name = "DelegationDepthError";
    this.depth = depth;
    this.maxDepth = maxDepth;
  }
}

export function assertCanDelegate(currentDepth: number, maxDepth: number): void {
  if (currentDepth >= maxDepth) {
    throw new DelegationDepthError(currentDepth, maxDepth);
  }
}

/**
 * Strip unsigned thinking blocks before passing cross-provider messages to
 * Anthropic's API (lesson 08a / 09d).
 */
export function stripUnsignedThinking(messages: Anthropic.MessageParam[]): Anthropic.MessageParam[] {
  return messages.map((msg) => {
    if (msg.role !== "assistant" || typeof msg.content === "string") return msg;
    const filtered = msg.content.filter((block) => {
      if (block.type !== "thinking") return true;
      const sig = (block as { signature?: unknown }).signature;
      return typeof sig === "string" && sig.length > 0;
    });
    return { ...msg, content: filtered };
  });
}

/**
 * Verify that `request.tools` stayed byte-identical across every turn of a
 * session (lesson 01d & 09e: mutating tools mid-session breaks caching and
 * invalidates signed thinking blocks).
 */
export function assertToolsStableAcrossSession(requests: readonly Request[]): {
  stable: boolean;
  changedAtTurn?: number;
} {
  if (requests.length <= 1) return { stable: true };
  const baseline = JSON.stringify(requests[0]?.tools ?? []);
  for (let i = 1; i < requests.length; i++) {
    if (JSON.stringify(requests[i]?.tools ?? []) !== baseline) {
      return { stable: false, changedAtTurn: i + 1 };
    }
  }
  return { stable: true };
}

export function emptyUsage(): UsageTotals {
  return {
    turns: 0,
    calls: 0,
    errors: 0,
    denials: 0,
    checks: 0,
    firstInput: 0,
    input: 0,
    cacheWrite: 0,
    cacheRead: 0,
    output: 0,
    cost: 0,
    ms: 0,
  };
}

export function sumUsage(items: readonly UsageTotals[]): UsageTotals {
  const total = emptyUsage();
  for (const s of items) {
    total.turns += s.turns;
    total.calls += s.calls;
    total.errors += s.errors;
    total.denials += s.denials;
    total.checks += s.checks;
    if (total.firstInput === 0) total.firstInput = s.firstInput;
    total.input += s.input;
    total.cacheWrite += s.cacheWrite;
    total.cacheRead += s.cacheRead;
    total.output += s.output;
    total.cost += s.cost;
    total.ms += s.ms;
  }
  return total;
}

export async function runSubagent(opts: {
  role: string;
  depth?: number;
  maxDepth?: number;
  model: Model;
  modelId?: string;
  prompt: string;
  history?: Anthropic.MessageParam[];
  system?: string;
  tools: Anthropic.ToolUnion[];
  execute: ExecuteBlocks;
  maxTurns?: number;
  before?: Before;
  after?: After;
  check?: Check;
  maxChecks?: number;
  afterDeny?: "run" | "skip";
  remind?: (turn: number) => string | undefined;
  signal?: AbortSignal;
  stopWhen?: (response: Anthropic.Message) => string | undefined;
  prepare?: (request: Request) => Request;
  traceLabel?: string;
  env?: TraceEnv;
  record?: boolean;
}): Promise<SubagentResult> {
  const depth = opts.depth ?? 0;
  const maxDepth = opts.maxDepth ?? 1;
  if (depth > maxDepth) {
    throw new DelegationDepthError(depth, maxDepth);
  }

  const trace = opts.record === false || !opts.traceLabel ? "" : newTraceFile(opts.traceLabel);
  const base = trace
    ? recording(opts.model, trace, {
        env: { kind: "subagent", role: opts.role, depth, maxDepth, ...(opts.env ?? {}) },
      })
    : opts.model;
  const model: Model = opts.prepare ? (req) => base(opts.prepare!(req)) : base;

  const stats = emptyUsage();
  let cannotAnswer: CannotAnswer | undefined;
  let answer = "";

  const stopWhen = (response: Anthropic.Message): string | undefined => {
    const decline = response.content.find(
      (b): b is Anthropic.ToolUseBlock => b.type === "tool_use" && b.name === "cannot_answer",
    );
    if (decline) {
      const input = decline.input as { reason?: string; missing?: string };
      cannotAnswer = {
        reason: input.reason ?? "unspecified",
        missing: input.missing ?? "unspecified",
      };
      return "cannot_answer";
    }
    return opts.stopWhen?.(response);
  };

  const onTurn = ({
    turn,
    response,
    results,
  }: {
    turn: number;
    response: Anthropic.Message;
    results: Anthropic.ToolResultBlockParam[];
  }) => {
    const u = response.usage;
    if (turn === 1) stats.firstInput = promptTokens(u);
    stats.input += promptTokens(u);
    stats.cacheWrite += u.cache_creation_input_tokens ?? 0;
    stats.cacheRead += u.cache_read_input_tokens ?? 0;
    stats.output += u.output_tokens;
    stats.cost += cost(u, response.model) ?? 0;
    const calls = response.content.filter((b) => b.type === "tool_use");
    stats.calls += calls.length;
    stats.errors += results.filter((r) => r.is_error).length;
    if (!results.length && !cannotAnswer) {
      answer = textOf(response);
    }
  };

  const useGated =
    opts.before !== undefined ||
    opts.after !== undefined ||
    opts.check !== undefined ||
    opts.remind !== undefined ||
    opts.signal !== undefined;

  const started = Date.now();
  const outcome = useGated
    ? await runGated({
        model,
        modelId: opts.modelId ?? MODEL,
        prompt: opts.prompt,
        history: opts.history,
        system: opts.system,
        tools: opts.tools,
        execute: opts.execute,
        maxTurns: opts.maxTurns ?? 12,
        before: opts.before,
        after: opts.after,
        check: opts.check,
        maxChecks: opts.maxChecks,
        afterDeny: opts.afterDeny,
        remind: opts.remind,
        signal: opts.signal,
        stopWhen,
        onTurn,
      })
    : await runAgent({
        model,
        modelId: opts.modelId ?? MODEL,
        prompt: opts.prompt,
        history: opts.history,
        system: opts.system,
        tools: opts.tools,
        execute: opts.execute,
        maxTurns: opts.maxTurns ?? 12,
        stopWhen,
        onTurn,
      });

  stats.ms = Date.now() - started;
  stats.turns = outcome.turns;
  if ("denials" in outcome && typeof outcome.denials === "number") stats.denials = outcome.denials;
  if ("checks" in outcome && typeof outcome.checks === "number") stats.checks = outcome.checks;

  if (cannotAnswer) {
    answer = `CANNOT_ANSWER: ${cannotAnswer.reason} (missing: ${cannotAnswer.missing})`;
  }

  return {
    role: opts.role,
    depth,
    reason: outcome.reason,
    answer,
    cannotAnswer,
    stats,
    trace,
    messages: outcome.messages,
  };
}
