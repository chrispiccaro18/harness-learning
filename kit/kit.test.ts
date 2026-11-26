// The kit's own tests. No API calls.
//
// The first two tests enforce the kit's boundaries. Files at the top of kit/
// are provider-neutral and must never import the SDK or anything under
// kit/anthropic/. Provider-specific code lives under kit/<provider>/. And
// nothing in the kit imports a domain (envs/) or anything built on the kit:
// dependencies point into the kit, never out of it.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { reply, replay, ReplayError, scripted } from "./anthropic/fakes.ts";
import { runAgent } from "./anthropic/loop.ts";
import { appendTrace } from "./anthropic/trace.ts";
import { firstDifference } from "./diff.ts";
import { appendJsonl, readJsonl } from "./jsonl.ts";

const KIT = fileURLToPath(new URL(".", import.meta.url));

test("neutral kit files import no provider SDK and nothing provider-specific", () => {
  const neutral = readdirSync(KIT).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
  assert.ok(neutral.length > 0);
  for (const file of neutral) {
    const src = readFileSync(join(KIT, file), "utf8");
    assert.doesNotMatch(src, /from "@anthropic-ai\//, `${file} imports the Anthropic SDK`);
    assert.doesNotMatch(src, /from "\.\/anthropic\//, `${file} imports from kit/anthropic/`);
  }
});

test("nothing in the kit imports a domain, a lesson, an experiment or a template", () => {
  const files = readdirSync(KIT, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts"));
  for (const file of files) {
    const src = readFileSync(join(KIT, file), "utf8");
    assert.doesNotMatch(src, /from "(\.\.\/)+(envs|lessons|experiments|templates|capstones)\//, `${file} imports from outside the kit`);
  }
});

test("firstDifference ignores key order and names the first differing path", () => {
  assert.equal(firstDifference({ a: 1, b: [1, 2] }, { b: [1, 2], a: 1 }), null);
  assert.deepEqual(firstDifference({ a: { b: [1, 2] } }, { a: { b: [1, 3] } }), {
    path: "request.a.b[1]",
    recorded: "2",
    now: "3",
  });
  assert.equal(firstDifference({ a: 1 }, { a: 1, extra: true })?.recorded, "(missing)");
});

test("jsonl appends one value per line and reads them back", () => {
  const dir = mkdtempSync(join(tmpdir(), "kit-test-"));
  try {
    const file = join(dir, "nested", "x.jsonl"); // the folder is created on first append
    appendJsonl(file, { n: 1 });
    appendJsonl(file, { n: 2 });
    assert.deepEqual(readJsonl(file), [{ n: 1 }, { n: 2 }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("scripted says so when the harness makes more calls than were scripted", async () => {
  const model = scripted([reply({ text: "one" })]);
  await model({ model: "fake", max_tokens: 1, messages: [{ role: "user", content: "a" }] });
  await assert.rejects(
    model({ model: "fake", max_tokens: 1, messages: [{ role: "user", content: "b" }] }),
    /script exhausted: the harness made call #2, only 1 scripted/,
  );
});

test("replay answers a matching request and throws ReplayError at the first difference", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kit-test-"));
  try {
    const file = join(dir, "trace.jsonl");
    const request = { model: "fake", max_tokens: 10, messages: [{ role: "user" as const, content: "hi" }] };
    appendTrace(file, { ts: "t", ms: 0, request, response: reply({ text: "hello" }) });

    const ok = await replay(file)(structuredClone(request));
    assert.equal(ok.content[0]?.type, "text");

    await assert.rejects(replay(file)({ ...request, max_tokens: 11 }), (err) => {
      assert.ok(err instanceof ReplayError);
      assert.match(err.message, /diverged on call #1 at request\.max_tokens/);
      return true;
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stopWhen ends the run on the response it matches, before that turn's tools run", async () => {
  const ran: string[] = [];
  const model = scripted([
    reply({ calls: [{ name: "look", input: {} }] }),
    reply({ calls: [{ name: "final_answer", input: { answer: "42" } }] }),
  ]);
  const outcome = await runAgent({
    model,
    prompt: "?",
    tools: [],
    execute: (call) => {
      ran.push(call.name);
      return "ok";
    },
    stopWhen: (r) => (r.content.some((b) => b.type === "tool_use" && b.name === "final_answer") ? "final_answer" : undefined),
  });
  assert.deepEqual([outcome.reason, outcome.turns, ran], ["final_answer", 2, ["look"]]);
});
