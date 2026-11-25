// 01a: the API remembers nothing. The harness owns the memory.
//
//   ./run lessons/01-raw-calls/a-stateless.ts
//
// Three requests. Watch `in=` (input tokens): the third one is bigger because
// you re-send the whole conversation, and that is the ONLY reason it knows you.
import type Anthropic from "@anthropic-ai/sdk";
import { printBlocks } from "../../kit/anthropic/blocks.ts";
import { client, MODEL, main } from "../../kit/anthropic/client.ts";
import { usageLine } from "../../kit/anthropic/usage.ts";

const INTRO = "Hi! My name is Ada and my favorite number is 42.";
const QUESTION = "What's my name, and what's my favorite number?";

async function send(messages: Anthropic.MessageParam[]): Promise<Anthropic.Message> {
  const msg = await client.messages.create({ model: MODEL, max_tokens: 16000, messages });
  printBlocks(msg);
  console.log(usageLine(msg), "\n");
  return msg;
}

main(async () => {
  console.log(`model: ${MODEL}\n`);

  console.log("── 1. Introduce yourself (its own request) ──");
  const first = await send([{ role: "user", content: INTRO }]);

  console.log("── 2. Ask in a NEW request, no history ──");
  await send([{ role: "user", content: QUESTION }]);

  console.log("── 3. Ask again, re-sending the history yourself ──");
  await send([
    { role: "user", content: INTRO },
    // Append the full content array, not just the text. It can hold thinking
    // blocks, which have to go back exactly as they came.
    { role: "assistant", content: first.content },
    { role: "user", content: QUESTION },
  ]);
});
