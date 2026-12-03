// Tests for this lesson's environment and tools. No API calls.
//
// The scripts measure what the real model does with each design. These pin
// down what the tools themselves do, so a change to a tool shows up here
// before it shows up as a mysterious change in the model's behavior.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createDesk, deskFiles, findIds, formatId, openBugCounts, parseId, QUESTIONS } from "../../envs/desk/desk.ts";
import { GET_TICKET, narrowExecute } from "../../envs/desk/tools.ts";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import { runAgent } from "../../kit/anthropic/loop.ts";
import { createShell, ShellError } from "../../kit/shell.ts";

const desk = createDesk();

test("the desk is the same every time, and the default one has a clear answer", () => {
  assert.deepEqual(createDesk(), desk);
  const [first, second] = openBugCounts(desk);
  assert.ok(first && second && first[1] > second[1], "the top customer must be unique, or the bugs question has two right answers");
  assert.deepEqual(first, ["Corvid Labs", 5]);
});

test("questions grade only the ANSWER line", () => {
  const bugs = QUESTIONS.bugs!;
  assert.equal(bugs.check("Corvid Labs has 5.\nANSWER: Corvid Labs, 5", desk).ok, true);
  // The right customer and count are in the reply, but not in the claim.
  assert.equal(bugs.check("Acme Corp has 6, Corvid Labs 5.\nANSWER: Acme Corp, 6", desk).ok, false);
  assert.equal(bugs.check("Corvid Labs, 5", desk).ok, false); // no ANSWER line
});

test("the fake shell answers the bugs question the way bash would", () => {
  const sh = createShell(deskFiles(desk), "/desk");
  const out = sh.run('grep -l "status: open" tickets/*.md | xargs grep -l "kind: bug" | xargs grep -h "customer:" | sort | uniq -c | sort -rn | head -1');
  assert.match(out, /^\s+5 customer: Corvid Labs\n$/);
});

test("the shell is a session: cd persists until restart", () => {
  const sh = createShell(deskFiles(desk), "/desk");
  sh.run("cd tickets");
  assert.equal(sh.run("pwd"), "/desk/tickets\n");
  assert.match(sh.run("cd tickets"), /No such file or directory/); // already there
  sh.restart();
  assert.equal(sh.run("pwd"), "/desk\n");
});

test("the shell's errors say what it does support", () => {
  const sh = createShell(deskFiles(desk), "/desk");
  assert.throws(() => sh.run("awk '{print $1}' tickets/T-0001.md"), (e) => e instanceof ShellError && /awk: command not found\. Supported: /.test(e.message));
  assert.throws(() => sh.run("echo hi > notes.txt"), /doesn't support ">"/);
  assert.throws(() => sh.run("grep -P x tickets/T-0001.md"), /option -P isn't supported here \(supported: /);
  assert.match(sh.run("cat nope.md"), /No such file or directory/);
  assert.equal(sh.run("ls tickets 2>/dev/null | wc -l"), "40\n"); // harmless redirects are dropped
});

test("there's one ID format: every ticket's ID survives parseId then formatId", () => {
  for (const t of desk.tickets) assert.equal(formatId(parseId(t.id)!), t.id);
  for (const said of ["T-0012", "t-12", "12", "ticket 12", "#0012"]) assert.equal(parseId(said), 12, said);
  assert.equal(parseId("the sync one"), undefined);
  assert.deepEqual(findIds("ANSWER: T-0004, T-0011 and ticket 17"), ["T-0004", "T-0011"]);
});

test("get_ticket explains a bad ID instead of just failing", () => {
  const run = narrowExecute(desk);
  const call = (id: string) => run({ type: "tool_use", id: "x", name: "get_ticket", input: { id }, caller: { type: "direct" } });
  assert.match(call("T-0012"), /customer: Acme Corp/);
  assert.throws(() => call("12"), /IDs look like T-0042.*Did you mean T-0012\?/);
});

test("a scripted model recovers from the helpful error in one extra turn", async () => {
  const model = scripted([
    reply({ calls: [{ name: "get_ticket", input: { id: "12" } }] }),
    reply({ calls: [{ name: "get_ticket", input: { id: "T-0012" } }] }),
    reply({ text: "T-0012 is Acme Corp's, and it's open." }),
  ]);
  const results: string[] = [];
  const outcome = await runAgent({
    model,
    prompt: "Who filed ticket 12?",
    tools: [GET_TICKET],
    execute: narrowExecute(desk),
    onTurn: ({ results: r }) => results.push(...r.map((x) => `${x.is_error ? "error" : "ok"}: ${String(x.content).split("\n")[0]}`)),
  });
  assert.equal(outcome.reason, "end_turn");
  assert.equal(outcome.turns, 3);
  assert.deepEqual(results, ['error: No ticket "12". IDs look like T-0042: "T-" and 4 digits. Did you mean T-0012?', "ok: id: T-0012"]);
});

test("$(...) runs when its command runs, after an earlier cd", () => {
  const sh = createShell(deskFiles(desk), "/desk");
  assert.equal(sh.run("cd tickets && head -n 1 $(ls | head -1)"), "id: T-0001\n");
});

test("a null filter means no filter, for both list_tickets and count_tickets", () => {
  const run = narrowExecute(desk);
  const call = (name: string, input: object) => run({ type: "tool_use", id: "x", name, input, caller: { type: "direct" } });
  assert.match(call("list_tickets", { status: "open", kind: "bug", area: null, customer: null }), /^18 tickets matching status=open, kind=bug:/);
  assert.match(call("count_tickets", { group_by: "customer", status: "open", kind: "bug", area: null }), /^Corvid Labs: 5\n/);
});
