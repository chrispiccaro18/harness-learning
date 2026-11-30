// Tests for stage 2's variants. No API calls.
//
// The fuzzy search is tested both ways: what it has to find, and what it
// mustn't. A search that finds more can still be worse, if what it adds is
// noise like "hang" inside "change".
import assert from "node:assert/strict";
import { test } from "node:test";
import { createDesk, findIds } from "../../envs/desk/desk.ts";
import { narrowExecute } from "../../envs/desk/tools.ts";
import { DESIGNS } from "./eval.ts";
import { CANNOT_ANSWER, fuzzyExecute, matchesForms, stem, WAY_OUT_LINE, wayOutAnswer } from "./variants.ts";

const desk = createDesk();
const search = (execute: ReturnType<typeof narrowExecute>, text: string) =>
  findIds(String(execute({ type: "tool_use", id: "t", name: "search_tickets", input: { text }, caller: { type: "direct" } })));

test("a word's forms share a stem, and short words are left alone", () => {
  for (const w of ["time", "times", "timed", "timing", "Times"]) assert.equal(stem(w), "tim", w);
  assert.equal(stem("timeout"), "timeout");
  assert.equal(stem("timeouts"), "timeout");
  assert.equal(stem("change"), stem("changes"));
  assert.equal(stem("is"), "is");
  assert.equal(stem("was"), "was");
});

test("the fuzzy search finds a word's other forms, and only whole words, in order", () => {
  // What it has to find.
  assert.ok(matchesForms("The session times out after about five minutes idle.", "timed out"));
  assert.ok(matchesForms("fail with 'request timed out' after a minute", "time-out"));
  assert.ok(matchesForms("Exporting our main workspace spins for ten minutes", "export"));
  assert.ok(matchesForms("then shows a gateway timeout.", "timeouts"));
  // What it mustn't.
  assert.ok(!matchesForms("Where do we update the billing contact? Our finance lead changed.", "hang"), "hang inside change");
  assert.ok(!matchesForms("it times out", "out time"), "the words in the wrong order");
  assert.ok(!matchesForms("We reopened it.", "open"), "part of a word");
  assert.ok(!matchesForms("a gateway timeout", "time out"), "one word isn't two");
  assert.ok(!matchesForms("anything", ""));
});

test("on the desk, one fuzzy search finds every 'times out' ticket that the literal search missed", () => {
  const open = new Set(desk.tickets.filter((t) => t.status === "open").map((t) => t.id));
  const fuzzy = search(fuzzyExecute(desk), "timed out").filter((id) => open.has(id)).sort();
  const literal = search(narrowExecute(desk), "timed out").filter((id) => open.has(id)).sort();
  assert.deepEqual(fuzzy, ["T-0004", "T-0008", "T-0011", "T-0017", "T-0030", "T-0035", "T-0040"]);
  assert.deepEqual(literal, ["T-0004", "T-0008", "T-0035", "T-0040"]);
  assert.deepEqual(search(fuzzyExecute(desk), "hang"), [], "and stops finding 'change'");
  assert.equal(search(narrowExecute(desk), "hang").length, 5, "which the literal search does");
});

