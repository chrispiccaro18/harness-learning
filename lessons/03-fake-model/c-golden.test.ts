// 03c: a golden trace as a regression test.
//
//   node --test lessons/03-fake-model/c-golden.test.ts
//
// traces/golden/guess-seed7.jsonl is a real Haiku run, recorded once by
// b-record-replay.ts and committed. This test replays it through today's
// harness and game. It passes only if every request the harness sends is
// byte-for-byte what was recorded. So it fails if you change the prompt, the
// tools, how results are worded, or the game's answers, and it tells you which
// call diverged and where.
//
// A failure isn't necessarily a bug. If you meant to change the harness,
// re-record the golden trace and commit it. That's a decision, so make it on
// purpose: never update golden files automatically.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createGame, task, type GuessEnv } from "./game.ts";
import { executeGuess, GUESS_TOOLS } from "./guess.ts";
import { runAgent } from "../../kit/anthropic/loop.ts";
import { replay } from "../../kit/anthropic/fakes.ts";
import { readTrace } from "../../kit/anthropic/trace.ts";

const GOLDEN = fileURLToPath(new URL("../../traces/golden/guess-seed7.jsonl", import.meta.url));

test("the golden guess-game run still replays exactly", async () => {
  const first = readTrace<GuessEnv>(GOLDEN)[0]!;
  const env = first.env!;
  const game = createGame(env.seed, env.max);
  const model = replay(GOLDEN);

  const out = await runAgent({
    model,
    modelId: first.request.model,
    prompt: task(env.max),
    tools: GUESS_TOOLS,
    execute: executeGuess(game),
  });

  assert.equal(model.used(), model.total, "every recorded call was used");
  assert.equal(out.reason, "end_turn");
  assert.equal(game.solved, true);
  assert.equal(game.guesses, 10);
});
