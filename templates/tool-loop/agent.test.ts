// Tests for the template's core: agent.ts, caching.ts and checks.ts.
//
//   node --test templates/tool-loop/
//
// No API calls: a scripted model stands in (lesson 03). The tests use their
// own fixture tool, not examples/, so a fork can delete the examples and
// keep these.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type Anthropic from "@anthropic-ai/sdk";
import { reply, scripted, type Request } from "../../kit/anthropic/fakes.ts";
import { type Execute, type Outcome, runAgent } from "../../kit/anthropic/loop.ts";
import { type AgentConfig, createAgent } from "./agent.ts";
import { withCaching } from "./caching.ts";
import { toolProblems } from "./checks.ts";

const ECHO: Anthropic.Tool = {
  name: "echo",
  description: "Repeat the text back. A fixture for the template's own tests.",
  input_schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false },
  strict: true,
};
const echo: Execute = (call) => {
  const { text } = call.input as { text: string };
  if (!text) throw new Error("text is empty. Send something to echo.");
  return text;
};
const say = (text: string) => reply({ calls: [{ name: "echo", input: { text } }] });
const config = (model: AgentConfig["model"], extra: Partial<AgentConfig> = {}): AgentConfig => ({
  loop: runAgent,
  model,
  system: "You echo things.",
  tools: [ECHO],
  execute: echo,
  maxTurns: 5,
  ...extra,
});
const results = (r: Request) => r.messages.at(-1)!.content as Anthropic.ToolResultBlockParam[];

// ── the core's own rule ─────────────────────────────────────────────────────

test("the core files import only types, so nothing concrete is built in", () => {
  for (const file of ["agent.ts", "caching.ts", "checks.ts"]) {
    const src = readFileSync(new URL(file, import.meta.url), "utf8");
    for (const line of src.split("\n").filter((l) => l.startsWith("import "))) {
      assert.match(line, /^import type /, `${file} has a runtime import: ${line}`);
    }
  }
});

// ── createAgent ─────────────────────────────────────────────────────────────

test("createAgent hands everything to the loop it's given, plus the prompt and history", async () => {
  let got: unknown;
  const loop = (async (opts: unknown) => {
    got = opts;
    return { reason: "end_turn", turns: 1, messages: [] } satisfies Outcome;
  }) as AgentConfig["loop"];
  const model = scripted([]);
  const history: Anthropic.MessageParam[] = [{ role: "user", content: "earlier" }];
  await createAgent(config(model, { loop }))("now", history);
  assert.deepEqual(got, { model, system: "You echo things.", tools: [ECHO], execute: echo, maxTurns: 5, prompt: "now", history });
});

test("with the kit's loop: runs the tool the model asks for, then stops when it answers", async () => {
  const model = scripted([say("hi"), reply({ text: "It said hi." })]);
  const outcome = await createAgent(config(model))("Echo hi");
  assert.deepEqual([outcome.reason, outcome.turns], ["end_turn", 2]);
  assert.equal(results(model.requests[1]!)[0]!.content, "hi");
});

test("a tool that throws becomes an error result, and the run carries on", async () => {
  const model = scripted([say(""), reply({ text: "Nothing to echo." })]);
  const outcome = await createAgent(config(model))("Echo nothing");
  assert.equal(results(model.requests[1]!)[0]!.is_error, true);
  assert.equal(outcome.reason, "end_turn");
});

test("stops at the turn limit", async () => {
  const model = scripted([say("a"), say("b"), say("c")]);
  const outcome = await createAgent(config(model, { maxTurns: 3 }))("Loop");
  assert.deepEqual([outcome.reason, outcome.turns], ["max_turns", 3]);
});

test("stopWhen ends the run on an output-channel tool without running it", async () => {
  const model = scripted([reply({ calls: [{ name: "final_answer", input: { answer: "done" } }] })]);
  const outcome = await createAgent(
    config(model, {
      execute: () => assert.fail("final_answer must never run"),
      stopWhen: (r) => (r.content.some((b) => b.type === "tool_use" && b.name === "final_answer") ? "final_answer" : undefined),
    }),
  )("Finish");
  assert.equal(outcome.reason, "final_answer");
});

test("history continues a conversation", async () => {
  const model = scripted([reply({ text: "Hi." }), reply({ text: "Still here." })]);
  const ask = createAgent(config(model));
  const first = await ask("Hello");
  await ask("Are you there?", first.messages);
  assert.deepEqual(model.requests[1]!.messages.map((m) => m.role), ["user", "assistant", "user"]);
});

// ── withCaching ─────────────────────────────────────────────────────────────

test("withCaching marks every request, and the prefix never changes (lesson 05b)", async () => {
  const model = scripted([say("a"), say("b"), reply({ text: "Done." })]);
  await createAgent(config(withCaching(model)))("Echo a, then b");
  const prefix = (r: Request) => JSON.stringify({ tools: r.tools, system: r.system });
  for (const r of model.requests) {
    assert.equal(prefix(r), prefix(model.requests[0]!), "the tools and system prompt must be byte-identical on every request");
    assert.deepEqual(r.cache_control, { type: "ephemeral" });
    assert.deepEqual((r.system as Anthropic.TextBlockParam[])[0]!.cache_control, { type: "ephemeral" });
  }
  for (let i = 1; i < model.requests.length; i++) {
    const [before, now] = [model.requests[i - 1]!.messages, model.requests[i]!.messages];
    assert.deepEqual(now.slice(0, before.length), before, "history only grows: editing it breaks the cache and thinking blocks");
  }
});

// ── toolProblems ────────────────────────────────────────────────────────────

test("toolProblems passes a good tool and names everything wrong with a bad one", () => {
  assert.deepEqual(toolProblems([ECHO, { type: "bash_20250124", name: "bash" }]), []);
  const bad: Anthropic.Tool = {
    name: "echo",
    description: "Echo.",
    input_schema: { type: "object", properties: { text: { type: "string" }, loud: { type: "boolean" } }, required: ["text"] },
    strict: true,
  };
  assert.deepEqual(toolProblems([ECHO, bad]), [
    "echo: two tools have this name",
    "echo: describe what it does and when to use it (04)",
    "echo: make loud required and nullable instead of optional (04e)",
    "echo: strict tools need additionalProperties: false",
  ]);
});
