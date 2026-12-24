import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import {
  parseAnswerLine,
  parseArmsArg,
  ROUTED_MAX_LOOKUPS,
  runWorkflowVsAgentSweep,
  runWorkflowVsAgentTrial,
  WORKFLOW_VS_AGENT_ARMS,
  WORKFLOW_VS_AGENT_SCENARIOS,
} from "./compare-workflow-vs-agent.ts";

describe("compare-workflow-vs-agent (sc-061)", () => {
  it("parses strict ANSWER lines (including markdown wrappers) and rejects duplicates", () => {
    assert.deepEqual(parseAnswerLine("Reasoning...\nANSWER: verdict=BLOCK; check_id=CHK-CANARY-USE1"), {
      verdict: "BLOCK",
      check_id: "CHK-CANARY-USE1",
    });
    assert.deepEqual(parseAnswerLine("`ANSWER: verdict=BLOCK; check_id=CHK-CANARY-USE1`"), {
      verdict: "BLOCK",
      check_id: "CHK-CANARY-USE1",
    });
    assert.deepEqual(parseAnswerLine("**ANSWER:** verdict=`ISSUE_REFUND`; net_refund_usd=`$500.00`."), {
      verdict: "ISSUE_REFUND",
      net_refund_usd: "$500.00",
    });
    assert.deepEqual(parseAnswerLine("**ANSWER: verdict=BLOCK; check_id=CHK-CANARY-USE1**"), {
      verdict: "BLOCK",
      check_id: "CHK-CANARY-USE1",
    });
    assert.deepEqual(
      parseAnswerLine("Draft:\nANSWER: verdict=HOLD; check_id=CHK-FREEZE-WINDOW\nFinal:\nANSWER: verdict=BLOCK; check_id=CHK-CANARY-USE1"),
      { verdict: "BLOCK", check_id: "CHK-CANARY-USE1" },
    );
    assert.deepEqual(parseAnswerLine("ANSWER: verdict=BLOCK; verdict=HOLD; check_id=CHK-CANARY-USE1"), {});
    assert.deepEqual(parseAnswerLine("ANSWER: verdict=; check_id=CHK-CANARY-USE1"), {
      check_id: "CHK-CANARY-USE1",
    });
    assert.deepEqual(parseAnswerLine("No answer line here"), {});
  });

  it("enforces exact true vs. decoy grades and anti-leak invariants on all 4 scenarios", () => {
    const wf01 = WORKFLOW_VS_AGENT_SCENARIOS.find((s) => s.id === "wf-01-release-gate")!;
    assert.equal(wf01.grade("ANSWER: verdict=BLOCK; check_id=CHK-CANARY-USE1").ok, true);
    assert.equal(wf01.grade("ANSWER: verdict=BLOCK; check_id=CHK-CANARY-STG1").ok, false);
    assert.equal(wf01.grade("ANSWER: verdict=BLOCK; check_id=CHK-CANARY-EUC1").ok, false);
    assert.equal(wf01.grade("ANSWER: verdict=HOLD; check_id=CHK-ACTIVE-INCIDENT").ok, false);
    assert.equal(wf01.fetchLookup("incidents", "nonexistent-svc").ok, false);

    const wf02 = WORKFLOW_VS_AGENT_SCENARIOS.find((s) => s.id === "wf-02-invoice-reconcile")!;
    assert.equal(wf02.grade("ANSWER: verdict=ISSUE_REFUND; net_refund_usd=500.00").ok, true);
    assert.equal(wf02.grade("ANSWER: verdict=ISSUE_REFUND; net_refund_usd=$500").ok, true);
    assert.equal(wf02.grade("ANSWER: verdict=ISSUE_REFUND; net_refund_usd=0x1f4").ok, false);
    assert.equal(wf02.grade("ANSWER: verdict=ISSUE_REFUND; net_refund_usd=625").ok, false);
    assert.equal(wf02.grade("ANSWER: verdict=ESCALATE; net_refund_usd=885").ok, false);

    const wf03 = WORKFLOW_VS_AGENT_SCENARIOS.find((s) => s.id === "wf-03-vendor-exception")!;
    assert.equal(wf03.grade("ANSWER: verdict=NEEDS_VP_SIGN_OFF; policy_clause=POL-SEC-4.2").ok, true);
    assert.equal(wf03.grade("ANSWER: verdict=APPROVED; policy_clause=POL-BASE-1.0").ok, false);
    assert.equal(wf03.grade("ANSWER: verdict=REJECTED; policy_clause=POL-BASE-2.1").ok, false);
    assert.ok(!wf03.entryRecordText.includes("POL-SEC-4.2"));
    assert.ok(!wf03.linearBundleText.includes("POL-SEC-4.2"));
    assert.ok(!wf03.linearBundleText.includes("NEEDS_VP_SIGN_OFF"));
    const amd19 = wf03.fetchLookup("amendment", "AMD-2026-19").text;
    assert.ok(!amd19.includes("POL-SEC-4.2"), "AMD-2026-19 must not leak the controlling policy clause");

    const wf04 = WORKFLOW_VS_AGENT_SCENARIOS.find((s) => s.id === "wf-04-cascade-triage")!;
    assert.equal(
      wf04.grade("ANSWER: root_service=session-kms; culprit_commit=c91e4b2; escalation_team=crypto-oncall").ok,
      true,
    );
    assert.equal(
      wf04.grade("ANSWER: root_service=auth-token-svc; culprit_commit=a00f11d; escalation_team=identity-eng").ok,
      false,
    );
    assert.equal(
      wf04.grade("ANSWER: root_service=session-kms; culprit_commit=f309d11; escalation_team=platform-sec").ok,
      false,
    );
    assert.ok(!wf04.linearBundleText.includes("session-kms"));
    assert.ok(!wf04.linearBundleText.includes("c91e4b2"));
  });

  it("runs fixed-routed end-to-end on wf-03-vendor-exception with spy verification of routed lookups", async () => {
    const wf03 = WORKFLOW_VS_AGENT_SCENARIOS.find((s) => s.id === "wf-03-vendor-exception")!;
    const seenPrompts: string[] = [];
    const baseModel = scripted([
      reply({
        calls: [
          {
            name: "plan_secondary_reads",
            input: {
              lookups: [
                { kind: "vendor", id: "VND-314" },
                { kind: "amendment", id: "AMD-2026-19" },
                { kind: "security_policy", id: "POL-EU-RESIDENCY" },
                { kind: "security_policy", id: "POL-BASE" },
                // Duplicate lookup should be deduplicated cleanly
                { kind: "amendment", id: "AMD-2026-19" },
              ],
            },
          },
        ],
      }),
      reply({ text: "Under AMD-2026-19 and POL-SEC-4.2.\nANSWER: verdict=NEEDS_VP_SIGN_OFF; policy_clause=POL-SEC-4.2" }),
    ]);

    const spyModel = async (req: Parameters<typeof baseModel>[0]) => {
      const last = req.messages[req.messages.length - 1];
      if (last && typeof last.content === "string") seenPrompts.push(last.content);
      return baseModel(req);
    };

    const res = await runWorkflowVsAgentTrial({ arm: "fixed-routed", scenario: wf03, modelOverride: spyModel });
    assert.equal(res.pass, true);
    assert.equal(res.turns, 2);
    assert.equal(res.tool_calls, 1);
    assert.equal(res.errors, 0);
    assert.ok(seenPrompts[0]!.includes("REQ-509"));
    assert.ok(!seenPrompts[0]!.includes("POL-SEC-4.2"), "Stage 1 must not pre-leak routed policy content");
    assert.ok(seenPrompts[1]!.includes("AMD-2026-19") && seenPrompts[1]!.includes("POL-SEC-4.2"));
    assert.equal(
      seenPrompts[1]!.match(/## Lookup amendment:AMD-2026-19/g)?.length ?? 0,
      1,
      "duplicate lookups must be deduplicated",
    );
  });

  it("caps fixed-routed lookups and tracks missing/unknown lookup errors", async () => {
    const wf03 = WORKFLOW_VS_AGENT_SCENARIOS.find((s) => s.id === "wf-03-vendor-exception")!;
    const manyLookups = Array.from({ length: 12 }, (_, idx) => ({
      kind: "amendment",
      id: `AMD-2026-${String(idx + 1).padStart(2, "0")}`,
    }));
    const seenPrompts: string[] = [];
    const baseCapModel = scripted([
      reply({ calls: [{ name: "plan_secondary_reads", input: { lookups: manyLookups } }] }),
      reply({ text: "ANSWER: verdict=REJECTED; policy_clause=POL-BASE-2.1" }),
    ]);
    const spyCapModel = async (req: Parameters<typeof baseCapModel>[0]) => {
      const last = req.messages[req.messages.length - 1];
      if (last && typeof last.content === "string") seenPrompts.push(last.content);
      return baseCapModel(req);
    };

    const capRes = await runWorkflowVsAgentTrial({ arm: "fixed-routed", scenario: wf03, modelOverride: spyCapModel });
    assert.equal(capRes.pass, false);
    const lookupHeaders = seenPrompts[1]!.match(/^## Lookup /gm) ?? [];
    assert.equal(lookupHeaders.length, ROUTED_MAX_LOOKUPS);

    // Stage 1 missing tool_use block increments errors
    const noPlanModel = scripted([
      reply({ text: "Forgot to call plan_secondary_reads" }),
      reply({ text: "ANSWER: verdict=REJECTED; policy_clause=POL-BASE-2.1" }),
    ]);
    const noPlanRes = await runWorkflowVsAgentTrial({ arm: "fixed-routed", scenario: wf03, modelOverride: noPlanModel });
    assert.equal(noPlanRes.pass, false);
    assert.equal(noPlanRes.errors, 1);
    assert.equal(noPlanRes.tool_calls, 0);

    // Unknown lookup id increments errors cleanly without crashing
    const badLookupModel = scripted([
      reply({ calls: [{ name: "plan_secondary_reads", input: { lookups: [{ kind: "vendor", id: "VND-999" }] } }] }),
      reply({ text: "ANSWER: verdict=REJECTED; policy_clause=POL-BASE-2.1" }),
    ]);
    const badLookupRes = await runWorkflowVsAgentTrial({
      arm: "fixed-routed",
      scenario: wf03,
      modelOverride: badLookupModel,
    });
    assert.equal(badLookupRes.errors, 1);
  });

  it("runs agent-loop through 3-hop cascade triage, handles tool errors & maxTurns, and emits RIOJA rows", async () => {
    const wf04 = WORKFLOW_VS_AGENT_SCENARIOS.find((s) => s.id === "wf-04-cascade-triage")!;
    const wf01 = WORKFLOW_VS_AGENT_SCENARIOS.find((s) => s.id === "wf-01-release-gate")!;

    // Happy-path 3-hop agent-loop on wf-04
    const agentSeenToolResults: string[] = [];
    const baseAgent = scripted([
      reply({ calls: [{ name: "get_incident", input: { incident_id: "INC-740" } }] }),
      reply({ calls: [{ name: "get_service_logs", input: { service: "edge-proxy" } }] }),
      reply({ calls: [{ name: "get_service_logs", input: { service: "auth-token-svc" } }] }),
      reply({
        calls: [
          { name: "get_service_logs", input: { service: "session-kms" } },
          { name: "list_deploys", input: { service: "session-kms" } },
          { name: "get_oncall_rotation", input: { service: "session-kms" } },
        ],
      }),
      reply({ text: "ANSWER: root_service=session-kms; culprit_commit=c91e4b2; escalation_team=crypto-oncall" }),
    ]);
    const spyAgent = async (req: Parameters<typeof baseAgent>[0]) => {
      const last = req.messages[req.messages.length - 1];
      if (last && Array.isArray(last.content)) {
        for (const block of last.content) {
          if (block.type === "tool_result" && typeof block.content === "string") {
            agentSeenToolResults.push(block.content);
          }
        }
      }
      return baseAgent(req);
    };

    const agentRes = await runWorkflowVsAgentTrial({ arm: "agent-loop", scenario: wf04, modelOverride: spyAgent });
    assert.equal(agentRes.pass, true);
    assert.equal(agentRes.turns, 5);
    assert.equal(agentRes.tool_calls, 6);
    assert.equal(agentRes.errors, 0);
    assert.ok(agentSeenToolResults.some((r) => r.includes("c91e4b2")));
    assert.ok(agentSeenToolResults.some((r) => r.includes("crypto-oncall")));

    // agent-loop hitting maxTurns (12) + tool error counting + stale intermediate text reset
    const loopingSteps = Array.from({ length: 12 }, (_, idx) =>
      reply({
        text: idx === 0 ? "ANSWER: root_service=session-kms; culprit_commit=c91e4b2; escalation_team=crypto-oncall" : undefined,
        calls: [{ name: idx === 0 ? "unknown_tool" : "get_service_logs", input: { service: "unknown-svc" } }],
      }),
    );
    const maxTurnRes = await runWorkflowVsAgentTrial({
      arm: "agent-loop",
      scenario: wf04,
      modelOverride: scripted(loopingSteps),
    });
    assert.equal(maxTurnRes.pass, false);
    assert.equal(maxTurnRes.turns, 12);
    assert.equal(maxTurnRes.errors, 12);
    assert.match(maxTurnRes.reason ?? "", /hit max_turns/);

    // runWorkflowVsAgentSweep output contract with fixed-linear on wf-01
    const emitted: string[] = [];
    const sweepModel = scripted([
      reply({ text: "us-east production canary is 1.35% > 1.00%.\nANSWER: verdict=BLOCK; check_id=CHK-CANARY-USE1" }),
    ]);
    const { rows } = await runWorkflowVsAgentSweep({
      runs: 1,
      arms: ["fixed-linear"],
      scenarios: [wf01],
      modelOverride: sweepModel,
      emit: (line) => emitted.push(line),
    });

    assert.equal(WORKFLOW_VS_AGENT_ARMS.length, 3);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.pass, true);
    assert.equal(rows[0]!.turns, 1);
    assert.equal(rows[0]!.tool_calls, 0);
    assert.ok(emitted[0]!.startsWith("# workflow-vs-agent-sc061 "));
    assert.ok(emitted.some((l) => l.startsWith("RIOJA_ROW ")));
    assert.ok(emitted.some((l) => l.startsWith("# summary arm=fixed-linear pass=1/1")));
    assert.ok(emitted.at(-1)!.startsWith("RIOJA_SPENT_USD="));
  });

  it("validates --arms CLI values strictly", () => {
    assert.deepEqual(parseArmsArg("fixed-linear, agent-loop"), ["fixed-linear", "agent-loop"]);
    assert.throws(() => parseArmsArg(""), /at least one/);
    assert.throws(() => parseArmsArg("bogus-arm"), /Unknown arm/);
    assert.throws(() => parseArmsArg("agent-loop,agent-loop"), /Duplicate arm/);
  });
});
