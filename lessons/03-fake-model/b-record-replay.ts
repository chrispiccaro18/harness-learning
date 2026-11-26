// 03b: record a real run once, then replay it as often as you like for free.
//
//   ./run lessons/03-fake-model/b-record-replay.ts --record --seed 7          # real API (costs ~$0.001)
//   ./run lessons/03-fake-model/b-record-replay.ts --replay <trace>           # no API, same run, milliseconds
//   ./run lessons/03-fake-model/b-record-replay.ts --replay <trace> --tweak   # change the tool description first
//
// Lesson 02 asked what one trace file needs in order to reproduce a run. The
// answer is the environment's config. Every record here carries
// `env: { kind, seed, max }`. Everything else (prompt, tools, model id, and
// every result the game gave back) is already in the recorded requests.
import Anthropic from "@anthropic-ai/sdk";
import { parseArgs } from "node:util";
import { createGame, pickSeed, task, type GuessEnv } from "./game.ts";
import { executeGuess, GUESS_TOOLS } from "./guess.ts";
import { runAgent } from "../../kit/anthropic/loop.ts";
import { describeCall, textOf } from "../../kit/anthropic/blocks.ts";
import { main, MODEL } from "../../kit/anthropic/client.ts";
import { realModel, recording, replay, ReplayError, type Model } from "../../kit/anthropic/fakes.ts";
import { newTraceFile, readTrace } from "../../kit/anthropic/trace.ts";
import { cost } from "../../kit/anthropic/usage.ts";
import { dim } from "../../kit/term.ts";

const { values } = parseArgs({
  options: {
    record: { type: "boolean", default: false },
    replay: { type: "string" },
    seed: { type: "string" },
    max: { type: "string", default: "1000" },
    tweak: { type: "boolean", default: false },
  },
});

main(async () => {
  if (!values.record && !values.replay) {
    console.log("pick one: --record [--seed N]  or  --replay <trace file>");
    process.exitCode = 1;
    return;
  }

  // The environment comes from the CLI when recording, and from the trace when replaying.
  let env: GuessEnv = { kind: "guess-game", seed: pickSeed(values.seed), max: Number(values.max) };
  let modelId = MODEL;
  let model: Model;
  let traceFile: string | undefined;
  if (values.replay) {
    const first = readTrace<GuessEnv>(values.replay)[0];
    if (!first?.env) throw new Error(`${values.replay} has no env on its records. Was it recorded by this script?`);
    env = first.env;
    modelId = first.request.model; // replay as the model it was recorded with
    model = replay(values.replay);
  } else {
    traceFile = newTraceFile("guess");
    model = recording(realModel(new Anthropic()), traceFile, { env });
  }

  // --tweak simulates a harness change: one word of a tool description.
  const tools = values.tweak
    ? GUESS_TOOLS.map((t) => ({ ...t, description: t.description!.replace("Guess", "Try") }))
    : GUESS_TOOLS;

  const game = createGame(env.seed, env.max);
  console.log(`${values.replay ? "REPLAY" : "RECORD"}  seed: ${env.seed}  range: 1..${env.max}  model: ${modelId}`);
  if (traceFile) console.log(dim(`trace: ${traceFile}`));

  const started = Date.now();
  let spent = 0;
  const out = await runAgent({
    model,
    modelId,
    prompt: task(env.max),
    tools,
    execute: executeGuess(game),
    onTurn: ({ turn, response, results }) => {
      spent += cost(response.usage, response.model) ?? 0;
      const calls = response.content.filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
      const said = textOf(response);
      const line = calls.map((c, i) => `${describeCall(c)} -> ${String(results[i]?.content)}`).join(", ");
      console.log(`turn ${turn}  ${line || said.slice(0, 100)}`);
    },
  }).catch((err: unknown) => {
    if (!(err instanceof ReplayError)) throw err;
    console.error(`\n${err.message}`);
    process.exitCode = 1;
    return null;
  });
  if (!out) return;

  const ms = Date.now() - started;
  console.log(`\nstopped: ${out.reason}  solved: ${game.solved}  guesses: ${game.guesses}  turns: ${out.turns}`);
  console.log(dim(values.replay ? `${ms}ms, 0 API calls, $0` : `${ms}ms, ${out.turns} API calls, $${spent.toFixed(5)}`));
  if (traceFile) console.log(`replay it: ./run lessons/03-fake-model/b-record-replay.ts --replay ${traceFile}`);
});
