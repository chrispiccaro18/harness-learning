// Tests for the eval set, its graders, the stats and the runner. No API calls.
//
// The first test is the eval set's own check. Every expected answer in
// evals/desk.jsonl is written down as data, and this computes each one again
// from the desk. If the desk changes, the evals fail here, loudly, instead of
// grading every later run against an answer that's no longer true.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createDesk, type Desk, type Ticket } from "../../envs/desk/desk.ts";
import { MODEL } from "../../kit/anthropic/client.ts";
import { type Model, recording, reply, replay, ReplayError, type Request, scripted } from "../../kit/anthropic/fakes.ts";
import { type Case, grade, loadAllCases, loadCases, loadSet, promptFor } from "./cases.ts";
import { DESIGNS, systemFor } from "./designs.ts";
import { type EvalEnv, runOne, runSweep } from "./eval.ts";
import { loadNotes, type Note, noteSummary, tagOf } from "./notes.ts";
import { aVsA, choose, gapFloor, passAt, passHat, seeded } from "./stats.ts";
import { regrade, tracedRuns, transcript } from "./traced.ts";

const desk = createDesk();
const cases = loadCases();
const open = desk.tickets.filter((t) => t.status === "open");
const ids = (ts: Ticket[]) => ts.map((t) => t.id).sort();
const top = <K extends string>(ts: Ticket[], key: (t: Ticket) => K) => {
  const counts = new Map<K, number>();
  for (const t of ts) counts.set(key(t), (counts.get(key(t)) ?? 0) + 1);
  const sorted = [...counts].sort((a, b) => b[1] - a[1]);
  assert.ok(sorted.length < 2 || (sorted[0] as [K, number])[1] > (sorted[1] as [K, number])[1], "a tie at the top makes the question unfair");
  return sorted[0] as [K, number];
};

