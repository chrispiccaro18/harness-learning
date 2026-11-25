// 02d: the same game as b, with the SDK's tool runner writing the loop for you.
//
//   ./run lessons/02-agent-loop/d-tool-runner.ts --seed 7
//
// Run b with the same seed and compare. The runner does what runAgent does:
// call, run tools, append results, repeat. Read the comments for what it does
// that b doesn't, and for what you'd have to add back.
import { betaZodTool } from "@anthropic-ai/sdk/helpers/beta/zod";
import { parseArgs } from "node:util";
import { z } from "zod";
import { createGame, pickSeed, task } from "./game.ts";
import { client, MODEL, main } from "../../kit/anthropic/client.ts";
import { cost } from "../../kit/anthropic/usage.ts";
import { dim } from "../../kit/term.ts";

const { values } = parseArgs({ options: { seed: { type: "string" }, max: { type: "string", default: "1000" } } });
const seed = pickSeed(values.seed);
const game = createGame(seed, Number(values.max));

// The tool and its implementation in one object. Zod gives the JSON schema AND
// validates the input before `run` is called.
const guess = betaZodTool({
  name: "guess",
  description: "Guess the secret number. Returns 'higher', 'lower', or 'correct'.",
  inputSchema: z.object({ n: z.number().int().describe("Your guess") }),
  run: async ({ n }) => game.guess(n), // a throw becomes an is_error result for you
});

main(async () => {
  console.log(`model: ${MODEL}  seed: ${seed}  range: 1..${game.max}\n`);

  const runner = client.beta.messages.toolRunner({
    model: MODEL,
    max_tokens: 16000,
    max_iterations: 20, // b's --max-turns
    tools: [guess],
    messages: [{ role: "user", content: task(game.max) }],
    // By default the runner uses a *message thread*: the API keeps the
    // conversation server-side for a short time and each turn sends only the
    // new messages. Same bill, smaller requests. b re-sends everything.
    // thread: false //makes it behave like b.
  });

  // You don't have to iterate. `await runner` runs to the end. Iterating gives
  // you each assistant message before its tools run: that's where logging,
  // approval gates and early exits go.
  let turn = 0;
  let total = 0;
  for await (const message of runner) {
    const toolResponse = await runner.generateToolResponse();
    if (toolResponse) console.log(toolResponse.content); 
    turn++;
    total += cost(message.usage, message.model) ?? 0;
    const calls = message.content.flatMap((b) => (b.type === "tool_use" ? [`guess(${JSON.stringify(b.input)})`] : []));
    const said = message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join(" ").trim();
    console.log(`turn ${turn}  ${dim(`in=${message.usage.input_tokens} out=${message.usage.output_tokens} stop=${message.stop_reason}`)}`);
    if (calls.length) console.log(`  ${calls.join(", ")}`);
    if (said) console.log(`  says: ${said.replace(/\s+/g, " ").slice(0, 160)}`);
  }

  // Not written anywhere: no trace file, unless you add one in the loop above.
  console.log(`\nsolved: ${game.solved}  guesses: ${game.guesses}  turns: ${turn}  cost: $${total.toFixed(5)}`);
  console.log(dim("The tool results never passed through your code. Where would you log them?"));
});
