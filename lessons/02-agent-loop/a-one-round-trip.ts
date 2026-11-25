// 02a: one tool call, by hand, with every JSON object printed.
//
//   ./run lessons/02-agent-loop/a-one-round-trip.ts
//
// The model never runs anything. It *asks* for a call by returning a
// `tool_use` block and stopping with stop_reason "tool_use". Your code runs
// the tool and sends the answer back as a `tool_result`. Then the model
// carries on. No loop yet, just the round trip written out step by step.
import type Anthropic from "@anthropic-ai/sdk";
import { isToolUse, printBlocks } from "../../kit/anthropic/blocks.ts";
import { client, MODEL, main } from "../../kit/anthropic/client.ts";
import { usageLine } from "../../kit/anthropic/usage.ts";
import { dim } from "../../kit/term.ts";

const rollDice: Anthropic.Tool = {
  name: "roll_dice",
  description:
    "Roll dice and return every result. Call this whenever the user needs dice rolled. Never invent rolls yourself.",
  // strict: the API guarantees `input` matches this schema exactly.
  strict: true,
  input_schema: {
    type: "object",
    properties: {
      count: { type: "integer", description: "How many dice to roll" },
      sides: { type: "integer", description: "Sides per die, e.g. 6 for a d6" },
    },
    required: ["count", "sides"],
    additionalProperties: false,
  },
};

const roll = (count: number, sides: number) =>
  Array.from({ length: count }, () => 1 + Math.floor(Math.random() * sides));

main(async () => {
  const tools = [rollDice];
  const messages: Anthropic.MessageParam[] = [
    { role: "user", content: "Roll 4d6, drop the lowest die, and tell me my character's strength score." },
  ];

  console.log("── request 1: the user asks ──");
  const first = await client.messages.create({ model: MODEL, max_tokens: 16000, tools, messages });
  printBlocks(first);
  console.log(usageLine(first));

  const calls = first.content.filter(isToolUse);
  if (calls.length === 0) {
    console.log("It answered without calling the tool. Run it again, or sharpen the description.");
    return;
  }

  // Answer EVERY tool_use block. Leave one unanswered and the next request is a 400.
  const results: Anthropic.ToolResultBlockParam[] = calls.map((call) => {
    console.log("\nthe tool_use block (the model asking you to run something):");
    console.log(JSON.stringify(call, null, 2));
    const { count, sides } = call.input as { count: number; sides: number };
    return { type: "tool_result", tool_use_id: call.id, content: JSON.stringify({ rolls: roll(count, sides) }) };
  });
  console.log("\nthe tool_result(s) we send back, all in ONE user message:");
  console.log(JSON.stringify(results, null, 2));

  messages.push({ role: "assistant", content: first.content });
  messages.push({ role: "user", content: results });

  console.log("\n── request 2: the same conversation plus the results ──");
  const second = await client.messages.create({ model: MODEL, max_tokens: 16000, tools, messages });
  printBlocks(second);
  console.log(usageLine(second));
  console.log(dim(`\n2 requests for 1 answer. stop_reason went tool_use -> ${second.stop_reason}.`));
  if (second.stop_reason === "tool_use") console.log(dim("It wants ANOTHER call. That's what a loop is for: see b."));
});
