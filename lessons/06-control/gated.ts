// The agent loop with the harness in charge. The model proposes tool calls,
// and the harness decides which ones run and when the run is over.
//
// It's the kit's runAgent (kit/anthropic/loop.ts) with three hook points:
//
//   before(call)          runs before a call. It allows the call, or denies it
//                         with a reason the model reads as an error result. It
//                         may be async, so a person can answer.
//   after(call, result)   runs after a call, and sees the result before the
//                         model does. It can change the result, but it can't
//                         take the call back.
//   check()               runs when the model tries to finish. It returns
//                         feedback to send the model back to work, or nothing
//                         to let the run end. It runs at most `maxChecks` times.
//
// And three ways for the harness to steer or end a run (d-stops.ts):
//
//   afterDeny             once a call is denied, do the rest of its turn's
//                         calls still run? a-gates.ts found why it matters.
//   signal                an AbortSignal. Once it fires, nothing else runs, and
//                         the calls that didn't run are answered "Not run", so
//                         the transcript can be continued later.
//   remind(turn)          a note from the harness after a turn's results, sent
//                         as a mid-conversation system message ("this is your
//                         last turn").
//
// A hook that throws isn't caught: the run dies, the way a process does when
// the machine goes down. d-stops.ts uses that to simulate crashes.
//
// Calls run one at a time, in the order the model wrote them, because a gate's
// answer can depend on what the calls before it did: closing a ticket is fine
// once its customer has had a reply, even when the reply came one call earlier
// in the same turn. The kit's loop runs them the same way, but it doesn't
// promise to.
import type Anthropic from "@anthropic-ai/sdk";
import { isToolUse } from "../../kit/anthropic/blocks.ts";
import { MODEL } from "../../kit/anthropic/client.ts";
import type { Model } from "../../kit/anthropic/fakes.ts";
import type { Execute, Outcome, Turn } from "../../kit/anthropic/loop.ts";

/** `skipped` marks a call that never reached the gate: an earlier call in its turn was denied, or the run was stopped. */
export type Decision = { allow: true } | { allow: false; reason: string; skipped?: true };
export const allow: Decision = { allow: true };
export const deny = (reason: string): Decision => ({ allow: false, reason });
const skip = (reason: string) => ({ allow: false as const, reason, skipped: true as const });

export type Before = (call: Anthropic.ToolUseBlock) => Decision | Promise<Decision>;
export type Result = { content: string; is_error?: boolean };
export type After = (call: Anthropic.ToolUseBlock, result: Result) => Result;
export type Check = () => string | undefined;

/** Several before-hooks as one: each runs in turn, and the first denial wins. */
export const chain =
  (...hooks: (Before | undefined)[]): Before =>
  async (call) => {
    for (const hook of hooks) {
      const decision = hook ? await hook(call) : allow;
      if (!decision.allow) return decision;
    }
    return allow;
  };

/** Several after-hooks as one, each seeing the result the one before it returned. */
export const pipe =
  (...hooks: (After | undefined)[]): After =>
  (call, result) =>
    hooks.reduce((r, hook) => (hook ? hook(call, r) : r), result);

/** One turn, with what the gate decided for each of its calls. */
export type GatedTurn = Turn & { decisions: Decision[] };

/** One call, the way the loop runs it: the gate, then the tool (a throw becomes an error result), then the after-hook. */
export async function runCall(
  call: Anthropic.ToolUseBlock,
  hooks: { execute: Execute; before?: Before; after?: After },
): Promise<{ decision: Decision; result: Result }> {
  const decision = hooks.before ? await hooks.before(call) : allow;
  if (!decision.allow) return { decision, result: { content: decision.reason, is_error: true } }; // the call never runs
  let result: Result;
  try {
    result = { content: hooks.execute(call) };
  } catch (err) {
    result = { content: (err as Error).message, is_error: true };
  }
  return { decision, result: hooks.after ? hooks.after(call, result) : result };
}

export async function runGated(opts: {
  model: Model;
  /** The next message: usually what the user asks, or a system note when resuming. */
  prompt: string | Anthropic.MessageParam;
  history?: Anthropic.MessageParam[];
  tools: Anthropic.ToolUnion[];
  execute: Execute;
  system?: string;
  maxTurns?: number;
  modelId?: string;
  before?: Before;
  after?: After;
  check?: Check;
  /** How many times check() may send the model back. Each one costs at least a turn. */
  maxChecks?: number;
  /**
   * What happens to the rest of a turn's calls once one is denied. The model
   * writes all of a turn's calls before it sees any result, so the calls
   * after a denied one may depend on it: "refund, then email them that it's
   * refunded". `skip` doesn't run them, and says why.
   */
  afterDeny?: "run" | "skip";
  /** Fires to stop the run: between calls, or before the next model call. A model call in flight finishes first. */
  signal?: AbortSignal;
  /** A note to send after a turn's results, as a mid-conversation system message. */
  remind?: (turn: number) => string | undefined;
  onTurn?: (turn: GatedTurn) => void;
}): Promise<Outcome & { checks: number }> {
  const { model, tools, execute, system, maxTurns = 20, modelId = MODEL, maxChecks = 1, afterDeny = "run", signal } = opts;
  const next: Anthropic.MessageParam = typeof opts.prompt === "string" ? { role: "user", content: opts.prompt } : opts.prompt;
  const messages: Anthropic.MessageParam[] = [...(opts.history ?? []), next];
  const why = () => String(signal?.reason ?? "stopped");
  let checks = 0;

  for (let turn = 1; turn <= maxTurns; turn++) {
    if (signal?.aborted) return { reason: `stopped: ${why()}`, turns: turn - 1, messages, checks };
    const response = await model({
      model: modelId,
      max_tokens: 16000,
      ...(system === undefined ? {} : { system }),
      tools,
      messages: [...messages],
    });
    messages.push({ role: "assistant", content: response.content });

    if (response.stop_reason !== "tool_use") {
      opts.onTurn?.({ turn, response, results: [], decisions: [] });
      // Only a finished answer is checked. max_tokens and refusals end the run as they are.
      const feedback = response.stop_reason === "end_turn" && checks < maxChecks ? opts.check?.() : undefined;
      if (feedback === undefined) return { reason: response.stop_reason ?? "unknown", turns: turn, messages, checks };
      // The feedback goes back as a user message. A mid-conversation system
      // message can't follow the assistant's final answer, only a user turn.
      checks++;
      messages.push({ role: "user", content: feedback });
      continue;
    }

    const results: Anthropic.ToolResultBlockParam[] = [];
    const decisions: Decision[] = [];
    let denied: string | undefined;
    for (const call of response.content.filter(isToolUse)) {
      const skipped = signal?.aborted
        ? skip(`Not run: the run was stopped (${why()}) before this call.`)
        : denied && afterDeny === "skip"
          ? skip(`Not run: ${denied} was denied earlier in this turn, and this call may have depended on it. Make it again if it still makes sense.`)
          : undefined;
      const { decision, result } = skipped
        ? { decision: skipped, result: { content: skipped.reason, is_error: true } }
        : await runCall(call, { execute, before: opts.before, after: opts.after });
      if (!decision.allow && !decision.skipped) denied ??= call.name;
      decisions.push(decision);
      results.push({ type: "tool_result", tool_use_id: call.id, ...result });
    }
    opts.onTurn?.({ turn, response, results, decisions });
    messages.push({ role: "user", content: results });
    const note = opts.remind?.(turn);
    if (note) messages.push({ role: "system", content: note });
  }
  return { reason: "max_turns", turns: maxTurns, messages, checks };
}
