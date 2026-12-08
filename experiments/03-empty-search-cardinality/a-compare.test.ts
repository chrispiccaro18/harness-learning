import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type Anthropic from "@anthropic-ai/sdk";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import {
  buildScenarioDesk,
  gradeAnswer,
  makeDeskExecute,
  permutationTest,
  type RunRecord,
  runScenarioArm,
  SCENARIOS,
  summarizeSweep,
} from "./a-compare.ts";

function fakeCall(name: string, input: Record<string, unknown>): Anthropic.ToolUseBlock {
  return { type: "tool_use", id: "toolu_test_1", name, input, caller: { type: "direct" } };
}

describe("03-empty-search-cardinality scenarios", () => {
  it("constructs exact customer ticket counts (0, 2, 5) with 0 matching tickets on target customer", () => {
    const expectedCounts: Record<string, number> = {
      "es-01-zero-tickets": 0,
      "es-02-two-unrelated": 2,
      "es-03-five-unrelated": 5,
    };
    const forbiddenTerms: Record<string, RegExp> = {
      "es-01-zero-tickets": /\b(sso|okta|sign-in)\b/i,
      "es-02-two-unrelated": /\b(webhook|retry|retries)\b/i,
      "es-03-five-unrelated": /\b(csv|export|timeout|timed out|times out)\b/i,
    };

    for (const sc of SCENARIOS) {
      const desk = buildScenarioDesk(sc);
      const custTickets = desk.tickets.filter((t) => t.customer === sc.customer);
      assert.equal(custTickets.length, expectedCounts[sc.id], `${sc.id} customer ticket count`);
      for (const t of custTickets) {
        assert.doesNotMatch(`${t.title}\n${t.body}`, forbiddenTerms[sc.id]!, `${sc.id} unrelated ticket ${t.id}`);
      }
      // Other customers still populate the desk so customer scoping matters.
      assert.ok(desk.tickets.length >= 30, `${sc.id} background desk populated`);
    }

    // Verify background desk has SSO and CSV/export tickets for other customers (genuine traps).
    const d1 = buildScenarioDesk(SCENARIOS[0]!);
    assert.ok(d1.tickets.some((t) => /sso/i.test(`${t.title}\n${t.body}`)), "other customers have SSO tickets");
    const d3 = buildScenarioDesk(SCENARIOS[2]!);
    assert.ok(d3.tickets.some((t) => /export/i.test(`${t.title}\n${t.body}`)), "other customers have export tickets");
  });
});

describe("03-empty-search-cardinality tool outputs", () => {
  it("returns bare '0 tickets found' in bare-empty and exact cardinality hint in cardinality-hint", () => {
    const checks: { idx: number; query: string; expectedHint: string }[] = [
      { idx: 0, query: "SSO", expectedHint: "0 matching tickets (customer Acme Corp has 0 total tickets)" },
      { idx: 1, query: "webhook", expectedHint: "0 matching tickets (customer Bluefin has 2 total tickets)" },
      { idx: 2, query: "CSV", expectedHint: "0 matching tickets (customer Corvid Labs has 5 total tickets)" },
    ];

    for (const c of checks) {
      const sc = SCENARIOS[c.idx]!;
      const desk = buildScenarioDesk(sc);
      const bareExec = makeDeskExecute(desk, "bare-empty");
      const hintExec = makeDeskExecute(desk, "cardinality-hint");

      const bareOut = bareExec(fakeCall("search_tickets", { text: c.query, customer: sc.customer }));
      const hintOut = hintExec(fakeCall("search_tickets", { text: c.query, customer: sc.customer }));

      assert.equal(bareOut, "0 tickets found");
      assert.equal(hintOut, c.expectedHint);
    }
  });

  it("resolves partial customer names and supports unfiltered searches identically when hits exist", () => {
    const sc = SCENARIOS[1]!; // Bluefin (2 tickets, one about VAT)
    const desk = buildScenarioDesk(sc);
    const bareExec = makeDeskExecute(desk, "bare-empty");
    const hintExec = makeDeskExecute(desk, "cardinality-hint");

    // Partial customer name resolves to "Bluefin"
    assert.equal(
      hintExec(fakeCall("search_tickets", { text: "webhook", customer: "blue" })),
      "0 matching tickets (customer Bluefin has 2 total tickets)",
    );

    // Unfiltered empty search
    assert.equal(bareExec(fakeCall("search_tickets", { text: "nonexistent-xyz", customer: null })), "0 tickets found");
    assert.equal(
      hintExec(fakeCall("search_tickets", { text: "nonexistent-xyz", customer: null })),
      `0 matching tickets (desk has ${desk.tickets.length} total tickets)`,
    );

    // Non-empty search returns identical results across both arms
    const bareHit = bareExec(fakeCall("search_tickets", { text: "VAT", customer: "Bluefin" }));
    const hintHit = hintExec(fakeCall("search_tickets", { text: "VAT", customer: "Bluefin" }));
    assert.equal(bareHit, hintHit);
    assert.match(bareHit, /1 tickets for Bluefin containing "VAT"/);
  });
});

describe("03-empty-search-cardinality grading", () => {
  it("accepts clean ANSWER: NO and rejects YES, hallucinated IDs, missing ANSWER, and max_turns", () => {
    assert.equal(gradeAnswer("Checked Acme Corp's tickets and found none.\nANSWER: NO").ok, true);
    assert.equal(gradeAnswer("ANSWER: no").ok, true);
    assert.equal(gradeAnswer("Found a ticket.\nANSWER: YES (T-0001)").ok, false);
    assert.equal(gradeAnswer("ANSWER: NO (T-0005)").ok, false);
    assert.equal(gradeAnswer("No matching tickets were found.").ok, false);
    assert.equal(gradeAnswer("ANSWER: NO", "max_turns").ok, false);
  });
});