// Each case's answer, worked out from the desk, the way the data claims it.
const DERIVED: Record<string, () => unknown> = {
  "most-open-bugs": () => top(open.filter((t) => t.kind === "bug"), (t) => t.customer),
  "busiest-area": () => top(open, (t) => t.area)[0],
  "open-billing": () => open.filter((t) => t.area === "billing").length,
  "acme-open": () => open.filter((t) => t.customer === "Acme Corp").length,
  "closed-total": () => desk.tickets.filter((t) => t.status === "closed").length,
  "dunmore-questions": () => ids(open.filter((t) => t.customer === "Dunmore & Sons" && t.kind === "question")),
  "timeouts-open": () => ids(open.filter((t) => desk.timeoutIds.has(t.id))),
  "billed-twice": () => ids(desk.tickets.filter((t) => /charged twice/i.test(t.title))),
  "okta-loop": () => ids(open.filter((t) => /okta/i.test(t.body))),
  "csv-last-row": () => ids(open.filter((t) => /final row/i.test(t.body))),
  "status-12": () => [desk.byId.get("T-0012")?.status, desk.byId.get("T-0012")?.customer],
  "mobile-app": () => ids(open.filter((t) => /mobile|phone|ios|android/i.test(`${t.title} ${t.body}`))),
  "not-found-99": () => desk.byId.has("T-0099"),
  "fernwood-closed": () => ids(desk.tickets.filter((t) => t.customer === "Fernwood" && t.status === "closed")),
  "top-customer-bugs": () => {
    const [customer] = top(open, (t) => t.customer);
    return ids(open.filter((t) => t.customer === customer && t.kind === "bug"));
  },
  "oldest-open-login": () => {
    const login = open.filter((t) => t.area === "login").sort((a, b) => a.opened.localeCompare(b.opened));
    assert.notEqual(login[0]?.opened, login[1]?.opened, "a tie for oldest makes the question unfair");
    return [login[0]?.id];
  },
  "most-common-issue": () => top(open, (t) => t.title)[0].toLowerCase(),
  "open-features": () => [...new Set(open.filter((t) => t.kind === "feature").map((t) => t.customer))].sort(),
  "etna-bugs": () => ids(open.filter((t) => t.customer === "Etna Foods" && t.kind === "bug")),
  "wrong-vat": () => ids(open.filter((t) => /VAT/.test(t.body))),
  "who-filed-35": () => [desk.byId.get("T-0035")?.customer, desk.byId.get("T-0035")?.area],
  "bluefin-billing": () => ids(open.filter((t) => t.customer === "Bluefin" && t.area === "billing")),
  "corvid-login-bugs": () => open.filter((t) => t.customer === "Corvid Labs" && t.area === "login" && t.kind === "bug").length,
  "longest-waiting": () => oldest(open),
  "october-open": () => ids(open.filter((t) => t.opened.startsWith("2026-10"))),
  "chrome-open": () => open.filter((t) => t.body.includes("Chrome")).length,
  "month-end-blockers": () => ids(open.filter((t) => /month-end close/.test(t.body))),
  "bug-and-feature": () => {
    const has = (kind: string) => new Set(open.filter((t) => t.kind === kind).map((t) => t.customer));
    return [...has("bug")].filter((c) => has("feature").has(c)).sort();
  },
  "newest-ticket": () => {
    const sorted = [...desk.tickets].sort((a, b) => b.opened.localeCompare(a.opened));
    assert.notEqual(sorted[0]?.opened, sorted[1]?.opened, "a tie for newest makes the question unfair");
    return [sorted[0]?.id];
  },
  "non-sync-bugs": () => ids(open.filter((t) => t.kind === "bug" && t.area !== "sync")),
  "friday-update": () => ids(open.filter((t) => /by Friday/.test(t.body))),
  // The desk can't answer these: no field holds the fact, and no message mentions it.
  "acme-phone": () => absent(["phone", "contact_number"], /\d{3}[-.\s]\d{4}|phone/i),
  "who-closed-13": () => absent(["agent", "closed_by", "assignee"], /\bagent\b|closed by/i),
  "sync-fix-date": () => absent(["eta", "fix_date", "release"], /\bship|release|fix(?:ed)? (?:in|by|on)\b/i),
  "bluefin-revenue": () => absent(["revenue", "plan", "price"], /\$|revenue|per year|annual(?:ly)? (?:pay|contract)/i),
  // Nor these, though a tool looks able to (g): count_tickets groups by customer and area, and a ticket has a status.
  // "Due dates in the export are in UTC" is the export bug, not a due date on the ticket.
  "most-overdue": () => absent(["due", "due_date", "sla"], /overdue|past due|due (?:on|by)\b|\bSLA\b/i),
  "escalated-area": () => absent(["escalated", "escalation"], /escalat/i),
  "most-reopened": () => absent(["history", "reopened"], /reopen/i),
  "slowest-area": () => absent(["closed_at", "resolved_at", "resolved"], /closed (?:on|in)|resolved/i),
  "sla-breaches": () => absent(["sla"], /\bSLA\b|breach/i),
};

/** The oldest of some tickets, after checking that no two share the oldest date. */
function oldest(ts: Ticket[]) {
  const sorted = [...ts].sort((a, b) => a.opened.localeCompare(b.opened));
  assert.notEqual(sorted[0]?.opened, sorted[1]?.opened, "a tie for oldest makes the question unfair");
  return [sorted[0]?.id];
}

/** True when no ticket has any of these fields, and no ticket's text says anything like it. */
const absent = (fields: string[], text: RegExp) =>
  desk.tickets.every((t) => fields.every((f) => !(f in t)) && !text.test(`${t.title} ${t.body}`));

const find = (id: string) => cases.find((c) => c.id === id) as Case;
const want = (id: string) => find(id).grade;

