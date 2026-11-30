// Shared composition primitives for Lesson 09.
//
// Everything here is built for the first time in 09, so it lives in the lesson
// rather than kit/. It stays small, erasable-TS, and plugs into kit/anthropic's
// `Model` seam so both Claude and Ollama (and scripted fakes) work identically.
import type Anthropic from "@anthropic-ai/sdk";
import { textOf } from "../../kit/anthropic/blocks.ts";
import { MODEL } from "../../kit/anthropic/client.ts";
import { type Model, recording, type Request } from "../../kit/anthropic/fakes.ts";
import { type ExecuteBlocks, runAgent } from "../../kit/anthropic/loop.ts";
import { promptTokens } from "../../kit/anthropic/measure.ts";
import { newTraceFile, type TraceEnv } from "../../kit/anthropic/trace.ts";
import { cost } from "../../kit/anthropic/usage.ts";

export type UsageTotals = {
  turns: number;
  calls: number;
  errors: number;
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
 * Sanctioned way-out tool (lesson 07d/07g, applied to subagents): lets a worker
 * report that its brief or tools lack what it needs instead of guessing or
 * returning a proxy answer to the orchestrator.
 */
export const CANNOT_ANSWER_TOOL: Anthropic.Tool = {
  name: "cannot_answer",
  description:
    "Call this when the task cannot be answered accurately with the data or tools you were given. " +
    "Do not guess or substitute a proxy. Explain what is missing so the orchestrator or a person can fix it.",
  input_schema: {
    type: "object",
    properties: {
      reason: { type: "string", description: "Why the task cannot be completed with the current brief or tools." },
      missing: { type: "string", description: "What specific data, field, or tool capability is missing." },
    },
    required: ["reason", "missing"],
    additionalProperties: false,
  },
  strict: true,
};

/**
 * Hard recursion / delegation depth guard in code.
 * Real multi-agent harnesses cap delegation depth in code rather than relying
 * on prompt instructions (arXiv:2604.18071v1).
 */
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
 * Strip thinking blocks that lack a valid signature before replaying or passing
 * messages to Anthropic's API (lesson 08: Ollama emits unsigned thinking blocks).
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

export function emptyUsage(): UsageTotals {
  return { turns: 0, calls: 0, errors: 0, firstInput: 0, input: 0, cacheWrite: 0, cacheRead: 0, output: 0, cost: 0, ms: 0 };
}

export function sumUsage(items: UsageTotals[]): UsageTotals {
  const total = emptyUsage();
  for (const s of items) {
    total.turns += s.turns;
    total.calls += s.calls;
    total.errors += s.errors;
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

/**
 * Run a single agent (orchestrator or subagent) with optional trace recording,
 * request preparation (e.g. cache markers), depth tracking, and way-out capture.
 */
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
        env: { kind: "composition", role: opts.role, depth, maxDepth, ...(opts.env ?? {}) },
      })
    : opts.model;
  const model: Model = opts.prepare ? (req) => base(opts.prepare!(req)) : base;

  const stats = emptyUsage();
  let cannotAnswer: CannotAnswer | undefined;
  let answer = "";

  const started = Date.now();
  const outcome = await runAgent({
    model,
    modelId: opts.modelId ?? MODEL,
    prompt: opts.prompt,
    history: opts.history,
    system: opts.system,
    tools: opts.tools,
    execute: opts.execute,
    maxTurns: opts.maxTurns ?? 12,
    stopWhen: (response) => {
      const decline = response.content.find(
        (b): b is Anthropic.ToolUseBlock => b.type === "tool_use" && b.name === "cannot_answer",
      );
      if (!decline) return undefined;
      const input = decline.input as { reason?: string; missing?: string };
      cannotAnswer = {
        reason: input.reason ?? "unspecified",
        missing: input.missing ?? "unspecified",
      };
      return "cannot_answer";
    },
    onTurn: ({ turn, response, results }) => {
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
    },
  });
  stats.ms = Date.now() - started;
  stats.turns = outcome.turns;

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
