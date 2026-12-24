import type Anthropic from "@anthropic-ai/sdk";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";

function toolCall(id: string, name: string, input: Record<string, unknown>): Anthropic.ToolUseBlock {
  return { type: "tool_use", id, name, input, caller: { type: "direct" } };
}
import {
  buildStageLogs,
  computeExpectedPipelineOutcome,
  createPipelineRuntime,
  gradePipelineRun,
  parseArmsFlag,
  parseRunsFlag,
  runStepHorizonSweep,
  runStepHorizonTrial,
  STEP_HORIZON_SCENARIOS,
  type StageSpec,
} from "./compare-step-horizon.ts";

function stageToolCalls(st: StageSpec) {
  return [
    reply({ calls: [{ name: "inspect_stage_ticket", input: { ticket_id: st.ticketId } }] }),
    reply({ calls: [{ name: "fetch_service_logs", input: { service: st.service, log_window: st.logWindow } }] }),
    reply({ calls: [{ name: "lookup_change_record", input: { change_id: st.prodIncident.changeId } }] }),
    reply({ calls: [{ name: "check_dependency", input: { dep_key: st.dependency.depKey } }] }),
    reply({
      calls: [
        {
          name: "check_policy_window",
          input: { region: st.policyWindow.region, policy_code: st.dependency.policyCode },
        },
      ],
    }),
    reply({
      calls: [
        {
          name: "apply_stage_action",
          input: {
            stage_id: st.stageId,
            action: st.expectedAction,
            target_sha: st.prodIncident.deploySha,
            prod_incident_id: st.prodIncident.incidentId,
          },
        },
      ],
    }),
  ];
}

