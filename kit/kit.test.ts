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
import { recording, reply, replay, ReplayError, scripted } from "./anthropic/fakes.ts";
import { allow, compileBeforeRules, deny, renderRules, type RuleSpec, runGated } from "./anthropic/gated.ts";
import { runAgent } from "./anthropic/loop.ts";
import {
  assertCanDelegate,
  assertToolsStableAcrossSession,
  cannotAnswerTool,
  DelegationDepthError,
  runSubagent,
} from "./anthropic/subagent.ts";
import { cost } from "./anthropic/usage.ts";
import { appendTrace, readTrace } from "./anthropic/trace.ts";
import { firstDifference } from "./diff.ts";
import {
  checkProposal,
  contractProblems,
  detectScopeCollisions,
  type Glossary,
  lookupScoped,
  resolveScoped,
} from "./glossary.ts";
import { appendJsonl, readJsonl } from "./jsonl.ts";

const KIT = fileURLToPath(new URL(".", import.meta.url));

test("neutral kit files import no provider SDK and nothing provider-specific", () => {
  const neutral = readdirSync(KIT).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
  assert.ok(neutral.length > 0);
  for (const file of neutral) {
    const src = readFileSync(join(KIT, file), "utf8");
    assert.doesNotMatch(src, /from "@anthropic-ai\//, `${file} imports the Anthropic SDK`);
    assert.doesNotMatch(src, /from "\.\/anthropic\//, `${file} imports from kit/anthropic/`);
    assert.doesNotMatch(src, /from "\.\/ollama\//, `${file} imports from kit/ollama/`);
  }
});

test("nothing in the kit imports a domain, a lesson, an experiment or a template", () => {
  const files = readdirSync(KIT, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts"));
  for (const file of files) {
    const src = readFileSync(join(KIT, file), "utf8");
    assert.doesNotMatch(src, /from "(\.\.\/)+(envs|lessons|experiments|templates|field)\//, `${file} imports from outside the kit`);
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

test("recording gives every call its run's trace_id, a seq, and the API's request ID", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kit-test-"));
  try {
    const file = join(dir, "2026-11-29-run.jsonl");
    // The SDK attaches the request ID as a non-enumerable property, like this.
    const withId = Object.defineProperty(reply({ text: "two" }), "_request_id", { value: "req_123", enumerable: false });
    const model = recording(scripted([reply({ text: "one" }), withId]), file, { env: { kind: "test" } });
    const request = { model: "fake", max_tokens: 1, messages: [{ role: "user" as const, content: "a" }] };
    await model(request);
    await model(request);
    const [first, second] = readTrace(file);
    assert.equal(first?.trace_id, "2026-11-29-run");
    assert.equal(second?.trace_id, "2026-11-29-run");
    assert.deepEqual([first?.seq, second?.seq], [1, 2]);
    assert.equal(first?.request_id, undefined, "a fake reply has no request ID, so none is written");
    assert.equal(second?.request_id, "req_123");
    assert.deepEqual(second?.env, { kind: "test" });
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

test("a tool can return content blocks, which go back as its result unchanged", async () => {
  const model = scripted([reply({ calls: [{ name: "find_tools", input: { query: "weather" } }] }), reply({ text: "done" })]);
  await runAgent({ model, prompt: "?", tools: [], execute: () => [{ type: "tool_reference", tool_name: "get_weather" }] });
  const result = (model.requests[1]?.messages.at(-1)?.content as { content: unknown }[])[0];
  assert.deepEqual(result?.content, [{ type: "tool_reference", tool_name: "get_weather" }]);
});

test("cost prices cache reads per model, Haiku's long-prompt tier, and compaction's own call", () => {
  const u = (input: number, output = 0, write = 0, read = 0) => ({
    input_tokens: input,
    output_tokens: output,
    cache_creation_input_tokens: write,
    cache_read_input_tokens: read,
  });
  const close = (a: number | undefined, b: number) => assert.ok(a !== undefined && Math.abs(a - b) < 1e-12, `${a} != ${b}`);
  close(cost(u(100_000), "claude-haiku-5-5"), 0.01); // exactly 100K is still the base tier
  close(cost(u(100_001), "claude-haiku-5-5"), (100_001 * 0.5) / 1e6);
  close(cost(u(0, 0, 0, 1_000_000), "claude-sonnet-5-5"), 0.1); // reads are 0.05x on Sonnet 5.5, not 0.1x
  // Over 100K prompt tokens, the whole Haiku request moves to the higher tier, cached tokens included.
  close(cost(u(1_000, 1_000, 0, 100_000), "claude-haiku-5-5"), (1_000 * 0.5 + 100_000 * 0.05 + 1_000 * 2.5) / 1e6);
  const compacted = { ...u(1_000), iterations: [{ type: "compaction", ...u(50_000, 2_000) }, { type: "message", ...u(1_000) }] };
  close(cost(compacted, "claude-haiku-5-5"), (1_000 * 0.1 + 50_000 * 0.1 + 2_000 * 0.5) / 1e6);
  assert.equal(cost(u(1), "fake"), undefined);
});

test("history continues a conversation: the prompt is appended, and the outcome holds both", async () => {
  const model = scripted([reply({ text: "first" }), reply({ text: "second" })]);
  const one = await runAgent({ model, prompt: "a", tools: [], execute: () => "" });
  const two = await runAgent({ model, prompt: "b", history: one.messages, tools: [], execute: () => "" });
  assert.deepEqual(
    model.requests[1]!.messages.map((m) => m.role),
    ["user", "assistant", "user"],
  );
  assert.equal(two.messages.length, 4);
});

test("recording with redactImages replaces inline base64 images in traces without mutating live requests", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kit-redact-"));
  const file = join(dir, "vision.jsonl");
  const rawBase64 = Buffer.from("fake-png-bytes").toString("base64");
  const inner = scripted([reply({ text: "ok" })]);
  const model = recording(inner, file, { redactImages: true });

  await model({
    model: "fake",
    max_tokens: 16,
    messages: [
      {
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: "image/png", data: rawBase64 } },
          {
            type: "tool_result",
            tool_use_id: "t1",
            content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: rawBase64 } }],
          },
        ],
      },
    ],
  });

  // Live request sent to the underlying model still has raw base64 intact.
  const sentBlocks = inner.requests[0]!.messages[0]!.content as Array<{ source?: { data: string } }>;
  assert.equal(sentBlocks[0]?.source?.data, rawBase64);

  // Recorded trace has sha256/bytes placeholders for both top-level and nested tool_result images.
  const [rec] = readTrace(file);
  const recBlocks = rec!.request.messages[0]!.content as Array<{
    source?: { data: string };
    content?: Array<{ source?: { data: string } }>;
  }>;
  assert.match(recBlocks[0]?.source?.data ?? "", /^<redacted:sha256=[0-9a-f]{12},bytes=\d+>$/);
  assert.match(recBlocks[1]?.content?.[0]?.source?.data ?? "", /^<redacted:sha256=[0-9a-f]{12},bytes=\d+>$/);
});

test("scoped glossary lets local aliases shadow global ones with explicit collision metadata while pinning canonical enums", () => {
  type F = "area" | "kind";
  const values: Record<F, readonly string[]> = {
    area: ["billing", "export", "sync"],
    kind: ["bug", "question"],
  };
  const globalG: Glossary<F> = {
    version: 1,
    scope: "global",
    terms: [
      { say: ["Juniper"], means: { area: "export" } },
      { say: ["board pack"], means: { area: "export" }, note: "Default CSV export." },
    ],
  };
  const localG: Glossary<F> = {
    version: 1,
    scope: "customer:acme",
    terms: [{ say: ["board pack"], means: { area: "billing" }, note: "Acme's monthly invoice PDF." }],
  };

  assert.deepEqual(contractProblems(globalG, values), []);
  assert.equal(detectScopeCollisions(globalG, localG).length, 1);

  const hits = lookupScoped(globalG, localG, "our board pack broke");
  assert.equal(hits[0]?.scope, "local");
  assert.equal(hits[0]?.term.means?.area, "billing");
  assert.equal(hits[0]?.shadowsGlobal?.[0]?.means?.area, "export");

  const resolved = resolveScoped(globalG, localG, values, "area", "board pack");
  assert.deepEqual(resolved, { value: "billing", scope: "local", shadowsGlobal: ["export"] });

  // Canonical enum values always win over any scope
  assert.deepEqual(resolveScoped(globalG, localG, values, "area", "export"), {
    value: "export",
    scope: "canonical",
  });

  // Proposal gate blocks conflicting overwrites and canonical hijacks
  const hijack = checkProposal(localG, { say: ["export"], means: { area: "billing" } }, values);
  assert.equal(hijack.ok, false);
  const conflict = checkProposal(globalG, { say: ["Juniper"], means: { area: "billing" } }, values);
  assert.equal(conflict.ok, false);
  const clean = checkProposal(localG, { say: ["sync engine"], means: { area: "sync" } }, values);
  assert.equal(clean.ok, true);
});

test("runGated defaults to afterDeny: skip and pairs RuleSpec prose with code gates", async () => {
  const ran: string[] = [];
  const rules: RuleSpec<{ cap: number }>[] = [
    {
      id: "credit-cap",
      incidentId: "INC-01",
      prose: "Credits over $200 require manager approval.",
      gate: ({ cap }) => (call) => {
        if (call.name !== "issue_credit") return allow;
        const amt = Number((call.input as { amount?: number }).amount ?? 0);
        return amt <= cap ? allow : deny(`Denied: $${amt} exceeds $${cap} cap.`);
      },
    },
  ];
  assert.match(renderRules(rules), /1\. Credits over \$200/);

  const model = scripted([
    reply({
      calls: [
        { name: "issue_credit", input: { amount: 500 } },
        { name: "send_reply", input: { body: "Issued $500!" } },
      ],
    }),
    reply({ text: "Escalated instead." }),
  ]);

  const out = await runGated({
    model,
    prompt: "Credit $500 and reply",
    tools: [],
    execute: (c) => {
      ran.push(c.name);
      return "ok";
    },
    before: compileBeforeRules(rules, { cap: 200 }),
  });

  assert.equal(out.denials, 1);
  assert.deepEqual(ran, []); // send_reply was skipped after issue_credit was denied
});

test("cannotAnswerTool takes a caller's wording, and keeps the name and fields runSubagent reads", () => {
  const plain = cannotAnswerTool();
  const own = cannotAnswerTool({ description: "Decline here.", reason: "Why.", missing: "What." });
  assert.equal(own.description, "Decline here.");
  assert.notEqual(plain.description, own.description);
  for (const tool of [plain, own]) {
    assert.equal(tool.name, "cannot_answer");
    assert.deepEqual(tool.input_schema.required, ["reason", "missing"]);
    assert.equal(tool.strict, true);
  }
  assert.deepEqual(
    (own.input_schema.properties as Record<string, { description: string }>).reason?.description,
    "Why.",
  );
});

test("runSubagent enforces maxDepth, captures cannot_answer, and checks tool stability", async () => {
  assert.throws(() => assertCanDelegate(1, 1), DelegationDepthError);

  const model = scripted([
    reply({ calls: [{ name: "cannot_answer", input: { reason: "No legal redline access", missing: "SOC2 addendum" } }] }),
  ]);
  const res = await runSubagent({
    role: "sales-handoff",
    depth: 1,
    maxDepth: 1,
    model,
    prompt: "Redline their custom SOC2",
    tools: [cannotAnswerTool()],
    execute: () => "ok",
    record: false,
  });
  assert.equal(res.reason, "cannot_answer");
  assert.deepEqual(res.cannotAnswer, { reason: "No legal redline access", missing: "SOC2 addendum" });

  assert.equal(
    assertToolsStableAcrossSession([
      { model: "fake", max_tokens: 1, tools: [cannotAnswerTool()], messages: [] },
      { model: "fake", max_tokens: 1, tools: [], messages: [] },
    ]).stable,
    false,
  );
});
