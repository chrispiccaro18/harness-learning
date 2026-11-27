// Tests for this lesson's glossary and tools. No API calls.
//
// The first test is the contract between the glossary and the data. If either
// side changes in a way that makes the glossary lie, it fails here, before a
// model is ever told something false.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createDesk } from "../../envs/desk/desk.ts";
import { COUNT_TICKETS, LIST_TICKETS, narrowExecute } from "../../envs/desk/tools.ts";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import { runAgent } from "../../kit/anthropic/loop.ts";
import { contractProblems, type Glossary, loadGlossary, lookup, renderGlossary, resolve, withFiller } from "./glossary.ts";
import { createMemory, MemoryError } from "./memory.ts";
import { threaded } from "./threads.ts";
import { baseSystem, fromLine, questions, type Structured } from "./questions.ts";
import { forgivingExecute, lookupResult } from "./tools.ts";

const desk = createDesk();
const g = loadGlossary();

test("the glossary only says things that are true of the data", () => {
  assert.deepEqual(contractProblems(g, desk), []);
});

test("the contract catches a renamed value, a wording no ticket uses, and a word listed twice", () => {
  const broken: Glossary = {
    version: 0,
    terms: [
      { say: ["Relay"], means: { area: "syncing" } },
      { say: ["slow"], search: ["took too long"] },
      { say: ["relay"], means: { area: "sync" } },
    ],
  };
  assert.deepEqual(contractProblems(broken, desk), [
    '"Relay" means area = syncing, which the data never stores',
    '"slow" searches for "took too long", which no ticket contains',
    '"relay" is in more than one entry',
  ]);
});