test("each task variant changes one thing, and the fuzzy variant only the search", () => {
  const task = DESIGNS.task;
  const narrow = DESIGNS.narrow;
  assert.ok(task && narrow);
  const descriptions = (name: string) => (DESIGNS[name]?.tools ?? []).map((t) => ("description" in t ? t.description : ""));
  const names = (name: string) => (DESIGNS[name]?.tools ?? []).map((t) => ("name" in t ? t.name : ""));

  // task-titled: only get_ticket's description.
  assert.deepEqual(names("task-titled"), names("task"));
  assert.equal(DESIGNS["task-titled"]?.system, task.system);
  assert.equal(descriptions("task-titled")[0], descriptions("task")[0]);
  assert.notEqual(descriptions("task-titled")[1], descriptions("task")[1]);
  assert.match(descriptions("task-titled")[1] ?? "", /title/);

  // task-limits: only count_tickets' description.
  assert.deepEqual(names("task-limits"), names("task"));
  assert.equal(DESIGNS["task-limits"]?.system, task.system);
  assert.notEqual(descriptions("task-limits")[0], descriptions("task")[0]);
  assert.doesNotMatch(descriptions("task-limits")[0] ?? "", /which has the most/);
  assert.equal(descriptions("task-limits")[1], descriptions("task")[1]);

  // task-schema: only the system prompt.
  assert.deepEqual(descriptions("task-schema"), descriptions("task"));
  assert.notEqual(DESIGNS["task-schema"]?.system, task.system);
  assert.ok(DESIGNS["task-schema"]?.system.startsWith(task.system));

  // task-groups: the same descriptions and prompt, and one more way to group.
  assert.deepEqual(descriptions("task-groups"), descriptions("task"));
  assert.equal(DESIGNS["task-groups"]?.system, task.system);
  const groupBy = (name: string) => JSON.stringify((DESIGNS[name]?.tools[0] as { input_schema: { properties: { group_by: unknown } } }).input_schema.properties.group_by);
  assert.match(groupBy("task-groups"), /"title"/);
  assert.doesNotMatch(groupBy("task"), /"title"/);

  // The terse and bare arms: the same tools, schemas and prompt, with only the descriptions cut.
  const schemas = (name: string) => JSON.stringify((DESIGNS[name]?.tools ?? []).map((t) => ("input_schema" in t ? t.input_schema : null)));
  for (const [arm, base] of [["narrow-terse", "narrow"], ["narrow-bare", "narrow"], ["task-terse", "task"]] as const) {
    assert.deepEqual(names(arm), names(base), arm);
    assert.equal(schemas(arm), schemas(base), `${arm} keeps the schemas`);
    assert.equal(DESIGNS[arm]?.system, DESIGNS[base]?.system, arm);
  }
  assert.ok(descriptions("narrow-terse").every((d) => (d ?? "").length > 0 && (d ?? "").length <= 20));
  assert.ok((DESIGNS["narrow-bare"]?.tools ?? []).every((t) => !("description" in t)), "bare means no description at all");
  assert.doesNotMatch(descriptions("task-terse")[0] ?? "", /which has the most/);

  // fuzzy: the same tools by name and the same prompt, with a different search description.
  assert.deepEqual(names("fuzzy"), names("narrow"));
  assert.equal(DESIGNS.fuzzy?.system, narrow.system);
  assert.deepEqual(descriptions("fuzzy").slice(0, 2), descriptions("narrow").slice(0, 2));
  assert.notEqual(descriptions("fuzzy")[2], descriptions("narrow")[2]);
  // Its examples mustn't hand over an answer: no eval case turns on these words.
  assert.doesNotMatch(descriptions("fuzzy")[2] ?? "", /time|charg|okta|row/i);
});

test("each way-out arm adds one thing: a line in the system prompt, or a tool that ends the run, with the same words", () => {
  const tools = (name: string) => JSON.stringify(DESIGNS[name]?.tools);
  for (const base of ["narrow", "task"]) {
    const prompt = DESIGNS[`${base}-out-prompt`];
    const tool = DESIGNS[`${base}-out-tool`];
    assert.ok(prompt && tool && DESIGNS[base]);
    // The prompt arm: the same tools, and the system prompt with one sentence added.
    assert.equal(tools(`${base}-out-prompt`), tools(base));
    assert.equal(prompt.system, `${DESIGNS[base]?.system} ${WAY_OUT_LINE}`);
    // The tool arm: the same prompt, and the same tools plus cannot_answer at the end.
    assert.equal(tool.system, DESIGNS[base]?.system);
    assert.equal(tools(`${base}-out-tool`), JSON.stringify([...(DESIGNS[base]?.tools ?? []), CANNOT_ANSWER]));
    assert.equal(prompt.stopWhen, undefined);
    assert.ok(tool.stopWhen);
  }
  // Both channels carry the same guidance: when to use it, and when not to.
  for (const words of ["can't answer the question as it was asked", "Don't answer a different question in its place", "do the work instead"]) {
    assert.ok(WAY_OUT_LINE.includes(words) && (CANNOT_ANSWER.description ?? "").includes(words), words);
  }
  // A way-out call reads as an ANSWER line the cannot grader accepts.
  const call = { type: "tool_use" as const, id: "t", name: "cannot_answer", input: { missing: "tickets have no due date" }, caller: { type: "direct" as const } };
  assert.equal(wayOutAnswer(call), "ANSWER: can't answer: tickets have no due date");
});
