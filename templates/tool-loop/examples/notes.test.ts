// The example domain's own tests. Your domain's tests would look like this:
// run the template's checks on your tools, and test your tools' behavior
// with a scripted model. No API calls.
import assert from "node:assert/strict";
import { test } from "node:test";
import type Anthropic from "@anthropic-ai/sdk";
import { reply, scripted, type Request } from "../../../kit/anthropic/fakes.ts";
import { runAgent } from "../../../kit/anthropic/loop.ts";
import { createAgent } from "../agent.ts";
import { toolProblems } from "../checks.ts";
import { execute, SYSTEM, TOOLS } from "./notes.ts";

const results = (r: Request) => r.messages.at(-1)!.content as Anthropic.ToolResultBlockParam[];
const lookup = (topic: string) => reply({ calls: [{ name: "lookup_note", input: { topic, max_chars: null } }] });
const agent = (model: ReturnType<typeof scripted>) => createAgent({ loop: runAgent, model, system: SYSTEM, tools: TOOLS, execute, maxTurns: 5 });

test("the notes tools pass the template's checks", () => {
  assert.deepEqual(toolProblems(TOOLS), []);
});

test("a known topic returns the note", async () => {
  const model = scripted([lookup("refund policy"), reply({ text: "30 days." })]);
  await agent(model)("What's the refund policy?");
  assert.match(String(results(model.requests[1]!)[0]!.content), /Full refund within 30 days/);
});

test("an unknown topic is an error that lists the topics to try", async () => {
  const model = scripted([lookup("parking"), reply({ text: "The notes don't cover parking." })]);
  await agent(model)("Where do I park?");
  const [result] = results(model.requests[1]!);
  assert.equal(result!.is_error, true);
  assert.match(String(result!.content), /No note about "parking"\. Topics: opening hours, refund policy, support email\./);
});
