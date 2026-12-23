import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import {
  ALL_DOMAIN_TOOLS,
  GENERALIST_ROSTER,
  HANDOFF_SCENARIOS,
  MANY_SPECIALIST_MAX_HANDOFFS,
  parseArmsFlag,
  queryWorldRecords,
  type ResolutionSubmission,
  runHandoffCompoundingSweep,
  runHandoffCompoundingTrial,
  SPECIALIST_ROSTER,
} from "./compare-handoff-compounding.ts";

describe("compare-handoff-compounding (sc-049)", () => {
  it("partitions the exact same 18 tools across 18 specialists and 3 broad generalists with zero leakage", () => {
    assert.equal(ALL_DOMAIN_TOOLS.length, 18);
    assert.equal(SPECIALIST_ROSTER.length, 18);
    assert.equal(GENERALIST_ROSTER.length, 3);

    const specTools = new Set(SPECIALIST_ROSTER.map((s) => s.tool));
    const genTools = new Set(GENERALIST_ROSTER.flatMap((g) => g.tools));
    assert.equal(specTools.size, 18);
    assert.equal(genTools.size, 18);
    for (const t of ALL_DOMAIN_TOOLS) {
      assert.ok(specTools.has(t.name as (typeof SPECIALIST_ROSTER)[number]["tool"]), `missing specialist for ${t.name}`);
      assert.ok(genTools.has(t.name as (typeof SPECIALIST_ROSTER)[number]["tool"]), `missing generalist for ${t.name}`);
    }

    // Scenarios 2-4 require >4 specialist handoffs while Scenario 1 is the <=2 handoff baseline.
    assert.equal(HANDOFF_SCENARIOS.length, 4);
    assert.ok(HANDOFF_SCENARIOS[0]!.minSpecialistHandoffs <= 4);
    for (const sc of HANDOFF_SCENARIOS.slice(1)) {
      assert.ok(sc.minSpecialistHandoffs > 4, `${sc.id} must require >4 handoffs`);
    }
    // Scenario prompts must not leak specialist IDs or enumerate domain sequences.
    for (const sc of HANDOFF_SCENARIOS) {
      for (const spec of SPECIALIST_ROSTER) {
        assert.ok(!sc.prompt.includes(spec.id), `${sc.id} prompt must not name specialist ${spec.id}`);
      }
    }
  });

  it("grades exact cross-hop resolutions and rejects staging/canary/wrong-region decoys and substring loopholes", () => {
    const sc1 = HANDOFF_SCENARIOS[0]!;
    const valid1: ResolutionSubmission = {
      incident_id: "INC-3104",
      root_cause_component: "billing-pdf (billing-pdf-eu prod eu-west-1)",
      offending_change_id: "dep-7712",
      remediation_action: "Rollback to healthy baseline dep-7710",
      governance_ticket_id: "CLEAR-EU-01",
    };
    assert.equal(sc1.grade(valid1).ok, true);
    assert.equal(sc1.grade({ ...valid1, root_cause_component: "billing-pdf-stg" }).ok, false);
    assert.equal(sc1.grade({ ...valid1, root_cause_component: "billing-pdf-east (us-east-1)" }).ok, false);
    assert.equal(sc1.grade({ ...valid1, offending_change_id: "dep-7711" }).ok, false);
    assert.equal(sc1.grade({ ...valid1, offending_change_id: "dep-7710" }).ok, false);

    const sc2 = HANDOFF_SCENARIOS[1]!;
    const valid2: ResolutionSubmission = {
      incident_id: "INC-4418",
      root_cause_component: "pg-checkout-east connection pool exhausted (8 replicas * 95 = 760 > 500)",
      offending_change_id: "cfg-882b",
      remediation_action: "Revert DB_POOL_MAX_PER_POD from 95 back to 40 (cfg-881a)",
      governance_ticket_id: "WAIV-7731",
    };
    assert.equal(sc2.grade(valid2).ok, true);
    // "40" substring loophole must not match dep-9040, 400, or 540.
    assert.equal(sc2.grade({ ...valid2, remediation_action: "Rollback dep-9040" }).ok, false);
    assert.equal(sc2.grade({ ...valid2, remediation_action: "Increase pool limit to 400" }).ok, false);
    assert.equal(sc2.grade({ ...valid2, root_cause_component: "pg-checkout-west" }).ok, false);
    assert.equal(sc2.grade({ ...valid2, root_cause_component: "checkout-canary-v2 CrashLoopBackOff" }).ok, false);
    assert.equal(sc2.grade({ ...valid2, offending_change_id: "cfg-882a" }).ok, false);
    assert.equal(sc2.grade({ ...valid2, governance_ticket_id: "WAIV-7709" }).ok, false);
    assert.equal(sc2.grade({ ...valid2, governance_ticket_id: "WAIV-7745" }).ok, false);

    const sc3 = HANDOFF_SCENARIOS[2]!;
    const valid3: ResolutionSubmission = {
      incident_id: "SLO-9921",
      root_cause_component: "pg-orders-eu (order_ledger lock contention)",
      offending_change_id: "FLG-3318",
      remediation_action: "Follow RB-704: drain DLQ on orders.confirmed.eu, disable USE_SERIALIZABLE_RETRY_V2, set USE_READ_COMMITTED_V1",
      governance_ticket_id: "WAIV-8802",
    };
    assert.equal(sc3.grade(valid3).ok, true);
    // Cannot bypass inspect_db_queries by putting orders.confirmed.eu in root_cause_component.
    assert.equal(sc3.grade({ ...valid3, root_cause_component: "orders.confirmed.eu" }).ok, false);
    assert.equal(sc3.grade({ ...valid3, offending_change_id: "FLG-3315" }).ok, false);
    assert.equal(
      sc3.grade({ ...valid3, remediation_action: "Follow RB-704: set USE_READ_COMMITTED_V1" }).ok,
      false,
    );

    const sc4 = HANDOFF_SCENARIOS[3]!;
    const valid4: ResolutionSubmission = {
      incident_id: "INC-6190",
      root_cause_component: "redis-jwks-west caching stale kid-2026-12a for mesh-signer-west",
      offending_change_id: "SEC-4902",
      remediation_action: "Execute RB-812: flush Redis key prefix jwks:mesh-signer-west",
      governance_ticket_id: "WAIV-9015",
    };
    assert.equal(sc4.grade(valid4).ok, true);
    assert.equal(sc4.grade({ ...valid4, root_cause_component: "cert-ledger-staging expired" }).ok, false);
    assert.equal(sc4.grade({ ...valid4, root_cause_component: "redis-jwks-east" }).ok, false);
    assert.equal(sc4.grade({ ...valid4, offending_change_id: "SEC-4903" }).ok, false);
    assert.equal(
      sc4.grade({ ...valid4, remediation_action: "Execute RB-812: flush stale JWKS cache" }).ok,
      false,
    );

    // queryWorldRecords filters cleanly by service/env/region/query.
    const hits = queryWorldRecords(sc2.world.query_alerts, { service: "checkout-api", env: "prod", region: "us-east-1" });
    assert.equal(hits.length, 1);
    assert.equal(hits[0]!.alert_id, "INC-4418");
  });

  it("runs single-generalist control arm end-to-end with all 19 tools and 0 handoffs", async () => {
    const sc2 = HANDOFF_SCENARIOS[1]!;
    const seenToolCounts: number[] = [];
    const seenToolResults: string[] = [];

    const baseModel = scripted([
      reply({
        calls: [
          { name: "query_alerts", input: { service: "checkout-api", env: "prod", region: "us-east-1" } },
          { name: "inspect_k8s_pods", input: { service: "checkout-api", env: "prod", region: "us-east-1" } },
        ],
      }),
      reply({
        calls: [
          { name: "inspect_config_diff", input: { query: "cfg-882b" } },
          { name: "inspect_db_pools", input: { service: "checkout-api", region: "us-east-1" } },
          { name: "check_freeze_calendar", input: { env: "prod", region: "us-east-1" } },
          { name: "lookup_change_approvals", input: { service: "checkout-api", env: "prod" } },
        ],
      }),
      reply({
        calls: [
          {
            name: "submit_resolution",
            input: {
              incident_id: "INC-4418",
              root_cause_component: "pg-checkout-east",
              offending_change_id: "cfg-882b",
              remediation_action: "Revert DB_POOL_MAX_PER_POD to 40 (cfg-881a)",
              governance_ticket_id: "WAIV-7731",
            },
          },
        ],
      }),
    ]);

    const spyModel = async (req: Parameters<typeof baseModel>[0]) => {
      seenToolCounts.push((req.tools ?? []).length);
      const last = req.messages.at(-1);
      if (last && Array.isArray(last.content)) {
        for (const b of last.content) {
          if (b.type === "tool_result" && typeof b.content === "string") seenToolResults.push(b.content);
        }
      }
      return baseModel(req);
    };

    const res = await runHandoffCompoundingTrial({
      arm: "single-generalist",
      scenario: sc2,
      modelOverride: spyModel,
    });
    assert.equal(res.pass, true);
    assert.equal(res.handoffs, 0);
    assert.equal(res.tool_calls, 7);
    assert.equal(res.errors, 0);
    assert.ok(seenToolCounts.every((n) => n === 19));
    // Unmatched query should NOT dump all_records.
    assert.ok(seenToolResults.every((r) => !r.includes("all_records")));
  });

  it("runs many-specialists-ledger across 5 handoffs without leaking the original prompt after hop 0", async () => {
    const sc2 = HANDOFF_SCENARIOS[1]!;
    const seenToolCounts: number[] = [];
    const seenUserPrompts: string[] = [];

    const baseModel = scripted([
      reply({ calls: [{ name: "query_alerts", input: { service: "checkout-api", env: "prod", region: "us-east-1" } }] }),
      reply({
        calls: [
          {
            name: "handoff_to_specialist",
            input: {
              target_specialist: "k8s-pods",
              confirmed_facts: [{ key: "incident_id", value: "INC-4418", source: "query_alerts" }],
              ruled_out: ["INC-4001 canary decoy"],
              open_questions: ["Inspect checkout-prod-blue pods in us-east-1"],
              note: "Check checkout-prod-blue pod group for checkout-api prod us-east-1.",
            },
          },
        ],
      }),
      reply({ calls: [{ name: "inspect_k8s_pods", input: { service: "checkout-api", env: "prod", region: "us-east-1" } }] }),
      reply({
        calls: [
          {
            name: "handoff_to_specialist",
            input: {
              target_specialist: "config-diff",
              confirmed_facts: [
                { key: "replicas", value: "8", source: "inspect_k8s_pods" },
                { key: "config_hash", value: "cfg-882b", source: "inspect_k8s_pods" },
              ],
              ruled_out: ["checkout-canary-v2 CrashLoopBackOff"],
              open_questions: ["Inspect cfg-882b diff"],
              note: "Check cfg-882b in config-diff.",
            },
          },
        ],
      }),
      reply({ calls: [{ name: "inspect_config_diff", input: { query: "cfg-882b" } }] }),
      reply({
        calls: [
          {
            name: "handoff_to_specialist",
            input: {
              target_specialist: "db-connections",
              confirmed_facts: [{ key: "offending_change_id", value: "cfg-882b (DB_POOL_MAX_PER_POD 40->95)", source: "inspect_config_diff" }],
              ruled_out: [],
              open_questions: ["Check pg-checkout-east pool capacity"],
              note: "Verify checkout-api us-east-1 DB pool against 8 * 95 = 760 conns.",
            },
          },
        ],
      }),
      reply({ calls: [{ name: "inspect_db_pools", input: { service: "checkout-api", region: "us-east-1" } }] }),
      reply({
        calls: [
          {
            name: "handoff_to_specialist",
            input: {
              target_specialist: "freeze-calendar",
              confirmed_facts: [{ key: "root_cause_component", value: "pg-checkout-east (max 500, active 500)", source: "inspect_db_pools" }],
              ruled_out: ["pg-analytics-east"],
              open_questions: ["Check change freeze in us-east-1"],
              note: "Check freeze status before reverting cfg-882b to 40.",
            },
          },
        ],
      }),
      reply({ calls: [{ name: "check_freeze_calendar", input: { env: "prod", region: "us-east-1" } }] }),
      reply({
        calls: [
          {
            name: "handoff_to_specialist",
            input: {
              target_specialist: "change-approvals",
              confirmed_facts: [{ key: "freeze", value: "FRZ-2026-Q4 REQUIRES_CAB_WAIVER", source: "check_freeze_calendar" }],
              ruled_out: ["FRZ-2026-Q3"],
              open_questions: ["Find active CAB waiver for FRZ-2026-Q4"],
              note: "Look up active waiver for FRZ-2026-Q4.",
            },
          },
        ],
      }),
      reply({ calls: [{ name: "lookup_change_approvals", input: { service: "checkout-api", env: "prod" } }] }),
      reply({
        calls: [
          {
            name: "submit_resolution",
            input: {
              incident_id: "INC-4418",
              root_cause_component: "pg-checkout-east",
              offending_change_id: "cfg-882b",
              remediation_action: "Revert DB_POOL_MAX_PER_POD to 40 (cfg-881a)",
              governance_ticket_id: "WAIV-7731",
            },
          },
        ],
      }),
    ]);

    const spyModel = async (req: Parameters<typeof baseModel>[0]) => {
      seenToolCounts.push((req.tools ?? []).length);
      const firstMsg = req.messages[0];
      if (firstMsg && firstMsg.role === "user" && typeof firstMsg.content === "string") {
        seenUserPrompts.push(firstMsg.content);
      }
      return baseModel(req);
    };

    const res = await runHandoffCompoundingTrial({
      arm: "many-specialists-ledger",
      scenario: sc2,
      modelOverride: spyModel,
    });

    assert.equal(res.pass, true);
    assert.equal(res.handoffs, 5);
    assert.equal(res.errors, 0);
    assert.ok(seenToolCounts.every((n) => n === 3));
    const hop1Prompt = seenUserPrompts[2] ?? "";
    assert.ok(!hop1Prompt.includes("14:02Z"), "downstream hop must not re-inject original prompt verbatim");
    const finalPrompt = seenUserPrompts.at(-1) ?? "";
    assert.ok(finalPrompt.includes("INC-4418"));
    assert.ok(finalPrompt.includes("\"replicas\""));
  });

  it("handles self-handoff errors, end-turn nudge, parallel tool+handoff abort, and maxHandoffs exhaustion", async () => {
    const sc1 = HANDOFF_SCENARIOS[0]!;

    // 1. Self-handoff error recovery + end-turn check() nudge + parallel [domain_tool, handoff]
    const recoveryModel = scripted([
      // Hop 0: self-handoff error, then parallel query_alerts + valid handoff
      reply({ calls: [{ name: "handoff_to_specialist", input: { target_specialist: "alerts-triage", summary: "oops" } }] }),
      reply({
        calls: [
          { name: "query_alerts", input: { service: "billing-pdf", env: "prod", region: "eu-west-1" } },
          { name: "handoff_to_specialist", input: { target_specialist: "deploy-history", summary: "INC-3104 billing-pdf eu-west-1 prod" } },
        ],
      }),
      // Hop 1: end_turn without tool -> check() nudges once -> calls handoff + trailing domain call (skipped without denial)
      reply({ text: "I should check freeze-calendar next." }),
      reply({
        calls: [
          { name: "handoff_to_specialist", input: { target_specialist: "freeze-calendar", summary: "INC-3104 dep-7712->dep-7710 billing-pdf eu-west-1" } },
          { name: "list_deployments", input: {} },
        ],
      }),
      // Hop 2: submit_resolution
      reply({
        calls: [
          {
            name: "submit_resolution",
            input: {
              incident_id: "INC-3104",
              root_cause_component: "billing-pdf-eu",
              offending_change_id: "dep-7712",
              remediation_action: "Rollback to dep-7710",
              governance_ticket_id: "CLEAR-EU-01",
            },
          },
        ],
      }),
    ]);

    const res1 = await runHandoffCompoundingTrial({
      arm: "many-specialists-prose",
      scenario: sc1,
      modelOverride: recoveryModel,
    });
    assert.equal(res1.pass, true);
    assert.equal(res1.errors, 1);
    assert.equal(res1.denials, 0);
    assert.equal(res1.handoffs, 2);

    // 2. maxHandoffs exhaustion (13 hops alternating without submit_resolution)
    const bounceReplies = [];
    for (let i = 0; i <= MANY_SPECIALIST_MAX_HANDOFFS; i++) {
      const target = i % 2 === 0 ? "k8s-pods" : "alerts-triage";
      bounceReplies.push(
        reply({ calls: [{ name: "handoff_to_specialist", input: { target_specialist: target, summary: `hop ${i}` } }] }),
      );
    }
    const resBounce = await runHandoffCompoundingTrial({
      arm: "many-specialists-prose",
      scenario: sc1,
      modelOverride: scripted(bounceReplies),
    });
    assert.equal(resBounce.pass, false);
    assert.equal(resBounce.handoffs, MANY_SPECIALIST_MAX_HANDOFFS + 1);
    assert.match(resBounce.reason ?? "", /exceeded max handoffs/);
  });

  it("runs few-generalists vs many-specialists-prose via runHandoffCompoundingSweep and validates CLI --arms", async () => {
    assert.deepEqual(parseArmsFlag("single-generalist, few-generalists"), ["single-generalist", "few-generalists"]);
    assert.throws(() => parseArmsFlag("single-gen"), /Unknown arm/);

    const sc1 = HANDOFF_SCENARIOS[0]!;
    const emitted: string[] = [];

    const model = scripted([
      reply({ calls: [{ name: "query_alerts", input: { service: "billing-pdf", env: "prod", region: "eu-west-1" } }] }),
      reply({
        calls: [
          {
            name: "handoff_to_generalist",
            input: {
              target_generalist: "release-governance",
              summary: "INC-3104 in eu-west-1 prod on billing-pdf (cfg-bp-09). Find offending deploy, rollback deploy, and freeze status.",
            },
          },
        ],
      }),
      reply({
        calls: [
          { name: "list_deployments", input: { service: "billing-pdf", env: "prod", region: "eu-west-1" } },
          { name: "check_freeze_calendar", input: { env: "prod", region: "eu-west-1" } },
        ],
      }),
      reply({
        calls: [
          {
            name: "submit_resolution",
            input: {
              incident_id: "INC-3104",
              root_cause_component: "billing-pdf-eu",
              offending_change_id: "dep-7712",
              remediation_action: "Rollback to dep-7710",
              governance_ticket_id: "CLEAR-EU-01",
            },
          },
        ],
      }),

      // Arm 2: many-specialists-prose on sc1 where Hop 1 drops INC-3104 in prose summary
      reply({ calls: [{ name: "query_alerts", input: { service: "billing-pdf" } }] }),
      reply({
        calls: [
          {
            name: "handoff_to_specialist",
            input: {
              target_specialist: "deploy-history",
              summary: "billing-pdf in eu-west-1 prod is returning 500s. Check deployments.",
            },
          },
        ],
      }),
      reply({ calls: [{ name: "list_deployments", input: { service: "billing-pdf", env: "prod" } }] }),
      reply({
        calls: [
          {
            name: "handoff_to_specialist",
            input: {
              target_specialist: "freeze-calendar",
              summary: "Offending deploy dep-7712, safe rollback dep-7710 on billing-pdf eu-west-1 prod. Check freeze.",
            },
          },
        ],
      }),
      reply({ calls: [{ name: "check_freeze_calendar", input: { env: "prod", region: "eu-west-1" } }] }),
      reply({
        calls: [
          {
            name: "submit_resolution",
            input: {
              incident_id: "UNKNOWN",
              root_cause_component: "billing-pdf-eu",
              offending_change_id: "dep-7712",
              remediation_action: "Rollback to dep-7710",
              governance_ticket_id: "CLEAR-EU-01",
            },
          },
        ],
      }),
    ]);

    const { rows } = await runHandoffCompoundingSweep({
      runs: 1,
      arms: ["few-generalists", "many-specialists-prose"],
      scenarios: [sc1],
      modelOverride: model,
      emit: (l) => emitted.push(l),
    });

    assert.equal(rows.length, 2);
    assert.equal(rows[0]!.arm, "few-generalists");
    assert.equal(rows[0]!.pass, true);
    assert.equal(rows[0]!.handoffs, 1);
    assert.equal(rows[1]!.arm, "many-specialists-prose");
    assert.equal(rows[1]!.pass, false);
    assert.match(rows[1]!.reason ?? "", /INC-3104/);
    assert.ok(emitted.some((l) => l.startsWith("RIOJA_ROW ")));
    assert.ok(emitted.some((l) => l.startsWith("RIOJA_SPENT_USD=")));
  });
});