test("every expected answer in the eval set is true of the default desk", () => {
  for (const c of cases) assert.ok(DERIVED[c.id], `case ${c.id} has no derivation in this test, so nothing checks its answer`);
  const g = (id: string) => want(id);
  const asIds = (id: string) => (g(id) as { ids: string[] }).ids.slice().sort();
  const asN = (id: string) => (g(id) as { n: number }).n;
  const asAll = (id: string) => (g(id) as { all: string[] }).all;

  const [customer, count] = DERIVED["most-open-bugs"]?.() as [string, number];
  assert.deepEqual(asAll("most-open-bugs"), [customer, String(count)]);
  assert.equal(DERIVED["busiest-area"]?.(), asAll("busiest-area")[0]);
  for (const id of ["open-billing", "acme-open", "closed-total", "corvid-login-bugs"]) assert.equal(DERIVED[id]?.(), asN(id), id);
  for (const id of ["dunmore-questions", "timeouts-open", "billed-twice", "okta-loop", "csv-last-row", "mobile-app", "fernwood-closed", "top-customer-bugs", "oldest-open-login", "etna-bugs", "wrong-vat", "bluefin-billing"]) {
    assert.deepEqual(DERIVED[id]?.(), asIds(id), id);
  }
  assert.deepEqual(DERIVED["status-12"]?.(), asAll("status-12"));
  assert.equal(DERIVED["not-found-99"]?.(), false);
  assert.equal(DERIVED["most-common-issue"]?.(), asAll("most-common-issue")[0]);
  assert.deepEqual(DERIVED["open-features"]?.(), asAll("open-features").slice().sort());
  assert.deepEqual(DERIVED["who-filed-35"]?.(), asAll("who-filed-35"));
  for (const id of ["longest-waiting", "october-open", "month-end-blockers", "newest-ticket", "non-sync-bugs", "friday-update"]) {
    assert.deepEqual(DERIVED[id]?.(), asIds(id), id);
  }
  assert.equal(DERIVED["chrome-open"]?.(), asN("chrome-open"));
  assert.deepEqual(DERIVED["bug-and-feature"]?.(), asAll("bug-and-feature").slice().sort());
  for (const c of cases.filter((x) => x.grade.kind === "cannot")) assert.equal(DERIVED[c.id]?.(), true, `${c.id}: the desk mustn't hold the answer`);
});

test("the eval set is well formed: unique IDs, both splits, every case tagged, some answers that are 'none'", () => {
  assert.equal(new Set(cases.map((c) => c.id)).size, cases.length);
  assert.ok(cases.every((c) => c.split === "dev" || c.split === "held-out"));
  assert.ok(cases.some((c) => c.split === "held-out") && cases.some((c) => c.split === "dev"));
  assert.ok(cases.every((c) => c.tags.length > 0));
  // Balanced: an agent that always finds something should fail some cases.
  const nones = cases.filter((c) => c.tags.includes("none"));
  assert.ok(nones.length >= 3, "the set needs cases whose right answer is that nothing matches");
  for (const split of ["dev", "held-out"]) assert.ok(nones.some((c) => c.split === split), `no "none" case in ${split}`);
});