test("lookup matches whole words, exact matches first", () => {
  assert.deepEqual(lookup(g, "juniper")[0]?.means, { area: "export" });
  assert.deepEqual(
    lookup(g, "tickets about signing in that are unresolved").map((t) => t.means),
    [{ area: "login" }, { status: "open" }],
  );
  assert.deepEqual(lookup(g, "abandoned"), [], '"done" is in the glossary, but not as a word in "abandoned"');
  assert.match(lookupResult(g, "Zephyr"), /^No glossary entry matches "Zephyr"\. The data's own values are status: open, closed; /);
});

test("resolve reads a word as the value the data stores, or gives up", () => {
  assert.equal(resolve(g, "area", "Halcyon"), "login");
  assert.equal(resolve(g, "area", "export"), "export");
  assert.equal(resolve(g, "customer", "AC-7731"), "Etna Foods");
  assert.equal(resolve(g, "customer", "dunmore"), "Dunmore & Sons");
  assert.equal(resolve(g, "area", "Zephyr"), undefined);
  assert.equal(resolve(g, "status", "Juniper"), undefined, "Juniper means an area, not a status");
});

test("the forgiving tools say how they read each word", () => {
  const run = forgivingExecute(desk, g);
  const call = (name: string, input: Record<string, string | null>) =>
    run({ type: "tool_use", id: "x", name, input, caller: { type: "direct" } });
  const listed = call("list_tickets", { status: "unresolved", kind: null, area: "Juniper", customer: null });
  assert.match(listed, /^\(read status "unresolved" as open\)\n\(read area "Juniper" as export\)\n6 tickets matching status=open, area=export:/);
  assert.match(call("list_tickets", { status: null, kind: null, area: null, customer: "AC-7731" }), /read customer "AC-7731" as Etna Foods/);
  assert.throws(() => call("count_tickets", { group_by: "customer", status: null, kind: null, area: "Zephyr" }), /Can't tell what area "Zephyr" means\. area is one of: billing, sync, export, login\./);

  const searched = call("search_tickets", { text: "timing out" });
  assert.match(searched, /^\(searched for "timed out" or "timeout" or "times out", the ways ticket text words "timing out"\)\n/);
  assert.equal(searched.match(/T-\d{4}/g)?.length, desk.timeoutIds.size);
  assert.match(call("search_tickets", { text: "Juniper" }), /means area = export: filter on that/);
});

test("every question has one right answer, and the grader reads only the ANSWER line", () => {
  const qs = questions(desk, g); // throws if the Ledger question has two top customers
  assert.equal(qs.account!.check("Etna Foods has 4 open tickets.\nANSWER: Etna Foods, 4").ok, true);
  assert.equal(qs.account!.check("Etna Foods, 4").ok, false, "no ANSWER line");
  assert.equal(qs.juniper!.check("ANSWER: 0").ok, false);
  assert.equal(qs.timeouts!.check("ANSWER: T-0004 T-0008 T-0011 T-0017 T-0030 T-0035 T-0040").ok, true);
});

test("a structured answer can be right, wrong, or say it didn't know", () => {
  const qs = questions(desk, g);
  const said = (fields: Partial<Structured>): Structured => ({ customer: null, count: null, ticket_ids: [], assumptions: [], ...fields });
  assert.equal(qs.juniper!.grade(said({ count: 6 })), "right");
  assert.equal(qs.juniper!.grade(said({ count: 0 })), "wrong");
  assert.equal(qs.juniper!.grade(said({})), "unknown");
  assert.equal(qs.account!.grade(said({ customer: "Etna Foods", count: 4 })), "right");
  assert.equal(qs.account!.grade(said({ customer: "Bluefin", count: 4 })), "wrong");
  assert.equal(qs.account!.grade(said({ count: 4 })), "unknown", "the right count for an unnamed customer isn't an answer");
});

test("an ANSWER line parses into the same shape, hedges and all", () => {
  assert.deepEqual(fromLine("…\nANSWER: Etna Foods, 4"), { customer: "Etna Foods", count: 4, ticket_ids: [], assumptions: [] });
  assert.equal(fromLine("ANSWER: AC-7731 is unknown")?.count, null, "digits in a code aren't a count");
  // The hedge from a's Ledger runs: the regex finds the guess and can't see the "if".
  const hedge = fromLine("ANSWER: No Ledger tickets exist; if you meant billing, it's Acme Corp (5 tickets).");
  assert.equal(questions(desk, g).ledger!.grade(hedge!), "right");
  assert.equal(fromLine("no answer line here"), undefined);
});

test("filler makes the glossary bigger without changing what it means", () => {
  const big = withFiller(g, 300);
  assert.equal(big.terms.length, g.terms.length + 300);
  assert.deepEqual(contractProblems(big, desk), []);
  assert.equal(resolve(big, "customer", "AC-7731"), "Etna Foods");
  assert.ok(renderGlossary(big).length > 10 * renderGlossary(g).length);
});


// The cheapest place to catch a cache invalidator is here, with no API call:
// every request the loop sends must start with the same bytes. b-caching.ts's
// `stamped` and `shuffled` variants would fail this test.
test("the loop sends the same tools and system prompt on every turn, so the prefix can be cached", async () => {
  const model = scripted([
    reply({ calls: [{ name: "count_tickets", input: { group_by: "customer", status: "open", kind: null, area: "billing" } }] }),
    reply({ calls: [{ name: "list_tickets", input: { status: "open", kind: null, area: "billing", customer: "Acme" } }] }),
    reply({ text: "ANSWER: Acme Corp" }),
  ]);
  await runAgent({
    model,
    prompt: "Which customer has the most open billing tickets?",
    system: `${baseSystem(desk)}\n\n${renderGlossary(g)}`,
    tools: [LIST_TICKETS, COUNT_TICKETS],
    execute: narrowExecute(desk),
  });
  const prefix = (i: number) => JSON.stringify({ tools: model.requests[i]!.tools, system: model.requests[i]!.system });
  assert.equal(model.requests.length, 3);
  for (let i = 1; i < model.requests.length; i++) assert.equal(prefix(i), prefix(0), `request ${i + 1} changed the prefix`);
  // And the history only grows: each request's messages start with the last one's.
  for (let i = 1; i < model.requests.length; i++) {
    const [before, now] = [model.requests[i - 1]!.messages, model.requests[i]!.messages];
    assert.deepEqual(now.slice(0, before.length), before);
  }
});

test("the memory store runs the memory tool's commands, and keeps the model inside /memories", () => {
  const dir = mkdtempSync(join(tmpdir(), "memory-test-"));
  try {
    const m = createMemory(join(dir, "memories"));
    assert.equal(m.run({ command: "view", path: "/memories" }), "/memories is empty.");
    m.run({ command: "create", path: "/memories/customers.md", file_text: "Acme: Priya\nCorvid: Enterprise" });
    m.run({ command: "str_replace", path: "/memories/customers.md", old_str: "Priya", new_str: "Marcus" });
    m.run({ command: "insert", path: "/memories/customers.md", insert_line: 0, insert_text: "# Customers" });
    assert.equal(m.run({ command: "view", path: "/memories/customers.md" }), "   1\t# Customers\n   2\tAcme: Marcus\n   3\tCorvid: Enterprise");
    assert.match(m.run({ command: "view", path: "/memories" }), /- \/memories\/customers\.md \(\d+ bytes\)/);
    m.run({ command: "rename", old_path: "/memories/customers.md", new_path: "/memories/notes/customers.md" });
    assert.deepEqual(m.dump().map((f) => f.path), ["/memories/notes/customers.md"]);
    assert.throws(() => m.run({ command: "str_replace", path: "/memories/notes/customers.md", old_str: "e", new_str: "x" }), /appears \d+ times/);
    assert.throws(() => m.run({ command: "view", path: "/memories/../../etc/passwd" }), MemoryError);
    assert.throws(() => m.run({ command: "create", path: "/tmp/x", file_text: "" }), /must start with \/memories/);
    assert.throws(() => m.run({ command: "delete", path: "/memories" }), /Won't delete/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a threaded model sends only new messages, and replays from the harness's copy when the thread is lost", async () => {
  const sent: { messages: number; thread: string; system: boolean }[] = [];
  let n = 0;
  const api = scripted(
    [0, 1, 2, 3, 4].map(() => (r: Parameters<typeof api>[0]) => {
      const thread = (r as { thread?: { type: string; previous_message_id?: string } }).thread!;
      sent.push({ messages: r.messages.length, thread: thread.type, system: r.system !== undefined });
      // The fake API refuses to continue from a response it has already moved past.
      if (thread.type === "continue" && thread.previous_message_id !== `msg_${n}`) {
        throw Object.assign(new Error("404"), { error: { error: { details: { error_code: "thread_already_continued" } } } });
      }
      n++;
      return { ...reply({ calls: n < 4 ? [{ name: "count_tickets", input: { group_by: "area", status: null, kind: null, area: null } }] : [] , text: n < 4 ? undefined : "done" }), id: `msg_${n}` };
    }),
  );
  const model = threaded(api, { loseAfter: 2 });
  await runAgent({ model, prompt: "?", system: "s", tools: [COUNT_TICKETS], execute: narrowExecute(desk) });
  assert.deepEqual(sent, [
    { messages: 1, thread: "create", system: true }, // everything, once
    { messages: 1, thread: "continue", system: false }, // just the tool result
    { messages: 1, thread: "continue", system: false }, // continues from a stale id: refused
    { messages: 5, thread: "create", system: true }, // replayed from the harness's copy
    { messages: 1, thread: "continue", system: false },
  ]);
  assert.equal(model.stats.replays, 1);
});
