// origin: lessons/03-fake-model/loop.ts@f2f6b1e
// users: envs/desk/tools.ts, lessons/03-fake-model/b-record-replay.ts, envs/spygame/session.ts
//
// The agent loop: call the model, run the tools it asks for, append the
// results, repeat until it stops asking.
//
// This is lesson 02's hand-written loop (b-loop.ts) with one change from
// lesson 03: the model is a parameter instead of a hardwired
// `client.messages.create`, so the loop can't tell whether it's talking to
// the API, a script or a replay. Lesson 03's tests pin down how it behaves.
import type Anthropic from "@anthropic-ai/sdk";
import { isToolUse } from "./blocks.ts";
import { MODEL } from "./client.ts";
import type { Model } from "./fakes.ts";

/** Run one tool call. It may throw: the loop turns a throw into an error result. */
export type Execute = (call: Anthropic.ToolUseBlock) => string;

/**
 * What a tool result can hold besides text: content blocks. A hand-written
 * tool search returns `tool_reference` blocks, which the API expands into
 * the tools they name (lesson 07h).
 */
export type ToolOutput = string | Exclude<Anthropic.ToolResultBlockParam["content"], string | undefined>;

/** An Execute whose results may be content blocks. Every Execute is one, so the loop takes either. */
export type ExecuteBlocks = (call: Anthropic.ToolUseBlock) => ToolOutput;

export type Turn = { turn: number; response: Anthropic.Message; results: Anthropic.ToolResultBlockParam[] };

export type Outcome = {
  reason: string;
  turns: number;
  messages: Anthropic.MessageParam[];
};

export async function runAgent(opts: {
  model: Model;
  prompt: string;
  /** Earlier messages to continue from. The prompt becomes the next user message. */
  history?: Anthropic.MessageParam[];
  /** Your own tools, or Anthropic-defined ones such as `{ type: "bash_20250124", name: "bash" }`. */
  tools: Anthropic.ToolUnion[];
  execute: ExecuteBlocks;
  system?: string;
  maxTurns?: number;
  modelId?: string;
  onTurn?: (turn: Turn) => void;
  /**
   * Checked after every response, before any tools run. Return a reason to
   * end the run there: for example when the model calls a tool that's the
   * run's output channel, like `final_answer`, which should never execute.
   */
  stopWhen?: (response: Anthropic.Message) => string | undefined;
}): Promise<Outcome> {
  const { model, tools, execute, system, maxTurns = 20, modelId = MODEL } = opts;
  const messages: Anthropic.MessageParam[] = [...(opts.history ?? []), { role: "user", content: opts.prompt }];

  for (let turn = 1; turn <= maxTurns; turn++) {
    // `system` is only sent when given, so requests without one stay
    // byte-identical to the ones recorded in lesson 03's golden trace.
    const response = await model({
      model: modelId,
      max_tokens: 16000,
      ...(system === undefined ? {} : { system }),
      tools,
      messages: [...messages],
    });
    messages.push({ role: "assistant", content: response.content });

    const stop = opts.stopWhen?.(response);
    if (stop !== undefined) {
      opts.onTurn?.({ turn, response, results: [] });
      return { reason: stop, turns: turn, messages };
    }

    // Anything but "tool_use" ends the loop, including max_tokens (the call may
    // be cut off) and refusal. Tools from those turns never run.
    if (response.stop_reason !== "tool_use") {
      opts.onTurn?.({ turn, response, results: [] });
      return { reason: response.stop_reason ?? "unknown", turns: turn, messages };
    }

    const results = response.content.filter(isToolUse).map((call): Anthropic.ToolResultBlockParam => {
      try {
        return { type: "tool_result", tool_use_id: call.id, content: execute(call) };
      } catch (err) {
        return { type: "tool_result", tool_use_id: call.id, content: (err as Error).message, is_error: true };
      }
    });
    opts.onTurn?.({ turn, response, results });
    messages.push({ role: "user", content: results });
  }
  return { reason: "max_turns", turns: maxTurns, messages };
}