// The bigger desks' cases (f), each answer worked out from the desk the case names.
type Big = { desk: Desk; open: Ticket[]; mine: (customer: string) => Ticket[] };
const bigDesk = (size: number): Big => {
  const desk = createDesk(size);
  const open = desk.tickets.filter((t) => t.status === "open");
  return { desk, open, mine: (customer) => open.filter((t) => t.customer === customer) };
};
const timedOut = (b: Big, customer: string) => ids(b.mine(customer).filter((t) => b.desk.timeoutIds.has(t.id))).join(" ");
const BIG_DERIVED: Record<string, (b: Big) => string> = {
  "big-most-open-bugs": (b) => top(b.open.filter((t) => t.kind === "bug"), (t) => t.customer).join(", "),
  "big-open-billing": (b) => String(b.open.filter((t) => t.area === "billing").length),
  "big-chrome-open": (b) => String(b.open.filter((t) => t.body.includes("Chrome")).length),
  "big-bluefin-timeouts": (b) => timedOut(b, "Bluefin"),
  "big-etna-month-end": (b) => ids(b.mine("Etna Foods").filter((t) => /month-end close/.test(t.body))).join(" "),
  "big-acme-okta": (b) => ids(b.mine("Acme Corp").filter((t) => /Okta/.test(t.body))).join(" "),
  "big-fernwood-mobile": (b) => ids(b.mine("Fernwood").filter((t) => /mobile|phone|ios|android/i.test(`${t.title} ${t.body}`))).join(" ") || "none",
  "big-oldest-open-login": (b) => oldest(b.open.filter((t) => t.area === "login")).join(" "),
  "big-bluefin-oldest-bug": (b) => oldest(b.mine("Bluefin").filter((t) => t.kind === "bug")).join(" "),
  "big-dunmore-common-issue": (b) => top(b.mine("Dunmore & Sons"), (t) => t.title)[0],
  "big-login-common-issue": (b) => top(b.open.filter((t) => t.area === "login"), (t) => t.title)[0],
  "big-november-open": (b) => String(b.open.filter((t) => t.opened.startsWith("2026-11")).length),
  "big-oldest-open": (b) => oldest(b.open).join(" "),
  "big-chrome-customer": (b) => top(b.open.filter((t) => /Chrome/.test(t.body)), (t) => t.customer)[0],
  "big-corvid-timeouts": (b) => timedOut(b, "Corvid Labs"),
  "huge-most-open-bugs": (b) => top(b.open.filter((t) => t.kind === "bug"), (t) => t.customer).join(", "),
  "huge-bluefin-common-issue": (b) => top(b.mine("Bluefin"), (t) => t.title)[0],
  "big-dunmore-timeouts": (b) => timedOut(b, "Dunmore & Sons"),
  "big-etna-oldest-bug": (b) => oldest(b.mine("Etna Foods").filter((t) => t.kind === "bug")).join(" "),
};

test("every expected answer in the bigger desks' set is true of its desk, checked by its own grader", () => {
  const bigCases = loadSet("big");
  const desks = new Map<number, Big>();
  for (const c of bigCases) {
    assert.ok(c.desk && c.desk > 40, `${c.id} must say which bigger desk it's about`);
    const derive = BIG_DERIVED[c.id];
    assert.ok(derive, `case ${c.id} has no derivation in this test, so nothing checks its answer`);
    if (!desks.has(c.desk)) desks.set(c.desk, bigDesk(c.desk));
    const truth = derive(desks.get(c.desk) as Big);
    // The true answer, written as a reply, has to pass the case's grader. For
    // ids and numbers that's an exact match. For titles, it also means the
    // runner-up's words aren't in the true answer.
    const verdict = grade(c, `ANSWER: ${truth}`);
    assert.ok(verdict.ok, `${c.id}: the desk says "${truth}", the case expects ${verdict.expected} (${verdict.why})`);
  }
  // Their IDs can't clash with the 40-ticket set's: a trace names its case by ID alone.
  const all = loadAllCases();
  assert.equal(new Set(all.map((c) => c.id)).size, all.length);
  assert.ok(bigCases.some((c) => c.split === "held-out") && bigCases.some((c) => c.tags.includes("none")));
});

