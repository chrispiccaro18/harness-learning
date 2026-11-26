// 03a: testing the harness with scripted replies. No API key, no cost, ~50ms.
//
//   node --test lessons/03-fake-model/a-scripted.test.ts
//   npm test                                              (every *.test.ts in the repo)
//
// Each test picks a model behavior, some of them rare or hard to trigger for
// real, and checks what the loop does about it. These test the HARNESS, not the
// model: whether it answers every call, survives a throwing tool, refuses to
// run a call that got cut off, and stops when it should.
import type Anthropic from "@anthropic-ai/sdk";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createGame, task } from "./game.ts";
import { executeGuess, GUESS_TOOLS } from "./guess.ts";
import { runAgent } from "../../kit/anthropic/loop.ts";
import { isToolUse } from "../../kit/anthropic/blocks.ts";
import { reply, scripted, type Request } from "../../kit/anthropic/fakes.ts";

const lastMessage = (r: Request) => r.messages.at(-1)!;
const resultsIn = (r: Request) => lastMessage(r).content as Anthropic.ToolResultBlockParam[];

test("stops as soon as the model stops asking for tools", async () => {
  const model = scripted([reply({ text: "Hello!" })]);
  const out = await runAgent({ model, prompt: "hi", tools: [], execute: () => assert.fail("no tool should run") });
  assert.equal(out.reason, "end_turn");
  assert.equal(model.requests.length, 1);
});

test("answers every parallel call, in one user message, matched by id", async () => {
  const game = createGame(7, 1000);
  const twoCalls = reply({ calls: [{ name: "guess", input: { n: 500 } }, { name: "guess", input: { n: 250 } }] });
  const model = scripted([twoCalls, reply({ text: "done" })]);
  await runAgent({ model, prompt: task(1000), tools: GUESS_TOOLS, execute: executeGuess(game) });

  const sent = model.requests[1]!;
  assert.equal(lastMessage(sent).role, "user");
  assert.deepEqual(
    resultsIn(sent).map((r) => r.tool_use_id),
    twoCalls.content.filter(isToolUse).map((b) => b.id),
  );
  assert.equal(game.guesses, 2);
});

test("a tool that throws becomes an is_error result, and the run carries on", async () => {
  const game = createGame(7, 1000);
  const model = scripted([reply({ calls: [{ name: "guess", input: { n: 5000 } }] }), reply({ text: "oops, out of range" })]);
  const out = await runAgent({ model, prompt: task(1000), tools: GUESS_TOOLS, execute: executeGuess(game) });

  const [result] = resultsIn(model.requests[1]!);
  assert.equal(result!.is_error, true);
  assert.match(String(result!.content), /not a whole number from 1 to 1000/);
  assert.equal(out.reason, "end_turn");
});

test("an unknown tool name gets an error result, not a crash", async () => {
  const model = scripted([reply({ calls: [{ name: "teleport", input: {} }] }), reply({ text: "ok" })]);
  await runAgent({ model, prompt: "go", tools: GUESS_TOOLS, execute: executeGuess(createGame(1, 10)) });
  assert.match(String(resultsIn(model.requests[1]!)[0]!.content), /unknown tool: teleport/);
});

test("max_tokens: stops, and never runs a call that may be cut off", async () => {
  const game = createGame(7, 1000);
  const truncated = reply({ calls: [{ name: "guess", input: { n: 5 } }], stop: "max_tokens" });
  const out = await runAgent({ model: scripted([truncated]), prompt: task(1000), tools: GUESS_TOOLS, execute: executeGuess(game) });
  assert.equal(out.reason, "max_tokens");
  assert.equal(game.guesses, 0);
});

test("refusal: stops without running anything", async () => {
  const game = createGame(7, 1000);
  const refused = reply({ calls: [{ name: "guess", input: { n: 5 } }], stop: "refusal" });
  const out = await runAgent({ model: scripted([refused]), prompt: task(1000), tools: GUESS_TOOLS, execute: executeGuess(game) });
  assert.equal(out.reason, "refusal");
  assert.equal(game.guesses, 0);
});

test("the turn limit is a hard stop, even when the model wants to keep going", async () => {
  const forever = Array.from({ length: 10 }, (_, i) => reply({ calls: [{ name: "guess", input: { n: i + 1 } }] }));
  const model = scripted(forever);
  const out = await runAgent({ model, prompt: task(1000), tools: GUESS_TOOLS, execute: executeGuess(createGame(7, 1000)), maxTurns: 3 });
  assert.equal(out.reason, "max_turns");
  assert.equal(model.requests.length, 3);
});

test("every request re-sends the whole conversation so far", async () => {
  const model = scripted([
    reply({ calls: [{ name: "guess", input: { n: 500 } }] }),
    reply({ calls: [{ name: "guess", input: { n: 250 } }] }),
    reply({ text: "done" }),
  ]);
  await runAgent({ model, prompt: task(1000), tools: GUESS_TOOLS, execute: executeGuess(createGame(7, 1000)) });
  assert.deepEqual(model.requests.map((r) => r.messages.length), [1, 3, 5]);
});

test("end to end: a scripted binary search plays the real game", async () => {
  // A "model" can be a little program. This one reads each tool result and halves the range.
  const game = createGame(7, 1000);
  let lo = 1;
  let hi = 1000;
  let last = 0;
  const searcher = (request: Request) => {
    const result = request.messages.length > 1 ? String(resultsIn(request)[0]!.content) : "";
    if (result.startsWith("correct")) return reply({ text: `It's ${last}.` });
    if (result.startsWith("higher")) lo = last + 1;
    if (result.startsWith("lower")) hi = last - 1;
    last = Math.floor((lo + hi) / 2);
    return reply({ calls: [{ name: "guess", input: { n: last } }] });
  };
  const out = await runAgent({ model: scripted(Array(20).fill(searcher)), prompt: task(1000), tools: GUESS_TOOLS, execute: executeGuess(game) });
  assert.equal(game.solved, true);
  assert.ok(game.guesses <= 10, `binary search needs at most 10 guesses, took ${game.guesses}`);
  assert.equal(out.reason, "end_turn");
});
