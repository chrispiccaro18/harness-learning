// Tests for stage 2's variants. No API calls.
//
// The fuzzy search is tested both ways: what it has to find, and what it
// mustn't. A search that finds more can still be worse, if what it adds is
// noise like "hang" inside "change".
import assert from "node:assert/strict";
import { test } from "node:test";
import { createDesk, findIds } from "../../envs/desk/desk.ts";
import { narrowExecute } from "../../envs/desk/tools.ts";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import { DECOYS, decoyExecute, findTools } from "./decoys.ts";
import { DESIGNS } from "./designs.ts";
import { runOne } from "./eval.ts";
import { grade, loadCases } from "./cases.ts";
import { CANNOT_ANSWER, fuzzyExecute, matchesForms, missingOf, stem, WAY_OUT_LINE, wayOutAnswer } from "./variants.ts";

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
  // A way-out call reads as a decision on the ANSWER line, with its report for a person on a line of its own.
  const report = "Tickets record only an opened date (T-0001 was opened 2026-11-02), across billing, sync, export and login.";
  const call = { type: "tool_use" as const, id: "t", name: "cannot_answer", input: { missing: report }, caller: { type: "direct" as const } };
  assert.equal(wayOutAnswer(call), `ANSWER: can't answer\nMISSING: ${report}`);
  assert.equal(missingOf(wayOutAnswer(call)), report);
  // The report names a date and every area, as good reports do, and the decision still grades as a decline.
  const slowest = loadCases().find((c) => c.id === "slowest-area");
  assert.ok(slowest && grade(slowest, wayOutAnswer(call)).ok);
});

const toolCall = (name: string, input: Record<string, unknown>) => ({ type: "tool_use" as const, id: "t", name, input, caller: { type: "direct" as const } });

test("the decoys: 37 plausible tools that run, clash with nothing, and never hand over a ticket the call didn't name", () => {
  assert.equal(DECOYS.length, 37);
  const names = DECOYS.map((d) => d.tool.name);
  assert.equal(new Set(names).size, names.length);
  for (const n of ["list_tickets", "get_ticket", "search_tickets", "find_tools"]) assert.ok(!names.includes(n), n);
  const run = decoyExecute(desk);
  for (const d of DECOYS) {
    const id = d.tool.name === "get_kb_article" ? "KB-104" : "T-0004";
    const input = Object.fromEntries(Object.keys(d.tool.input_schema.properties ?? {}).map((k) => [k, k === "id" ? id : k === "days" ? "30" : k === "plan" ? "Team" : "Acme"]));
    const out = String(run(toolCall(d.tool.name, input)));
    assert.ok(out.length > 0, d.tool.name);
    assert.deepEqual(findIds(out).filter((id) => id !== "T-0004"), [], `${d.tool.name} names a ticket it wasn't asked about`);
  }
});

test("the tool-count arms: nested sets, three ways of loading the 40, and caching in every arm", async () => {
  const names = (design: string) => (DESIGNS[design]?.tools ?? []).map((t) => ("name" in t ? t.name : ""));
  // Nested: each set is the one before plus more decoys, so the count is the only change.
  assert.deepEqual(names("tools-3"), names("narrow"));
  for (const [small, big] of [["tools-3", "tools-5"], ["tools-5", "tools-15"], ["tools-15", "tools-40"]] as const) {
    assert.deepEqual(names(big).slice(0, names(small).length), names(small), `${small} ⊂ ${big}`);
  }
  assert.deepEqual([5, 15, 40].map((n) => names(`tools-${n}`).length), [5, 15, 40]);
  // Deferred: the same 40, each with defer_loading, behind one loaded search tool.
  for (const arm of ["tools-40-find", "tools-40-bm25"]) {
    const tools = DESIGNS[arm]?.tools ?? [];
    assert.deepEqual(names(arm).slice(1), names("tools-40"), arm);
    assert.ok(!("defer_loading" in (tools[0] ?? {})), `${arm}'s search tool loads up front`);
    assert.ok(tools.slice(1).every((t) => "defer_loading" in t && t.defer_loading === true), `${arm} defers the rest`);
  }
  // Masked: the same 40 up front, and a decoy call is turned away with the tools that are on.
  assert.deepEqual(names("tools-40-masked"), names("tools-40"));
  const masked = DESIGNS["tools-40-masked"]?.execute(desk);
  assert.throws(() => masked?.(toolCall("list_agents", {})), /turned off for this task\. The tools that are on: list_tickets, get_ticket, search_tickets/);
  assert.match(String(masked?.(toolCall("get_ticket", { id: "T-0004" }))), /id: T-0004/);
  // Every tool-count arm caches, so the cost column compares like with like.
  for (const arm of ["tools-3", "tools-5", "tools-15", "tools-40", "tools-40-find", "tools-40-bm25", "tools-40-masked"]) assert.equal(DESIGNS[arm]?.cache, true, arm);
});

