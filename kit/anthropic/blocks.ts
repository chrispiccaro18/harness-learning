// origin: lessons/02-agent-loop/shared.ts@aa473b1
// users: field/customer-ops/orchestrator.ts, lessons/01-raw-calls/a-stateless.ts, field/spygame/monitor.ts
//
// Reading Anthropic content blocks: printing them, finding tool calls, and
// pulling out the visible text.
import type Anthropic from "@anthropic-ai/sdk";
import { cyan, dim } from "../term.ts";

/** Print every content block. Thinking is dim; anything unexpected shows its type. */
export function printBlocks(msg: Anthropic.Message): void {
  for (const block of msg.content) {
    if (block.type === "text") console.log(cyan(block.text));
    else if (block.type === "thinking")
      console.log(dim(`thinking: ${block.thinking || "(omitted: only a signature came back)"}`));
    else console.log(dim(`[${block.type} block]`));
  }
}

export const isToolUse = (b: Anthropic.ContentBlock): b is Anthropic.ToolUseBlock => b.type === "tool_use";

/** One line per tool call: `guess({"n":500})`. */
export const describeCall = (b: Anthropic.ToolUseBlock) => `${b.name}(${JSON.stringify(b.input)})`;

/** The model's visible text, flattened to one line. */
export const textOf = (msg: Anthropic.Message) =>
  msg.content
    .flatMap((b) => (b.type === "text" ? [b.text] : []))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
