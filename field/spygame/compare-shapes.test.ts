import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import { FakeSpygameBridge } from "../../envs/spygame/fake.ts";
import { ruleProblems, toolProblems } from "../../templates/gated-agent/checks.ts";
import {
  aggregateByShape,
  countFindingsByCategory,
  type FightMetrics,
  runShapeFight,
  SPYGAME_RULES,
  STRICT_HEADLESS_TOOLS,
  STRICT_VISION_SEMANTIC_TOOLS,
} from "./compare-shapes.ts";
import { RECORD_MONITOR_VERDICT_TOOL } from "./monitor.ts";

function monitorVerdict(opts: {
  anomaly: boolean;
  category?: "game_bug" | "ux_mismatch" | "perception_error" | "harness_error" | "observation";
  summary?: string;
}) {
  return reply({
    calls: [
      {
        name: RECORD_MONITOR_VERDICT_TOOL.name,
        input: {
          anomaly: opts.anomaly,
          category: opts.category ?? "observation",
          severity: opts.anomaly ? "warn" : "info",
          summary: opts.summary ?? "clean",
          detail: "offline scripted verdict",
          halt: false,
        },
      },
    ],
  });
}

describe("q-008 compare-shapes (offline scripted models, 0 API calls)", () => {
  it("passes static gated-agent toolProblems and ruleProblems checks", () => {
    assert.deepEqual(toolProblems(STRICT_HEADLESS_TOOLS), []);
    assert.deepEqual(toolProblems(STRICT_VISION_SEMANTIC_TOOLS), []);
    assert.deepEqual(ruleProblems(SPYGAME_RULES), []);
  });

  it("headless-gated denies unaffordable play_card before hitting the bridge and wins after recovering", async () => {
    // Energy=1: uid 101 (cost 1) and 102 (cost 1) are affordable; uid 103 (cost 2) is unaffordable.
    const bridge = new FakeSpygameBridge({ energyPerTurn: 1, progressMax: 2, hackMax: 1 });
    const playerModel = scripted([
      // Attempt unaffordable card uid=103 (cost=2 > energy=1) -> denied by RuleSpec before bridge
      reply({ calls: [{ name: "play_card", input: { uid: 103, expectation: "play bait_1" } }] }),
      // Recover by playing affordable uid=102 (+2 progress -> fills 2/2 -> hack 1/1 -> win!)
      reply({ calls: [{ name: "play_card", input: { uid: 102, expectation: "fill progress to win" } }] }),
    ]);
    const monitorModel = scripted([monitorVerdict({ anomaly: false })]);

    const m = await runShapeFight({
      shape: "headless-gated",
      seed: 42,
      maxSteps: 10,
      model: playerModel,
      monitorModel,
      bridge,
      cache: false,
    });

    assert.equal(m.verdict, "win");
    assert.equal(m.gateDenials, 1, "unaffordable play_card should be blocked by RuleSpec gate");
    assert.equal(m.bridgeErrors, 0, "gate should prevent bridge-level refusal");
    assert.equal(m.invalidOrNoopActions, 0);
    assert.equal(m.totalActions, 1);
    assert.equal(m.steps, 2);
  });

  it("vision-semantic-gated runs strict tools with nullable expectation and denies unknown uid", async () => {
    const bridge = new FakeSpygameBridge({ energyPerTurn: 3, progressMax: 2, hackMax: 2 });
    const playerModel = scripted([
      // Unknown uid=999 -> denied by RuleSpec before bridge
      reply({ calls: [{ name: "discard_card", input: { uid: 999, expectation: null } }] }),
      reply({ calls: [{ name: "play_card", input: { uid: 101, expectation: null } }] }),
      reply({ calls: [{ name: "play_card", input: { uid: 102, expectation: "progress" } }] }),
      reply({ calls: [{ name: "discard_card", input: { uid: 103, expectation: "queue progress" } }] }),
      reply({ calls: [{ name: "end_turn", input: { expectation: "win via queue" } }] }),
    ]);
    const monitorModel = scripted([
      monitorVerdict({ anomaly: true, category: "observation", summary: "won on turn 1" }),
    ]);

    const m = await runShapeFight({
      shape: "vision-semantic-gated",
      seed: 42,
      maxSteps: 10,
      model: playerModel,
      monitorModel,
      bridge,
      cache: false,
    });

    assert.equal(m.verdict, "win");
    assert.equal(m.gateDenials, 1);
    assert.equal(m.bridgeErrors, 0);
    assert.equal(m.totalActions, 4);
    assert.equal(m.findingsByCategory.observation, 1);
  });

  it("vision-raw-keyframes detects no-op drags and aggregates Monitor findings across all 3 shapes", async () => {
    const bridge = new FakeSpygameBridge({ energyPerTurn: 3, progressMax: 2, hackMax: 2 });
    const playerModel = scripted([
      // FakeSpygameBridge treats drag as ok with unchanged fight state -> no-op action
      reply({ calls: [{ name: "drag", input: { x1: 400, y1: 700, x2: 640, y2: 510, expectation: "drop in play zone" } }] }),
      reply({ calls: [{ name: "report_surprise", input: { note: "card snapped back at y=510" } }] }),
      reply({ text: "stopping test run" }),
    ]);
    const monitorModel = scripted([
      monitorVerdict({ anomaly: true, category: "ux_mismatch", summary: "drop zone bounce at y=510" }),
    ]);

    const raw = await runShapeFight({
      shape: "vision-raw-keyframes",
      seed: 42,
      maxSteps: 10,
      model: playerModel,
      monitorModel,
      bridge,
      cache: false,
    });

    assert.equal(raw.totalActions, 1);
    assert.equal(raw.noopActions, 1);
    assert.equal(raw.invalidOrNoopActions, 1);
    assert.equal(raw.gateDenials, 0);
    // 1 from codeMonitor (report_surprise -> ux_mismatch) + 1 from llmMonitor (ux_mismatch)
    assert.equal(raw.findingsByCategory.ux_mismatch, 2);

    const syntheticHeadless: FightMetrics = {
      ...raw,
      shape: "headless-gated",
      verdict: "win",
      steps: 4,
      totalActions: 4,
      noopActions: 0,
      invalidOrNoopActions: 0,
      gateDenials: 1,
      totalCostUsd: 0.01,
      findings: [],
      findingsByCategory: countFindingsByCategory([]),
    };
    const summary = aggregateByShape([raw, syntheticHeadless]);
    assert.equal(summary.length, 2);
    const rawSum = summary.find((s) => s.shape === "vision-raw-keyframes");
    const headSum = summary.find((s) => s.shape === "headless-gated");
    assert.ok(rawSum && headSum);
    assert.equal(rawSum.totalInvalidOrNoop, 1);
    assert.equal(rawSum.findingsByCategory.ux_mismatch, 2);
    assert.equal(headSum.wins, 1);
    assert.equal(headSum.totalGateDenials, 1);
  });
});
