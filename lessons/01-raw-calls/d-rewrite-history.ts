// 01d: rewriting history vs. appending to it.
//
//   ./run lessons/01-raw-calls/d-rewrite-history.ts
//
// Each thinking block carries a signature that records the conversation that
// produced it. If you edit an earlier message and send the block back, the API
// notices. Five requests:
//
//   1. ask a question (we need a reply that contains a thinking block)
//   2. follow up with honest history            -> works
//   3. follow up after editing message 1        -> 400
//   4. same edit, but ask the API to drop bad blocks -> works, and reports the drop
//   5. append a correction instead of editing   -> works, nothing dropped
//
// `prefix_mismatch_behavior` is set on every request so you see the same result
// whatever your account's age. (Newer accounts get "error" by default.)
import Anthropic from "@anthropic-ai/sdk";
import { client, MODEL, main } from "../../kit/anthropic/client.ts";

type Messages = Anthropic.Beta.BetaMessageParam[];

const Q1 =
  "I have 3 boxes. Box A has 2 more apples than box B. Box C has twice as many as box A. " +
  "Together they hold 30 apples. How many are in each box? Be brief.";
const Q1_EDITED = Q1.replace("30 apples", "38 apples");
const FOLLOW_UP = "Double-check that and give me just the three numbers.";

async function send(messages: Messages, behavior: "error" | "drop_block") {
  return client.beta.messages.create({
    model: MODEL,
    max_tokens: 16000,
    betas: ["thinking-binding-controls-2026-08-01"],
    thinking: {
      type: "adaptive",
      display: "summarized",
      block_binding: { prefix_mismatch_behavior: behavior },
    },
    output_config: { effort: "high" }, // nudge it to think, so there's a block to bind
    messages,
  });
}

function report(msg: Anthropic.Beta.BetaMessage): void {
  const text = msg.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join(" ");
  console.log(`  reply: ${text.replace(/\s+/g, " ").slice(0, 200)}`);
  console.log(`  input_transformations: ${JSON.stringify(msg.input_transformations ?? [])}`);
}

main(async () => {
  console.log(`model: ${MODEL}\n`);

  console.log("1. Original question");
  const first = await send([{ role: "user", content: Q1 }], "error");
  report(first);
  const thinkingBlocks = first.content.filter((b) => b.type === "thinking").length;
  console.log(`  thinking blocks in reply: ${thinkingBlocks}`);
  if (thinkingBlocks === 0) {
    console.log("\nIt answered without thinking (adaptive thinking decides), so there's nothing to bind.");
    console.log("Run it again, or try a different model: MODEL=claude-sonnet-5-5 ./run ...");
    return;
  }
  const assistantTurn = { role: "assistant" as const, content: first.content };

  console.log("\n2. Follow-up, history untouched");
  report(await send([{ role: "user", content: Q1 }, assistantTurn, { role: "user", content: FOLLOW_UP }], "error"));

  const rewritten: Messages = [
    { role: "user", content: Q1_EDITED }, // <- history rewritten: 30 became 38
    assistantTurn, //                         ...but this thinking block was made for 30
    { role: "user", content: FOLLOW_UP },
  ];

  console.log("\n3. Follow-up after editing message 1 (behavior: error)");
  try {
    await send(rewritten, "error");
    console.log("  unexpectedly succeeded");
  } catch (err) {
    if (!(err instanceof Anthropic.BadRequestError)) throw err;
    console.log(`  400: ${err.message.slice(0, 300)}`);
  }

  console.log("\n4. Same edit (behavior: drop_block)");
  report(await send(rewritten, "drop_block"));
  console.log("  The thinking was dropped, but the visible answer for 30 is still in the transcript.");
  console.log("  Did the model notice the history no longer adds up?");

  console.log("\n5. Append a correction instead of editing (behavior: error)");
  report(
    await send(
      [
        { role: "user", content: Q1 },
        assistantTurn,
        { role: "user", content: "Correction: I meant 38 apples total, not 30. Redo it, just the three numbers." },
      ],
      "error",
    ),
  );

  console.log("\nAppending keeps every earlier block valid, and it keeps the prompt cache warm too.");
});
