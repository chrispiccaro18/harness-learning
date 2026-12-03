// Structured worker handoffs (09a), local-slice `cannot_answer` vs. thread-wide
// escalation (customer-ops TH-09), recursion depth cap in code (09a), and
// cross-provider unsigned-thinking hygiene (08a, 09d). Zero runtime imports.
import type Anthropic from "@anthropic-ai/sdk";
import type { CannotAnswer } from "../../kit/anthropic/subagent.ts";

export class DepthLimitError extends Error {
  readonly depth: number;
  readonly maxDepth: number;
  constructor(depth: number, maxDepth: number) {
    super(`Delegation refused: current depth ${depth} has reached maxDepth ${maxDepth}. Finish the subtask directly.`);
    this.name = "DepthLimitError";
    this.depth = depth;
    this.maxDepth = maxDepth;
  }
}

export function enforceDelegationDepth(currentDepth: number, maxDepth: number): void {
  if (currentDepth >= maxDepth) {
    throw new DepthLimitError(currentDepth, maxDepth);
  }
}

/**
 * Strip unsigned `thinking` blocks (e.g. from local Ollama models) so they never
 * enter an Anthropic model's message history and trigger signature errors (08a, 09d).
 */
export function sanitizeCrossProviderMessages(
  messages: readonly Anthropic.MessageParam[],
): Anthropic.MessageParam[] {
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

export type WorkerHandoffSummary = {
  role: string;
  turns: number;
  answer: string;
  cannotAnswer?: CannotAnswer;
  /** Structured facts/artifacts staged by the specialist so prose summaries never drop IDs or dates (09a). */
  artifacts: readonly string[];
};

/**
 * Render a worker's outcome as a plain-text structured handoff for the lead:
 * - Preserves structured `artifacts` explicitly alongside `answer` (09a: prose summaries dropped 5/5 dates).
 * - Keeps a specialist's `cannot_answer` scoped to its own slice rather than locking the whole thread,
 *   so another specialist on the same thread can still resolve the request (customer-ops TH-09).
 */
export function formatWorkerHandoff(worker: WorkerHandoffSummary): string {
  if (worker.cannotAnswer) {
    return [
      `Specialist ${worker.role} declined its subtask slice via CANNOT_ANSWER:`,
      `- reason: ${worker.cannotAnswer.reason}`,
      `- missing: ${worker.cannotAnswer.missing}`,
      "(If another specialist resolved the user's request, proceed with send_final_reply. If NO specialist can answer the core request, call escalate_thread with kind='cannot_answer' and do NOT call send_final_reply.)",
    ].join("\n");
  }

  return [
    `Specialist ${worker.role} completed (${worker.turns} turns):`,
    ...(worker.artifacts.length > 0
      ? ["- Structured artifacts:", ...worker.artifacts.map((a) => `  * ${a}`)]
      : ["- Structured artifacts: (none)"]),
    `- Summary: ${worker.answer || "(no prose summary)"}`,
  ].join("\n");
}