test("each ablation arm takes out one part of the narrow harness, and nothing else", async () => {
  const narrow = DESIGNS.narrow;
  assert.ok(narrow);
  const same = (arm: string, what: ("tools" | "system")[]) => {
    for (const w of what) assert.equal(JSON.stringify(DESIGNS[arm]?.[w]), JSON.stringify(narrow[w]), `${arm} changed its ${w}`);
  };
  // No system prompt: and the request really has none.
  same("narrow-no-system", ["tools"]);
  assert.equal(DESIGNS["narrow-no-system"]?.system, "");
  const seen = scripted([reply({ text: "ANSWER: 8" })]);
  const open = { id: "x", split: "dev" as const, tags: [], prompt: "How many?", answer: "<number>", grade: { kind: "number" as const, n: 8 } };
  await runOne({ c: open, design: "narrow-no-system", run: 1, sweep: "t", model: seen, record: false });
  assert.ok(!("system" in (seen.requests[0] ?? {})));
  // No count line: the same tickets, without the first line.
  same("narrow-no-count", ["tools", "system"]);
  const list = toolCall("list_tickets", { status: "open", kind: "bug", area: null, customer: null });
  const counted = String(narrowExecute(desk)(list));
  const uncounted = String(DESIGNS["narrow-no-count"]?.execute(desk)(list));
  assert.match(counted, /^18 tickets matching/);
  assert.equal(uncounted, counted.split("\n").slice(1).join("\n"));
  assert.equal(DESIGNS["narrow-no-count"]?.execute(desk)(toolCall("get_ticket", { id: "T-0004" })), narrowExecute(desk)(toolCall("get_ticket", { id: "T-0004" })));
  // Bare errors: what went wrong, without the hint.
  same("narrow-bare-errors", ["tools", "system"]);
  assert.throws(() => narrowExecute(desk)(toolCall("get_ticket", { id: "12" })), /IDs look like T-0042.*Did you mean T-0012\?/);
  assert.throws(() => DESIGNS["narrow-bare-errors"]?.execute(desk)(toolCall("get_ticket", { id: "12" })), /^Error: No ticket "12"\.$/);
  // Unstrict: the same schemas and descriptions, without strict.
  same("narrow-unstrict", ["system"]);
  assert.equal(JSON.stringify(DESIGNS["narrow-unstrict"]?.tools.map((t) => ({ ...t, strict: true }))), JSON.stringify(narrow.tools));
  // No thinking: the request says so.
  same("narrow-no-thinking", ["tools", "system"]);
  const quiet = scripted([reply({ text: "ANSWER: 8" })]);
  await runOne({ c: open, design: "narrow-no-thinking", run: 1, sweep: "t", model: quiet, record: false });
  assert.deepEqual(quiet.requests[0]?.thinking, { type: "disabled" });
});

test("find_tools returns tool_reference blocks for the best matches, and words when nothing matches", () => {
  const searchable = (DESIGNS["tools-40"]?.tools ?? []) as Parameters<typeof findTools>[0];
  assert.equal(findTools(searchable, "list tickets")[0], "list_tickets");
  assert.ok(findTools(searchable, "read one ticket").includes("get_ticket"));
  assert.ok(findTools(searchable, "search ticket messages for words").includes("search_tickets"));
  assert.ok(findTools(searchable, "ticket").length <= 5, "five at most");
  const run = DESIGNS["tools-40-find"]?.execute(desk);
  assert.deepEqual(run?.(toolCall("find_tools", { query: "invoices" })), [{ type: "tool_reference", tool_name: "list_invoices" }, { type: "tool_reference", tool_name: "get_invoice" }]);
  assert.match(String(run?.(toolCall("find_tools", { query: "zebra" }))), /No tools match/);
});
