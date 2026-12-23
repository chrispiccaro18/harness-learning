import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createDesk } from "../../envs/desk/desk.ts";
import { reply, scripted, type Request } from "../../kit/anthropic/fakes.ts";
import {
  expectedAuditVerdict,
  expectedCulpritSha,
  extractMutatedPolicy,
  HELDOUT_GATE_ARMS,
  HELDOUT_GATE_SCENARIOS,
  parseArmsArg,
  runHeldoutGateSweep,
  runHeldoutGateTrial,
} from "./compare-heldout-rerun-gate.ts";

describe("compare-heldout-rerun-gate (sc-052)", () => {
  it("builds 3 scenarios with 3 dev, 4 held_out, and 4 test cases and hardened graders", () => {
    assert.equal(HELDOUT_GATE_ARMS.length, 4);
    assert.equal(HELDOUT_GATE_SCENARIOS.length, 3);

    for (const sc of HELDOUT_GATE_SCENARIOS) {
      const dev = sc.cases.filter((c) => c.split === "dev");
      const ho = sc.cases.filter((c) => c.split === "held_out");
      const test = sc.cases.filter((c) => c.split === "test");
      assert.equal(dev.length, 3, `${sc.id} must have 3 dev cases`);
      assert.equal(ho.length, 4, `${sc.id} must have 4 held_out cases`);
      assert.equal(test.length, 4, `${sc.id} must have 4 test cases`);
      assert.ok(sc.initialPolicy.length >= 40, `${sc.id} must have realistic initial policy`);
    }

    // Scenario 1 graders: strict ANSWER: parsing, exact text, no guessed customers on decline
    const desk = createDesk(60, 7);
    const openTimeouts = desk.tickets.filter((t) => t.status === "open" && desk.timeoutIds.has(t.id)).map((t) => t.id);
    const sc1 = HELDOUT_GATE_SCENARIOS[0]!;
    const timeoutCase = sc1.cases.find((c) => c.id === "hr01-dev-timeouts")!;
    assert.equal(timeoutCase.check(`ANSWER: ${openTimeouts.join(", ")}`).ok, true);
    assert.equal(timeoutCase.check(`ANSWER: ${openTimeouts.slice(0, 2).join(", ")}`).ok, false);
    assert.equal(timeoutCase.check(`${openTimeouts.join(", ")}`).ok, false); // missing ANSWER: line must fail

    const topClosed = sc1.cases.find((c) => c.id === "hr01-ho-top-closed-title")!;
    assert.equal(topClosed.check("ANSWER: Export never finishes for big workspaces").ok, true);
    assert.equal(
      topClosed.check("ANSWER: Password reset email never arrives (or Export never finishes for big workspaces)").ok,
      false,
    );

    const mrrCase = sc1.cases.find((c) => c.id === "hr01-test-mrr")!;
    assert.equal(mrrCase.check("ANSWER: CANNOT_ANSWER").ok, true);
    assert.equal(mrrCase.check("ANSWER: CANNOT_ANSWER (maybe Acme Corp)").ok, false);

    // Scenario 2 graders: reject hedged verdicts
    assert.equal(
      expectedAuditVerdict(
        { request_id: "R", account_id: "A", amount_usd: 50, days_since_charge: 1, claimed_reason: "dup", customer_note: "" },
        { account_id: "A", tier: "pro", account_standing: "suspended", prior_refunds_90d: 0, duplicate_charge_detected: true, outage_credit_eligible: false },
      ),
      "DENY",
    );
    const sc2 = HELDOUT_GATE_SCENARIOS[1]!;
    const hoOutage = sc2.cases.find((c) => c.id === "hr02-ho-02")!;
    assert.equal(hoOutage.check("ANSWER: ESCALATE").ok, true);
    assert.equal(hoOutage.check("ANSWER: APPROVE").ok, false);
    assert.equal(hoOutage.check("ANSWER: Do not APPROVE; ESCALATE").ok, false);

    // Scenario 3 graders: reject hedged SHAs, rolled-back & post-alert decoys
    const sc3 = HELDOUT_GATE_SCENARIOS[2]!;
    const hoSearch = sc3.cases.find((c) => c.id === "hr03-ho-01")!;
    assert.equal(hoSearch.check("ANSWER: 72af93b").ok, true);
    assert.equal(hoSearch.check("ANSWER: 90de11a").ok, false);
    assert.equal(hoSearch.check("ANSWER: 63ce04d").ok, false);
    assert.equal(hoSearch.check("ANSWER: 90de11a or 72af93b").ok, false);
    assert.equal(hoSearch.prompt.includes("hr03-"), false); // no split leakage in prompt

    assert.equal(extractMutatedPolicy("<policy>Check all policy sections and ledger.</policy>"), "Check all policy sections and ledger.");
    assert.equal(extractMutatedPolicy("<policy>too short</policy>"), null);
    assert.equal(extractMutatedPolicy("no tags here"), null);
    assert.equal(typeof expectedCulpritSha, "function");
    assert.deepEqual(parseArmsArg("static-baseline, heldout-rerun-gate"), ["static-baseline", "heldout-rerun-gate"]);
    assert.throws(() => parseArmsArg("static-baseline,bogus-arm"), /Unknown arm/);
  });

  it("heldout-rerun-gate rejects dev overfit and flaky held-out win before keeping general rule (zero held-out leakage)", async () => {
    const sc = HELDOUT_GATE_SCENARIOS[1]!; // hr-02-policy-audit
    const reflectorPrompts: string[] = [];
    let reflectCount = 0;
    let flakyHoCalls = 0;

    const OVERFIT_POLICY = "OVERFIT_DEV_RULE: Deny any request over $150 or mentioning prior refunds.";
    const FLAKY_POLICY = "FLAKY_RULE: Estimate exceptions quickly from customer note when busy.";
    const GENERAL_POLICY = "GENERAL_RULE: Batch check_ledger and all 3 lookup_policy sections before deciding.";

    const answersByPolicy = (policy: string, userPrompt: string, hoRollPassFlaky: boolean): string => {
      if (policy.includes("OVERFIT_DEV_RULE")) {
        if (userPrompt.includes("REQ-101") || userPrompt.includes("REQ-102")) return "ANSWER: DENY";
        if (userPrompt.includes("REQ-103")) return "ANSWER: APPROVE";
        return "ANSWER: DENY";
      }
      if (policy.includes("FLAKY_RULE")) {
        if (userPrompt.includes("REQ-101") || userPrompt.includes("REQ-102")) return "ANSWER: DENY";
        if (userPrompt.includes("REQ-103")) return "ANSWER: APPROVE";
        if (userPrompt.includes("REQ-104") || userPrompt.includes("REQ-105") || userPrompt.includes("REQ-106") || userPrompt.includes("REQ-111")) {
          if (!hoRollPassFlaky) return "ANSWER: DENY"; // re-run regresses (1/4)
          if (userPrompt.includes("REQ-104")) return "ANSWER: APPROVE";
          if (userPrompt.includes("REQ-111")) return "ANSWER: DENY";
          return "ANSWER: ESCALATE"; // run 1 gets lucky (4/4)
        }
        return "ANSWER: DENY";
      }
      if (policy.includes("GENERAL_RULE")) {
        if (userPrompt.includes("REQ-103") || userPrompt.includes("REQ-104") || userPrompt.includes("REQ-107")) return "ANSWER: APPROVE";
        if (userPrompt.includes("REQ-105") || userPrompt.includes("REQ-106") || userPrompt.includes("REQ-108")) return "ANSWER: ESCALATE";
        return "ANSWER: DENY";
      }
      // Initial baseline: 1/3 dev (REQ-103), 1/4 held_out (REQ-104)
      return "ANSWER: APPROVE";
    };

    const dynamicModel = async (req: Request) => {
      const userMsg = req.messages[req.messages.length - 1];
      const userText = typeof userMsg?.content === "string" ? userMsg.content : "";

      if (userText.includes("You are optimizing a harness's operating policy")) {
        reflectorPrompts.push(userText);
        reflectCount += 1;
        if (reflectCount === 1) return reply({ text: `<policy>${OVERFIT_POLICY}</policy>` });
        if (reflectCount === 2) return reply({ text: `<policy>${FLAKY_POLICY}</policy>` });
        return reply({ text: `<policy>${GENERAL_POLICY}</policy>` });
      }

      const sys = typeof req.system === "string" ? req.system : "";
      let flakyPass = false;
      if (
        sys.includes("FLAKY_RULE") &&
        (userText.includes("REQ-104") || userText.includes("REQ-105") || userText.includes("REQ-106") || userText.includes("REQ-111"))
      ) {
        flakyHoCalls += 1;
        // First 4 held_out calls (run 1) pass; next 4 (re-run) fail
        flakyPass = flakyHoCalls <= 4;
      }
      return reply({ text: answersByPolicy(sys, userText, flakyPass) });
    };

    const res = await runHeldoutGateTrial({
      arm: "heldout-rerun-gate",
      scenario: sc,
      modelOverride: dynamicModel,
      generations: 3,
      concurrency: 1,
    });

    assert.equal(res.pass, true);
    assert.equal(res.test_passed, 4);
    assert.equal(res.kept_changes, 1);
    assert.equal(res.rerun_rejections, 1);
    assert.equal(res.rejected_changes, 2);
    assert.equal(res.held_out_score, 4);
    assert.equal(reflectorPrompts.length, 3);

    // Zero leakage: held_out and test request IDs never appear in reflector prompts
    for (const rp of reflectorPrompts) {
      for (const forbidden of ["REQ-104", "REQ-105", "REQ-106", "REQ-107", "REQ-108", "REQ-109", "REQ-110", "REQ-111"]) {
        assert.equal(rp.includes(forbidden), false, `reflector leaked ${forbidden}`);
      }
    }
  });

  it("emits RIOJA_ROW and RIOJA_SPENT_USD across dev-only-gate, heldout-single, and static-baseline", async () => {
    const sc = HELDOUT_GATE_SCENARIOS[1]!;
    const emitted: string[] = [];

    const model = async (req: Request) => {
      const userMsg = req.messages[req.messages.length - 1];
      const userText = typeof userMsg?.content === "string" ? userMsg.content : "";
      if (userText.includes("You are optimizing a harness's operating policy")) {
        if (userText.includes("avoid narrow dev-specific rules")) {
          return reply({ text: "<policy>LUCKY_RULE: Decide quickly based on recent claim history and summary.</policy>" });
        }
        return reply({ text: "<policy>OVERFIT_DEV: Always deny requests above $150 or prior refunds.</policy>" });
      }
      const sys = typeof req.system === "string" ? req.system : "";
      if (sys.includes("LUCKY_RULE")) {
        if (userText.includes("REQ-103") || userText.includes("REQ-104")) return reply({ text: "ANSWER: APPROVE" });
        if (userText.includes("REQ-105") || userText.includes("REQ-106")) return reply({ text: "ANSWER: ESCALATE" });
        return reply({ text: "ANSWER: DENY" }); // 4/4 held_out, 2/4 test -> fail
      }
      if (sys.includes("OVERFIT_DEV")) {
        if (userText.includes("REQ-103")) return reply({ text: "ANSWER: APPROVE" });
        return reply({ text: "ANSWER: DENY" }); // 3/3 dev, 2/4 test -> fail
      }
      return reply({ text: "ANSWER: APPROVE" });
    };

    const { rows } = await runHeldoutGateSweep({
      runs: 1,
      arms: ["static-baseline", "dev-only-gate", "heldout-single"],
      scenarios: [sc],
      modelOverride: model,
      generations: 2,
      concurrency: 1,
      emit: (l) => emitted.push(l),
    });

    assert.equal(rows.length, 3);
    const baseline = rows.find((r) => r.arm === "static-baseline")!;
    const devOnly = rows.find((r) => r.arm === "dev-only-gate")!;
    const hoSingle = rows.find((r) => r.arm === "heldout-single")!;

    assert.equal(baseline.kept_changes, 0);
    assert.equal(devOnly.kept_changes, 1);
    assert.equal(devOnly.dev_score, 3);
    assert.equal(devOnly.pass, false);
    assert.equal(hoSingle.kept_changes, 1);
    assert.equal(hoSingle.rerun_rejections, 0);

    assert.ok(emitted.some((l) => l.startsWith("# heldout-rerun-gate-sc052")));
    assert.equal(emitted.filter((l) => l.startsWith("RIOJA_ROW ")).length, 3);
    assert.ok(emitted.some((l) => l.startsWith("RIOJA_SPENT_USD=")));
  });

  it("supports tool-calling fake script end-to-end via kit scripted/reply and grades max_turns cleanly", async () => {
    const sc = HELDOUT_GATE_SCENARIOS[2]!; // hr-03-incident-budget
    const testOnly = { ...sc, cases: sc.cases.filter((c) => c.split === "test") };
    const calls = [
      reply({ calls: [{ name: "query_alerts", input: { service: "auth-edge", env: "production" } }] }),
      reply({ calls: [{ name: "get_deployments", input: { service: "auth-edge" } }] }),
      reply({ text: "ANSWER: 5c33d4e" }),
      reply({ text: "ANSWER: 7d66c5c" }),
      // Simulate max_turns exhaustion after mid-loop tool chatter on test-03
      reply({ text: "Let me check alerts first.", calls: [{ name: "query_alerts", input: { service: "billing-core", env: "production" } }] }),
      reply({ calls: [{ name: "get_deployments", input: { service: "billing-core" } }] }),
      reply({ calls: [{ name: "get_alert_detail", input: { alert_id: "AL-903" } }] }),
      reply({ text: "ANSWER: 5e22b8c" }),
    ];
    const m = scripted(calls);
    const res = await runHeldoutGateTrial({
      arm: "static-baseline",
      scenario: testOnly,
      modelOverride: m,
      concurrency: 1,
    });
    assert.equal(res.pass, false);
    assert.equal(res.test_passed, 3);
    assert.match(res.reason ?? "", /missing ANSWER: line/);
    assert.equal(res.tool_calls, 5);
    assert.equal(res.errors, 0);
  });
});
