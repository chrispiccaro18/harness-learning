// 02b: the agent loop, written by hand.
//
//   ./run lessons/02-agent-loop/b-loop.ts
//   ./run lessons/02-agent-loop/b-loop.ts --seed 7
//   ./run lessons/02-agent-loop/b-loop.ts --seed 7 --max 1000000
//   ./run lessons/02-agent-loop/b-loop.ts --max-turns 3
//   ./run lessons/02-agent-loop/b-loop.ts --no-parallel
//
// An "agent" is this: call the model; if it asked for tools, run them, append
// the results, and call it again; stop when it stops asking. `runAgent` below
// is the whole thing. Everything else is the environment (game.ts) or printing.
import type Anthropic from "@anthropic-ai/sdk";
import { parseArgs } from "node:util";
import { createGame, pickSeed, task } from "./game.ts";
import { describeCall, isToolUse, textOf } from "../../kit/anthropic/blocks.ts";
import { client, MODEL, main } from "../../kit/anthropic/client.ts";
import { appendTrace, newTraceFile } from "../../kit/anthropic/trace.ts";
import { cost, usageLine } from "../../kit/anthropic/usage.ts";
import { dim } from "../../kit/term.ts";

const { values } = parseArgs({
  options: {
    seed: { type: "string" },
    max: { type: "string", default: "1000" },
    "max-turns": { type: "string", default: "20" },
    "no-parallel": { type: "boolean", default: false },
  },
});

const seed = pickSeed(values.seed);
const game = createGame(seed, Number(values.max));
const maxTurns = Number(values["max-turns"]);
const traceFile = newTraceFile("loop");

const tools: Anthropic.Tool[] = [
  {
    name: "guess",
    description: "Guess the secret number. Returns 'higher', 'lower', or 'correct'.",
    strict: true,
    input_schema: {
      type: "object",
      properties: { n: { type: "integer", description: "Your guess" } },
      required: ["n"],
      additionalProperties: false,
    },
  },
];

/** Run one tool call. A throw becomes an error result the model can read, not a crash. */
function execute(call: Anthropic.ToolUseBlock): Anthropic.ToolResultBlockParam {
  try {
    if (call.name !== "guess") throw new Error(`unknown tool: ${call.name}`);
    const { n } = call.input as { n: number };
    return { type: "tool_result", tool_use_id: call.id, content: game.guess(n) };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { type: "tool_result", tool_use_id: call.id, content: message, is_error: true };
  }
}

// ── the loop ────────────────────────────────────────────────────────────────

type Outcome = { reason: string; turns: number; calls: Anthropic.Message[] };

async function runAgent(prompt: string): Promise<Outcome> {
  const messages: Anthropic.MessageParam[] = [{ role: "user", content: prompt }];
  const calls: Anthropic.Message[] = [];

  for (let turn = 1; turn <= maxTurns; turn++) {
    const request: Anthropic.MessageCreateParamsNonStreaming = {
      model: MODEL,
      max_tokens: 16000,
      tools,
      ...(values["no-parallel"] ? { tool_choice: { type: "auto", disable_parallel_tool_use: true } } : {}),
      messages: [...messages],
    };
    const started = Date.now();
    const response = await client.messages.create(request);
    const ms = Date.now() - started;
    appendTrace(traceFile, { ts: new Date().toISOString(), ms, request, response });
    calls.push(response);

    // Always append the whole content: text, thinking and tool_use blocks.
    messages.push({ role: "assistant", content: response.content });

    const toolCalls = response.content.filter(isToolUse);
    const said = textOf(response);
    console.log(`turn ${turn}  ${usageLine(response, ms)}${said ? `\n  says: ${said.slice(0, 160)}` : ""}`);

    // The model stopped asking for tools, so the loop is done. Why it stopped matters.
    if (response.stop_reason !== "tool_use") return { reason: response.stop_reason ?? "unknown", turns: turn, calls };

    const results = toolCalls.map(execute);
    toolCalls.forEach((call, i) => {
      const result = results[i]!;
      console.log(`  ${describeCall(call)} -> ${result.is_error ? "ERROR " : ""}${result.content as string}`);
    });

    // Every result goes back in ONE user message, matched by tool_use_id.
    messages.push({ role: "user", content: results });
  }
  return { reason: "max_turns (the harness stopped it, not the model)", turns: maxTurns, calls };
}

// ── run it ──────────────────────────────────────────────────────────────────

main(async () => {
  console.log(`model: ${MODEL}  seed: ${seed}  range: 1..${game.max}  trace: ${traceFile}\n`);
  const outcome = await runAgent(task(game.max));

  const total = outcome.calls.reduce((sum, m) => sum + (cost(m.usage, m.model) ?? 0), 0);
  const inputs = outcome.calls.map((m) => m.usage.input_tokens);
  console.log(`\nstopped: ${outcome.reason}`);
  console.log(`solved: ${game.solved}  guesses: ${game.guesses}  turns: ${outcome.turns}  cost: $${total.toFixed(5)}`);
  console.log(dim(`input tokens per turn: ${inputs.join(" → ")}`));
});