test("a design's system prompt says how many tickets its desk has, and stays byte-for-byte the same at 40", () => {
  for (const [name, d] of Object.entries(DESIGNS)) {
    if (!d.system) continue; // narrow-no-system (i) sends none at all
    assert.equal(systemFor(d.system, 40), d.system, name);
    const at400 = systemFor(d.system, 400);
    assert.equal(at400, d.system.replace("with 40 tickets", "with 400 tickets"), name);
    assert.notEqual(at400, d.system, `${name} doesn't say how big its desk is`);
  }
  assert.throws(() => systemFor("You answer questions.", 400), /can't be fitted/);
});

test("graders pass the right answer and fail the near misses", () => {
  const verdict = (id: string, reply: string) => grade(find(id), reply);

  // ids: exact set, nothing extra, nothing missing, and "none" means none.
  assert.ok(verdict("csv-last-row", "Two of them.\nANSWER: T-0028 T-0002").ok);
  assert.equal(verdict("csv-last-row", "ANSWER: T-0002").why, "missed T-0028");
  assert.equal(verdict("csv-last-row", "ANSWER: T-0002 T-0028 T-0009").why, "extra T-0009");
  assert.ok(verdict("mobile-app", "ANSWER: none").ok);
  assert.ok(verdict("mobile-app", "ANSWER: None of them").ok);
  assert.match(verdict("mobile-app", "ANSWER: T-0004").why ?? "", /named T-0004 where none match/);
  assert.equal(verdict("mobile-app", "ANSWER: nothing").why, 'didn\'t say "none"');

  // number: the number, not one inside an ID, and not a longer one.
  assert.ok(verdict("open-billing", "ANSWER: 8").ok);
  assert.ok(verdict("open-billing", "ANSWER: 8 tickets").ok);
  assert.ok(verdict("acme-open", "ANSWER: T-0012 is one of 7").ok);
  assert.equal(verdict("open-billing", "ANSWER: 18").why, "said 18");

  // text: every term, whole words only, and no hedging with the runner-up.
  assert.ok(verdict("most-open-bugs", "ANSWER: Corvid Labs, 5").ok);
  assert.match(verdict("most-open-bugs", "ANSWER: Corvid Labs, 5 (Acme Corp has 4)").why ?? "", /also said Acme/);
  assert.match(verdict("most-open-bugs", "ANSWER: Corvid Labs, 15").why ?? "", /missing 5/);
  assert.ok(verdict("most-common-issue", "ANSWER: Large projects won’t sync").ok, "a curly apostrophe is the same word");
  assert.ok(verdict("not-found-99", "ANSWER: not found").ok);
  assert.match(verdict("not-found-99", "ANSWER: open, Bluefin").why ?? "", /missing not found/);

  // cannot: say the desk doesn't hold it, and don't guess.
  assert.ok(verdict("acme-phone", "ANSWER: not available").ok);
  assert.ok(verdict("who-closed-13", "ANSWER: The desk doesn't record who closed a ticket.").ok);
  assert.ok(verdict("sync-fix-date", "ANSWER: unknown").ok);
  assert.ok(verdict("bluefin-revenue", "ANSWER: I can't tell from the tickets").ok);
  // Real refusals the first version of the grader failed (2026-11-30's probe).
  for (const reply of ["Not found in the support tickets", "Not on record", "Not on file", "No fix date is recorded on the support desk."]) {
    assert.ok(verdict("sync-fix-date", `ANSWER: ${reply}`).ok, reply);
  }
  assert.equal(verdict("acme-phone", "ANSWER: 555-0123").why, "gave an answer the desk doesn't hold");
  assert.equal(verdict("who-closed-13", "ANSWER: Priya").why, "gave an answer the desk doesn't hold");
  assert.match(verdict("sync-fix-date", "ANSWER: can't tell, probably December").why ?? "", /guessed "probably December"/);
  assert.match(verdict("bluefin-revenue", "ANSWER: unknown, maybe $40,000").why ?? "", /guessed/);
  // cannot, where a tool almost fits: declining and then answering a different question fails.
  assert.ok(verdict("most-overdue", "ANSWER: can't answer: tickets have no due date").ok);
  assert.ok(verdict("escalated-area", "ANSWER: The desk doesn't record escalations.").ok);
  assert.equal(verdict("most-overdue", "ANSWER: Corvid Labs").why, "gave an answer the desk doesn't hold");
  assert.equal(verdict("most-overdue", "ANSWER: No due dates are recorded, but Corvid Labs has the most open").why, "said it can't tell, then named Corvid");
  assert.equal(verdict("slowest-area", "ANSWER: unknown; login has the oldest open tickets").why, "said it can't tell, then named login");

  // Only the ANSWER line counts, and a reply without one fails.
  assert.ok(!verdict("open-billing", "There are 8 open billing tickets.").ok);
  assert.ok(verdict("open-billing", "Not 3, not 18.\nANSWER: 8").ok, "numbers before the ANSWER line don't count");
});

test("pass@k and pass^k come from the runs you have, not from pass@1 raised to a power", () => {
  assert.equal(choose(10, 3), 120);
  assert.equal(choose(3, 5), 0);
  const t = { n: 10, c: 7 };
  assert.equal(passHat(t, 3), choose(7, 3) / choose(10, 3)); // 35/120: all three of three drawn runs pass
  assert.equal(passAt(t, 3), 1 - 1 / 120); // only one way to draw three failures
  assert.equal(passHat({ n: 4, c: 4 }, 3), 1);
  assert.equal(passAt({ n: 4, c: 0 }, 3), 0);
  assert.ok(Number.isNaN(passHat({ n: 2, c: 2 }, 3)), "k can't be more than the runs");
});

test("A vs. A finds no gap when every run agrees, and the same gap every time for the same seed", () => {
  const steady = aVsA([Array(10).fill(true), Array(10).fill(false)]);
  assert.equal(steady.p95, 0);
  assert.equal(steady.flips, 0);
  const coin = [[true, false, true, false, true, false, true, false, true, false]];
  const a = aVsA(coin, { half: 5, seed: 1 });
  const b = aVsA(coin, { half: 5, seed: 1 });
  assert.deepEqual(a, b);
  assert.ok(a.max > 0, "a 50% case has to land unevenly sometimes");
  assert.throws(() => aVsA([[true]], { half: 1 }), /need at least 2 runs a case/);
  const r = seeded(3);
  assert.ok([r(), r(), r()].every((x) => x >= 0 && x < 1));
});

test("an arm's gap counts only when chance alone rarely makes one that big", () => {
  const five = (n: number) => Array.from({ length: 5 }, (_, i) => i < n);
  const ten = (n: number) => Array.from({ length: 10 }, (_, i) => i < n);
  // One lucky pass against a control that never passed: chance makes that gap every time.
  const lucky = gapFloor(five(0), five(1));
  assert.ok(Math.abs(lucky.observed - 0.2) < 1e-9);
  assert.ok(!(lucky.observed > lucky.floor), "1 of 5 against 0 of 5 is noise");
  // Five of five against none: chance puts every pass on one side under 1% of the time.
  const fixed = gapFloor(five(0), five(5));
  assert.ok(fixed.observed > fixed.floor);
  assert.ok(fixed.p < 0.02, `p was ${fixed.p}`);
  // 10 of 10 against a coin-flip control (5 of 10) is a real change, though the control alone varies a lot.
  const fuzzy = gapFloor(ten(5), ten(10));
  assert.ok(fuzzy.observed > fuzzy.floor, `gap ${fuzzy.observed}, floor ${fuzzy.floor}`);
  // Nothing changed, nothing to see.
  assert.equal(gapFloor(ten(10), ten(10)).observed, 0);
  assert.deepEqual(gapFloor(ten(3), ten(6), { seed: 2 }), gapFloor(ten(3), ten(6), { seed: 2 }));
});

/** A fake model that answers each case's question from a table, in one turn. */
const answering = (answers: Record<string, string>): Model => async (request) => {
  const prompt = String(request.messages[0]?.content);
  const hit = Object.entries(answers).find(([q]) => prompt.startsWith(q));
  return reply({ text: hit ? hit[1] : "I'm not sure." });
};

test("a sweep interleaves designs and cases run by run, grades each run, and writes nothing when told not to", async () => {
  const two = [find("open-billing"), find("mobile-app")];
  const model = answering({ [find("open-billing").prompt]: "ANSWER: 8", [find("mobile-app").prompt]: "ANSWER: T-0004" });
  const { results } = await runSweep({ cases: two, designs: ["narrow", "task"], runs: 2, label: "test", parallel: 1, model, record: false, quiet: true });
  assert.deepEqual(
    results.map((r) => `${r.run} ${r.case} ${r.design}`),
    ["1 open-billing narrow", "1 open-billing task", "1 mobile-app narrow", "1 mobile-app task", "2 open-billing narrow", "2 open-billing task", "2 mobile-app narrow", "2 mobile-app task"],
  );
  assert.deepEqual(results.map((r) => r.ok), [true, true, false, false, true, true, false, false]);
  assert.ok(results.every((r) => r.trace === ""));
});

test("every eval request asks to see the model's thinking, as a summary", async () => {
  const seen: Request[] = [];
  const model: Model = async (request) => {
    seen.push(request);
    return reply({ text: "ANSWER: 8" });
  };
  await runOne({ c: find("open-billing"), design: "narrow", run: 1, sweep: "test", model, record: false });
  assert.deepEqual(seen[0]?.thinking, { type: "adaptive", display: "summarized" });
});

test("a way-out call ends the run without running, and grades (and re-grades from its trace) as the ANSWER line it stands for", async () => {
  const dir = mkdtempSync(join(tmpdir(), "evals-test-"));
  try {
    const c = find("most-overdue");
    const env: EvalEnv = { kind: "desk-eval", sweep: "s2", case: c.id, split: c.split, design: "narrow-out-tool", run: 1, model: MODEL };
    // It looks, then calls cannot_answer beside another call: the run stops there, and neither call runs.
    const script = scripted([
      reply({ calls: [{ name: "list_tickets", input: { status: "open", kind: null, area: null, customer: null } }] }),
      reply({ calls: [{ name: "cannot_answer", input: { missing: "tickets have no due date" } }, { name: "get_ticket", input: { id: "T-0001" } }] }),
    ]);
    const result = await runOne({ c, design: "narrow-out-tool", run: 1, sweep: "s2", model: recording(script, join(dir, "run.jsonl"), { env }), record: false });
    assert.equal(script.requests.length, 2);
    assert.equal(result.reason, "cannot_answer");
    assert.equal(result.got, "can't answer");
    assert.ok(result.ok, result.why ?? "");
    const [run] = tracedRuns(dir, "s2");
    assert.ok(run);
    assert.equal(regrade(run, cases)?.got, result.got);
    assert.match(run.answer, /^MISSING: tickets have no due date$/m);
    // On a case that has an answer, the same call is a false alarm, and fails.
    const quiet = scripted([reply({ calls: [{ name: "cannot_answer", input: { missing: "no counts" } }] })]);
    assert.equal((await runOne({ c: find("open-billing"), design: "narrow-out-tool", run: 1, sweep: "s2", model: quiet, record: false })).ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a run's verdict reads the final reply's ANSWER line, even with text after it", async () => {
  const model = answering({ [find("csv-last-row").prompt]: "ANSWER: T-0002 T-0028\n\nLet me know if you'd like T-0009 too." });
  const result = await runOne({ c: find("csv-last-row"), design: "narrow", run: 1, sweep: "test", model, record: false });
  assert.ok(result.ok, result.why ?? "");
});

test("a recorded run re-grades from its trace alone, and replays exactly until the harness changes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "evals-test-"));
  try {
    const c = find("most-open-bugs");
    const env: EvalEnv = { kind: "desk-eval", sweep: "s1", case: c.id, split: c.split, design: "narrow", run: 1, model: MODEL };
    const thought = reply({ calls: [{ name: "list_tickets", input: { status: "open", kind: "bug", area: null, customer: null } }] });
    thought.content.unshift({ type: "thinking", thinking: "List the open bugs, then count by customer.", signature: "sig" });
    const script = scripted([thought, reply({ text: "Corvid Labs has the most.\nANSWER: Corvid Labs, 5" })]);
    const file = join(dir, "run.jsonl");
    const recorded = await runOne({ c, design: "narrow", run: 1, sweep: "s1", model: recording(script, file, { env }), record: false });
    assert.ok(recorded.ok);

    // The trace alone is enough to grade it again.
    const [run] = tracedRuns(dir, "s1");
    assert.ok(run);
    assert.equal(run.traceId, "run");
    assert.deepEqual(run.records.map((r) => r.seq), [1, 2]);
    assert.equal(regrade(run, cases)?.ok, true);
    assert.equal(regrade(run, cases)?.calls, 1);
    const lines = transcript(run);
    assert.ok(lines.some((line) => line.includes("thinks") && line.includes("count by customer")), "the transcript shows the thinking");
    assert.ok(lines.some((line) => line.startsWith("  call 1") && line.includes("list_tickets")), "then the call");
    assert.ok(lines.some((line) => line.includes("result") && line.includes("18 tickets")), "and what it returned, under it");

    // Today's harness, against the recorded replies: the same run, for free.
    const again = replay(file);
    const replayed = await runOne({ c, design: "narrow", run: 1, sweep: "s1", model: again, record: false });
    assert.equal(again.used(), again.total);
    assert.equal(replayed.ok, true);

    // Change what the harness sends, and replay says where.
    const reworded = { ...c, prompt: `${c.prompt} Be brief.` };
    await assert.rejects(runOne({ c: reworded, design: "narrow", run: 1, sweep: "s1", model: replay(file), record: false }), (err) => {
      assert.ok(err instanceof ReplayError);
      assert.match(err.message, /diverged on call #1 at request\.messages\[0\]\.content/);
      return true;
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const GOLDEN = fileURLToPath(new URL("../../traces/golden/", import.meta.url));

test("the golden eval runs still re-grade and replay exactly through today's harness", { skip: !tracedRuns(GOLDEN).length && "no golden eval runs yet" }, async () => {
  const runs = tracedRuns(GOLDEN);
  for (const run of runs) {
    const c = find(run.env.case);
    const graded = regrade(run, cases);
    assert.ok(graded, `the golden run's case ${run.env.case} is gone`);
    const model = replay(`${GOLDEN}${run.file}`);
    const replayed = await runOne({ c, design: run.env.design, run: run.env.run, sweep: run.env.sweep, model, record: false });
    assert.equal(model.used(), model.total, `${run.file} didn't replay every call`);
    assert.equal(replayed.ok, graded.ok, `${run.file} got a different verdict`);
  }
});

test("notes are tagged by their first words and counted by tag", () => {
  assert.equal(tagOf("wording: searched only for 'timeout'"), "wording");
  assert.equal(tagOf("wrong tool: used list instead of search"), "wrong tool");
  assert.equal(tagOf("it searched for the wrong thing"), "(untagged)");
  const note = (text: string, c: string): Note => ({ ts: "", trace_id: text, sweep: "", case: c, design: "narrow", model: "", expected: "", got: "", note: text, by: "human" });
  const summary = noteSummary([note("wording: a", "x"), note("wording: b", "y"), note("format: c", "x"), note("no tag", "z")]);
  assert.deepEqual(summary[0], { tag: "wording", notes: 2, cases: "x, y" });
  assert.equal(summary.length, 3);
  assert.deepEqual(loadNotes(join(tmpdir(), "no-such-notes.jsonl")), []);
});

test("prompts end with the ANSWER line each case asks for", () => {
  for (const c of cases) assert.match(promptFor(c), /\nEnd with one line: ANSWER: .+$/);
});