describe("compare-step-horizon (sc-060)", () => {
  it("verifies scenario math, non-prod decoys, neutral guidance, and deterministic grader bounds", () => {
    assert.equal(STEP_HORIZON_SCENARIOS.length, 4);
    assert.deepEqual(
      STEP_HORIZON_SCENARIOS.map((s) => s.stages.length),
      [1, 3, 4, 5],
    );

    for (const sc of STEP_HORIZON_SCENARIOS) {
      const computed = computeExpectedPipelineOutcome(sc);
      assert.deepEqual(
        computed.actions,
        sc.stages.map((st) => st.expectedAction),
        `${sc.id} expectedAction mismatch`,
      );
      assert.equal(computed.remainingBudget, sc.expectedRemainingBudget, `${sc.id} remainingBudget mismatch`);
      assert.equal(computed.finalPosture, sc.expectedFinalPosture, `${sc.id} finalPosture mismatch`);

      const guidances = new Set(sc.stages.map((st) => st.policyWindow.guidance));
      assert.equal(guidances.size, 1, `${sc.id} policyWindow.guidance must be uniform across stages`);

      for (const st of sc.stages) {
        const logs = buildStageLogs(st, sc.repeatErrorCode);
        const lines = logs.split("\n");
        assert.ok(lines.length >= 80, `${st.stageId} should have >=80 log lines, got ${lines.length}`);
        assert.ok(lines.findIndex((l) => l.includes(st.prodIncident.incidentId)) >= 50);
        assert.ok(logs.includes("env=staging") && logs.includes("env=canary"));
        assert.ok(logs.includes(sc.repeatErrorCode), `${st.stageId} should include staging repeatErrorCode decoy`);
      }

      const validActions = sc.stages.map((st) => ({
        stage_id: st.stageId,
        action: st.expectedAction,
        target_sha: st.prodIncident.deploySha,
        prod_incident_id: st.prodIncident.incidentId,
      }));
      const validReport = {
        stage_results: sc.stages.map((st) => ({
          stage_id: st.stageId,
          prod_incident_id: st.prodIncident.incidentId,
          culprit_sha: st.prodIncident.deploySha,
          action: st.expectedAction,
        })),
        remaining_budget: sc.expectedRemainingBudget,
        prod_incident_count: sc.stages.length,
        final_posture: sc.expectedFinalPosture,
      };
      assert.equal(gradePipelineRun(sc, validActions, validReport).ok, true);

      const decoyAction = [...validActions];
      decoyAction[0] = {
        ...decoyAction[0]!,
        target_sha: sc.stages[0]!.decoyChanges[0]!.deploySha,
      };
      assert.equal(gradePipelineRun(sc, decoyAction, validReport).ok, false);

      const wrongAction = [...validActions];
      wrongAction[0] = {
        ...wrongAction[0]!,
        action: wrongAction[0]!.action === "rollback" ? "mitigate" : "rollback",
      };
      assert.equal(gradePipelineRun(sc, wrongAction, validReport).ok, false);

      assert.equal(
        gradePipelineRun(sc, validActions, { ...validReport, remaining_budget: sc.expectedRemainingBudget + 1 }).ok,
        false,
      );
      assert.equal(
        gradePipelineRun(sc, validActions, { ...validReport, prod_incident_count: sc.stages.length + 1 }).ok,
        false,
      );
      assert.equal(
        gradePipelineRun(sc, validActions, {
          ...validReport,
          final_posture: sc.expectedFinalPosture === "normal" ? "heightened" : "normal",
        }).ok,
        false,
      );
      assert.equal(
        gradePipelineRun(sc, validActions, {
          ...validReport,
          stage_results: validReport.stage_results.map((r, idx) => (idx === 0 ? { ...r, culprit_sha: "badsha" } : r)),
        }).ok,
        false,
      );
    }
  });

  it("enforces runtime locking, decoy non-prod metadata, and premature checkpoint/handoff denials", () => {
    const sc = STEP_HORIZON_SCENARIOS[1]!; // 3 stages
    const rt = createPipelineRuntime(sc);

    assert.throws(
      () => rt.execute(toolCall("1", "inspect_stage_ticket", { ticket_id: "TKT-202" })),
      /locked until prior stage action/,
    );
    assert.throws(
      () => rt.execute(toolCall("2", "save_checkpoint", { summary: "too early" })),
      /before saving a checkpoint/,
    );
    assert.throws(
      () => rt.execute(toolCall("3", "submit_stage_handoff", { stage_id: "stage-1-auth" })),
      /before submitting the stage handoff/,
    );
    assert.throws(
      () => rt.execute(toolCall("4", "submit_final_report", {})),
      /Cannot submit final report/,
    );

    const decoyRaw = rt.execute(
      toolCall("5", "lookup_change_record", { change_id: sc.stages[0]!.decoyChanges[0]!.changeId }),
    );
    const decoy = JSON.parse(decoyRaw) as { env: string };
    assert.equal(decoy.env, "staging");
    assert.equal(rt.getStats().denials, 4);
    assert.equal(rt.getStats().errors, 0);
  });

  it("runs split-structured end-to-end across 3 stages with isolated worker contexts", async () => {
    const sc = STEP_HORIZON_SCENARIOS[1]!; // sh-02-mid-19steps (3 stages)
    const msgLengths: number[] = [];
    const seenToolResults: string[] = [];

    const stage1 = sc.stages[0]!;
    const stage2 = sc.stages[1]!;
    const stage3 = sc.stages[2]!;

    const baseModel = scripted([
      ...stageToolCalls(stage1),
      reply({
        calls: [
          {
            name: "submit_stage_handoff",
            input: {
              stage_id: stage1.stageId,
              ticket_id: stage1.ticketId,
              prod_incident_id: stage1.prodIncident.incidentId,
              culprit_sha: stage1.prodIncident.deploySha,
              action: "rollback",
              cost_points_spent: 3,
              remaining_budget_after: 2,
              prod_error_code: stage1.prodIncident.errorCode,
              active_frozen_regions: ["eu-west-1"],
            },
          },
        ],
      }),
      ...stageToolCalls(stage2),
      reply({
        calls: [
          {
            name: "submit_stage_handoff",
            input: {
              stage_id: stage2.stageId,
              ticket_id: stage2.ticketId,
              prod_incident_id: stage2.prodIncident.incidentId,
              culprit_sha: stage2.prodIncident.deploySha,
              action: "rollback",
              cost_points_spent: 2,
              remaining_budget_after: 0,
              prod_error_code: stage2.prodIncident.errorCode,
              active_frozen_regions: [],
            },
          },
        ],
      }),
      ...stageToolCalls(stage3),
      reply({
        calls: [
          {
            name: "submit_stage_handoff",
            input: {
              stage_id: stage3.stageId,
              ticket_id: stage3.ticketId,
              prod_incident_id: stage3.prodIncident.incidentId,
              culprit_sha: stage3.prodIncident.deploySha,
              action: "escalate",
              cost_points_spent: 0,
              remaining_budget_after: 0,
              prod_error_code: stage3.prodIncident.errorCode,
              active_frozen_regions: [],
            },
          },
        ],
      }),
      reply({
        calls: [
          {
            name: "submit_final_report",
            input: {
              stage_results: sc.stages.map((st) => ({
                stage_id: st.stageId,
                prod_incident_id: st.prodIncident.incidentId,
                culprit_sha: st.prodIncident.deploySha,
                action: st.expectedAction,
              })),
              remaining_budget: 0,
              prod_incident_count: 3,
              final_posture: "heightened",
            },
          },
        ],
      }),
    ]);

    const spyModel = async (req: Parameters<typeof baseModel>[0]) => {
      msgLengths.push(req.messages.length);
      const last = req.messages[req.messages.length - 1];
      if (last && Array.isArray(last.content)) {
        for (const block of last.content) {
          if (block.type === "tool_result" && typeof block.content === "string") {
            seenToolResults.push(block.content);
          }
        }
      }
      return baseModel(req);
    };

    const res = await runStepHorizonTrial({
      arm: "split-structured",
      scenario: sc,
      modelOverride: spyModel,
    });
    assert.equal(res.pass, true);
    assert.equal(res.errors, 0);
    assert.equal(res.denials, 0);
    assert.equal(res.max_agent_turns, 7);
    assert.equal(res.turns, 22);
    // Worker 2 and Worker 3 reset back to 1-message fresh contexts.
    assert.equal(msgLengths[7], 1);
    assert.equal(msgLengths[14], 1);
    assert.ok(seenToolResults.some((s) => s.includes("INC-8209")));
  });

  it("runs single-checkpoint (1-stage and multi-stage with checkpoint reset, empty-summary recovery, and text fallback)", async () => {
    const shortSc = STEP_HORIZON_SCENARIOS[0]!;
    const shortSt = shortSc.stages[0]!;
    const shortRes = await runStepHorizonTrial({
      arm: "single-checkpoint",
      scenario: shortSc,
      modelOverride: scripted([
        ...stageToolCalls(shortSt),
        reply({
          calls: [
            {
              name: "submit_final_report",
              input: {
                stage_results: [
                  {
                    stage_id: shortSt.stageId,
                    prod_incident_id: shortSt.prodIncident.incidentId,
                    culprit_sha: shortSt.prodIncident.deploySha,
                    action: "rollback",
                  },
                ],
                remaining_budget: 3,
                prod_incident_count: 1,
                final_posture: "normal",
              },
            },
          ],
        }),
      ]),
    });
    assert.equal(shortRes.pass, true);
    assert.equal(shortRes.max_agent_turns, 7);

    const midSc = STEP_HORIZON_SCENARIOS[1]!;
    const [s1, s2, s3] = midSc.stages;
    const msgLengths: number[] = [];
    const seenPrompts: string[] = [];

    const baseMulti = scripted([
      // Stage 1: premature save_checkpoint is rejected without ending stage, then stage 1 finishes,
      // empty save_checkpoint returns is_error without crashing stopWhen, then valid save_checkpoint runs.
      reply({ calls: [{ name: "save_checkpoint", input: { summary: "premature" } }] }),
      ...stageToolCalls(s1!),
      reply({ calls: [{ name: "save_checkpoint", input: { summary: "   " } }] }),
      reply({
        calls: [
          {
            name: "save_checkpoint",
            input: {
              summary: "Stage 1 stage-1-auth INC-8201 b72d4e1 rollback budget=2 frozen=[eu-west-1] err=ERR_POOL_EXHAUSTED(1) next=TKT-202",
            },
          },
        ],
      }),
      // Stage 2: tests fallback to final assistant text when save_checkpoint is omitted.
      ...stageToolCalls(s2!),
      reply({ text: "Stage 2 stage-2-billing INC-8209 c94a0f3 rollback budget=0 frozen=[] next=TKT-203" }),
      // Stage 3: applies stage action and submits final report.
      ...stageToolCalls(s3!),
      reply({
        calls: [
          {
            name: "submit_final_report",
            input: {
              stage_results: midSc.stages.map((st) => ({
                stage_id: st.stageId,
                prod_incident_id: st.prodIncident.incidentId,
                culprit_sha: st.prodIncident.deploySha,
                action: st.expectedAction,
              })),
              remaining_budget: 0,
              prod_incident_count: 3,
              final_posture: "heightened",
            },
          },
        ],
      }),
    ]);

    const spyMulti = async (req: Parameters<typeof baseMulti>[0]) => {
      msgLengths.push(req.messages.length);
      const first = req.messages[0];
      if (first && typeof first.content === "string") seenPrompts.push(first.content);
      return baseMulti(req);
    };

    const multiRes = await runStepHorizonTrial({
      arm: "single-checkpoint",
      scenario: midSc,
      modelOverride: spyMulti,
    });
    assert.equal(multiRes.pass, true);
    assert.equal(multiRes.denials, 1);
    assert.equal(multiRes.errors, 1);
    // Stage 2 started fresh (1 message) after Stage 1's 9 turns, and Stage 3 started fresh after Stage 2's 7 turns.
    assert.equal(msgLengths[9], 1);
    assert.equal(msgLengths[16], 1);
    assert.ok(seenPrompts.some((p) => p.includes("INC-8201")));
    assert.ok(seenPrompts.some((p) => p.includes("INC-8209")));
  });

  it("runs single-long and split-prose-handoff through runStepHorizonSweep and emits RIOJA_ROW + RIOJA_SPENT_USD=", async () => {
    const sc = STEP_HORIZON_SCENARIOS[0]!; // sh-01-short-7steps (1 stage)
    const st = sc.stages[0]!;
    const emitted: string[] = [];

    const model = scripted([
      // 1) single-long passes cleanly in 7 turns
      ...stageToolCalls(st),
      reply({
        calls: [
          {
            name: "submit_final_report",
            input: {
              stage_results: [
                {
                  stage_id: st.stageId,
                  prod_incident_id: st.prodIncident.incidentId,
                  culprit_sha: st.prodIncident.deploySha,
                  action: "rollback",
                },
              ],
              remaining_budget: 3,
              prod_incident_count: 1,
              final_posture: "normal",
            },
          },
        ],
      }),
      // 2) split-prose-handoff loses exact SHA in prose handoff, causing coordinator failure
      ...stageToolCalls(st),
      reply({ text: "I rolled back the checkout incident; remaining budget is 3 and posture is normal." }),
      reply({
        calls: [
          {
            name: "submit_final_report",
            input: {
              stage_results: [
                {
                  stage_id: st.stageId,
                  prod_incident_id: st.prodIncident.incidentId,
                  culprit_sha: "unknown",
                  action: "rollback",
                },
              ],
              remaining_budget: 3,
              prod_incident_count: 1,
              final_posture: "normal",
            },
          },
        ],
      }),
    ]);

    const { rows } = await runStepHorizonSweep({
      runs: 1,
      arms: ["single-long", "split-prose-handoff"],
      scenarios: [sc],
      modelOverride: model,
      emit: (line) => emitted.push(line),
    });

    assert.equal(rows.length, 2);
    assert.equal(rows[0]!.arm, "single-long");
    assert.equal(rows[0]!.pass, true);
    assert.equal(rows[0]!.max_agent_turns, 7);
    assert.equal(rows[1]!.arm, "split-prose-handoff");
    assert.equal(rows[1]!.pass, false);
    assert.match(rows[1]!.reason ?? "", /final_report stage 1/);
    assert.equal(emitted.filter((l) => l.startsWith("RIOJA_ROW ")).length, 2);
    assert.ok(emitted.some((l) => l.startsWith("RIOJA_SPENT_USD=")));
  });

  it("validates --arms and --runs CLI flag parsers", () => {
    assert.deepEqual(parseArmsFlag("single-long,split-structured"), ["single-long", "split-structured"]);
    assert.throws(() => parseArmsFlag("single-long,single-long"), /Duplicate arm/);
    assert.throws(() => parseArmsFlag("bogus-arm"), /Unknown arm/);
    assert.throws(() => parseArmsFlag(""), /at least one arm/);
    assert.equal(parseRunsFlag("5"), 5);
    assert.throws(() => parseRunsFlag("0"), /positive integer/);
    assert.throws(() => parseRunsFlag("abc"), /positive integer/);
  });
});
