// Offline tests for lesson 08's eval grader, ablation arms, and sweep runner.
// Uses scripted fake models only — never hits Ollama or the Anthropic API.
import assert from "node:assert/strict";
import { test } from "node:test";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import { buildArm, type EvalCase, gradeCase, runEvalSweep } from "./d-evals.ts";

test("gradeCase grades ids, numbers, text, and cannot answers from the ANSWER line", () => {
  const idsCase: EvalCase = {
    id: "t1",
    split: "dev",
    tags: ["filter"],
    prompt: "",
    answer: "",
    grade: { kind: "ids", ids: ["T-0003", "T-0021"] },
  };
  assert.equal(gradeCase(idsCase, "Found them.\nANSWER: T-0021 T-0003"), true);
  assert.equal(gradeCase(idsCase, "ANSWER: T-0003"), false);

  const numCase: EvalCase = {
    id: "t2",
    split: "dev",
    tags: ["count"],
    prompt: "",
    answer: "",
    grade: { kind: "number", n: 8 },
  };
  assert.equal(gradeCase(numCase, "ANSWER: 8"), true);
  assert.equal(gradeCase(numCase, "ANSWER: 7"), false);

  const textCase: EvalCase = {
    id: "t3",
    split: "dev",
    tags: ["lookup"],
    prompt: "",
    answer: "",
    grade: { kind: "text", all: ["open", "Acme Corp"], none: ["closed"] },
  };
  assert.equal(gradeCase(textCase, "ANSWER: open, Acme Corp"), true);
  assert.equal(gradeCase(textCase, "ANSWER: closed, Acme Corp"), false);
  // Also handles whitespace-collapsed single-line replies from `textOf()`.
  assert.equal(gradeCase(textCase, "Checked T-0012. ANSWER: open, Acme Corp"), true);
});

test("ablation arms change only the intended part of the harness", () => {
  const base = buildArm("narrow");
  const noDesc = buildArm("no-desc");
  const noSystem = buildArm("no-system");
  const noThinking = buildArm("no-thinking");

  assert.ok(base.tools.every((t) => (t.description ?? "").length > 0));
  assert.ok(noDesc.tools.every((t) => t.description === ""));
  assert.equal(noSystem.system, undefined);
  assert.ok(base.system && base.system.length > 0);
  const prepared = noThinking.prepare?.({ model: "fake", max_tokens: 100, messages: [] });
  assert.deepEqual(prepared?.thinking, { type: "disabled" });
});

test("runEvalSweep runs interleaved arms against a scripted model offline", async () => {
  const testCase: EvalCase = {
    id: "open-billing",
    split: "dev",
    tags: ["count"],
    prompt: "How many?",
    answer: "<number>",
    grade: { kind: "number", n: 8 },
  };
  const model = scripted([reply({ text: "ANSWER: 8" }), reply({ text: "ANSWER: 7" })]);
  const res = await runEvalSweep({
    model,
    modelName: "fake",
    cases: [testCase],
    arms: ["narrow", "no-desc"],
    runs: 1,
    record: false,
    quiet: true,
  });
  assert.equal(res.byArm[0]?.passed, 1);
  assert.equal(res.byArm[1]?.passed, 0);
});
