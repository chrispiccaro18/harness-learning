// 01b: what a request and a response actually contain.
//
//   ./run lessons/01-raw-calls/b-anatomy.ts
//   ./run lessons/01-raw-calls/b-anatomy.ts --effort low
//   ./run lessons/01-raw-calls/b-anatomy.ts --effort max
//   ./run lessons/01-raw-calls/b-anatomy.ts --max-tokens 30
//   ./run lessons/01-raw-calls/b-anatomy.ts --display omitted
//   ./run lessons/01-raw-calls/b-anatomy.ts --system "Answer only in haiku."
//   ./run lessons/01-raw-calls/b-anatomy.ts "Your own prompt here"
//
// Prints the exact JSON sent and received, then a one-line summary.
import type Anthropic from "@anthropic-ai/sdk";
import { parseArgs } from "node:util";
import { printBlocks } from "../../kit/anthropic/blocks.ts";
import { client, MODEL, main } from "../../kit/anthropic/client.ts";
import { usageLine } from "../../kit/anthropic/usage.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    effort: { type: "string", default: "medium" },
    "max-tokens": { type: "string", default: "16000" },
    display: { type: "string", default: "summarized" },
    system: { type: "string" },
  },
});

const prompt =
  positionals.join(" ") ||
  "A bat and a ball cost $1.10 in total. The bat costs $1.00 more than the ball. " +
    "How much does the ball cost? Answer in one sentence.";

main(async () => {
  const request: Anthropic.MessageCreateParamsNonStreaming = {
    model: MODEL,
    max_tokens: Number(values["max-tokens"]),
    // Thinking is adaptive: the model decides whether and how long to think.
    // `display` only controls whether you SEE a summary. You pay for thinking either way.
    thinking: { type: "adaptive", display: values.display as "summarized" | "omitted" },
    // Effort is the depth/cost dial: low | medium | high | xhigh | max.
    output_config: { effort: values.effort as "low" | "medium" | "high" | "xhigh" | "max" },
    ...(values.system ? { system: values.system } : {}),
    messages: [{ role: "user", content: prompt }],
  };

  console.log("════ REQUEST ════");
  console.log(JSON.stringify(request, null, 2));

  const started = Date.now();
  const response = await client.messages.create(request);
  const ms = Date.now() - started;

  console.log("\n════ RESPONSE (raw) ════");
  console.log(JSON.stringify(response, null, 2));

  console.log("\n════ RESPONSE (read) ════");
  printBlocks(response);
  console.log("\nblocks:", response.content.map((b) => b.type).join(", "));
  console.log(usageLine(response, ms));
  if (response.stop_reason === "max_tokens") {
    console.log("stop_reason is max_tokens: the reply was cut off. A harness has to notice this.");
  }
});