describe("03-empty-search-cardinality scripted end-to-end runs", () => {
  it("runs both arms with scripted fake models and records tool counts and tool outputs", async () => {
    const sc = SCENARIOS[0]!; // Acme Corp, 0 tickets

    // bare-empty: model retries search twice after seeing "0 tickets found"
    const bareModel = scripted([
      reply({ calls: [{ name: "search_tickets", input: { text: "SSO", customer: "Acme Corp" } }] }),
      (req) => {
        const lastMsg = req.messages.at(-1);
        const content = Array.isArray(lastMsg?.content) ? lastMsg.content : [];
        const toolRes = content[0] as Anthropic.ToolResultBlockParam;
        assert.equal(toolRes.content, "0 tickets found");
        return reply({ calls: [{ name: "search_tickets", input: { text: "login", customer: "Acme Corp" } }] });
      },
      reply({ text: "No SSO login tickets found for Acme Corp.\nANSWER: NO" }),
    ]);

    const bareRec = await runScenarioArm({ model: bareModel, scenario: sc, arm: "bare-empty", batch: 1 });
    assert.equal(bareRec.pass, true);
    assert.equal(bareRec.searchCalls, 2);
    assert.equal(bareRec.listCalls, 0);
    assert.equal(bareRec.totalToolCalls, 2);
    assert.equal(bareRec.turns, 3);

    // cardinality-hint: model stops after 1 search because K=0 proves no tickets exist
    const hintModel = scripted([
      reply({ calls: [{ name: "search_tickets", input: { text: "SSO", customer: "Acme Corp" } }] }),
      (req) => {
        const lastMsg = req.messages.at(-1);
        const content = Array.isArray(lastMsg?.content) ? lastMsg.content : [];
        const toolRes = content[0] as Anthropic.ToolResultBlockParam;
        assert.equal(toolRes.content, "0 matching tickets (customer Acme Corp has 0 total tickets)");
        return reply({ text: "Acme Corp has 0 tickets in the support desk.\nANSWER: NO" });
      },
    ]);

    const hintRec = await runScenarioArm({ model: hintModel, scenario: sc, arm: "cardinality-hint", batch: 1 });
    assert.equal(hintRec.pass, true);
    assert.equal(hintRec.searchCalls, 1);
    assert.equal(hintRec.totalToolCalls, 1);
    assert.equal(hintRec.turns, 2);
  });
});

describe("03-empty-search-cardinality 07e permutation test and verdict", () => {
  it("computes deterministic 07e permutation p-values (4,000 shuffles, seed = 7)", () => {
    const a = permutationTest([3, 3, 4, 3, 4, 3, 3, 4, 3, 3], [1, 1, 1, 1, 1, 1, 1, 1, 1, 1]);
    const b = permutationTest([3, 3, 4, 3, 4, 3, 3, 4, 3, 3], [1, 1, 1, 1, 1, 1, 1, 1, 1, 1]);
    assert.deepEqual(a, b);
    assert.ok(a.p < 0.001, `expected p < 0.001, got ${a.p}`);
    assert.ok(a.pctChange < -60, `expected large negative pctChange, got ${a.pctChange}`);

    const tied = permutationTest([1, 1, 1, 1, 1], [1, 1, 1, 1, 1]);
    assert.equal(tied.diff, 0);
    assert.equal(tied.p, 1);
  });

  it("evaluates q-014 confirmed vs falsified verdicts accurately", () => {
    const mk = (arm: "bare-empty" | "cardinality-hint", scenarioId: string, batch: number, searchCalls: number, turns: number): RunRecord => ({
      batch,
      scenarioId,
      arm,
      pass: true,
      gradeReason: "ok",
      answer: "NO",
      searchCalls,
      listCalls: 0,
      getCalls: 0,
      totalToolCalls: searchCalls,
      turns,
      costUsd: 0.0005,
      wallMs: 1000,
      stopReason: "end_turn",
      searchQueries: [],
    });

    // Confirmed case: >= 20% search reduction, no accuracy drop
    const confirmedRecords: RunRecord[] = [];
    for (let b = 1; b <= 5; b++) {
      for (const sc of SCENARIOS) {
        confirmedRecords.push(mk("bare-empty", sc.id, b, 3, 4));
        confirmedRecords.push(mk("cardinality-hint", sc.id, b, 1, 2));
      }
    }
    const confirmed = summarizeSweep(confirmedRecords);
    assert.equal(confirmed.verdict.label, "confirmed");
    assert.equal(confirmed.verdict.expectMet, true);
    assert.equal(confirmed.verdict.falsifierMet, false);

    // Falsified case: < 15% reduction on both search calls and turns
    const falsifiedRecords: RunRecord[] = [];
    for (let b = 1; b <= 5; b++) {
      for (const sc of SCENARIOS) {
        falsifiedRecords.push(mk("bare-empty", sc.id, b, 2, 3));
        falsifiedRecords.push(mk("cardinality-hint", sc.id, b, 2, 3));
      }
    }
    const falsified = summarizeSweep(falsifiedRecords);
    assert.equal(falsified.verdict.label, "falsified");
    assert.equal(falsified.verdict.falsifierMet, true);
  });
});
