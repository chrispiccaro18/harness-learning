import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { FakeSpygameBridge } from "../../envs/spygame/fake.ts";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import { parseSweepLog } from "../../scripts/rioja/report.ts";
import { runMonitorFight, seedsFromArgs } from "./compare-monitor.ts";
import { RECORD_MONITOR_VERDICT_TOOL } from "./monitor.ts";

function monitorVerdict(anomaly: boolean) {
  return reply({
    calls: [
      {
        name: RECORD_MONITOR_VERDICT_TOOL.name,
        input: {
          anomaly,
          category: "observation",
          severity: anomaly ? "warn" : "info",
          summary: anomaly ? "noticed anomaly" : "clean",
          detail: "offline scripted verdict",
          halt: false,
        },
      },
    ],
  });
}

describe("spygame S-05 Surface A monitor cadence comparison", () => {
  it("seedsFromArgs maps --runs N to deterministic seeds 42..42+N-1 and honors explicit --seeds", () => {
    assert.deepEqual(seedsFromArgs(undefined, "5"), [42, 43, 44, 45, 46]);
    assert.deepEqual(seedsFromArgs("100,101", "5"), [100, 101]);
  });

  it("code-only makes 0 monitor calls, triggered skips clean mid-fight steps, and always calls monitor on every step", async () => {
    const playTwoSteps = () =>
      scripted([
        reply({ calls: [{ name: "play_card", input: { uid: 101, expectation: "advance progress" } }] }),
        reply({ calls: [{ name: "play_card", input: { uid: 102, expectation: "fill progress to win" } }] }),
      ]);
    const makeBridge = () => new FakeSpygameBridge({ energyPerTurn: 2, progressMax: 3, hackMax: 1 });

    const codeOnly = await runMonitorFight({
      arm: "code-only-monitor",
      seed: 42,
      maxSteps: 10,
      model: playTwoSteps(),
      monitorModel: scripted([monitorVerdict(true), monitorVerdict(true)]),
      bridge: makeBridge(),
      cache: false,
    });
    assert.equal(codeOnly.verdict, "win");
    assert.equal(codeOnly.monitorCalls, 0);

    const triggered = await runMonitorFight({
      arm: "triggered-monitor",
      seed: 42,
      maxSteps: 10,
      model: playTwoSteps(),
      monitorModel: scripted([monitorVerdict(false), monitorVerdict(false)]),
      bridge: makeBridge(),
      cache: false,
    });
    assert.equal(triggered.verdict, "win");
    assert.equal(triggered.monitorCalls, 1);

    const always = await runMonitorFight({
      arm: "always-monitor",
      seed: 42,
      maxSteps: 10,
      model: playTwoSteps(),
      monitorModel: scripted([monitorVerdict(true), monitorVerdict(true)]),
      bridge: makeBridge(),
      cache: false,
    });
    assert.equal(always.verdict, "win");
    assert.equal(always.monitorCalls, 2);
    assert.equal(always.findingsByCategory.observation, 2);
  });

  it("emitted S-05 log lines parse cleanly through rioja Stage 4 parseSweepLog", () => {
    const sample = [
      "harness version adaa8b0baca2 (built)",
      "S-05 Spygame Surface A monitor comparison: seeds=[42] arms=[triggered-monitor,always-monitor] mode=fight row=1 maxSteps=30 maxUsd=$2.00 player=claude-haiku-5-5 monitor=claude-haiku-5-5",
      "seed=42 arm=triggered-monitor  verdict=win        steps= 8 turns= 3 acts= 8 invalid=0/8 denials=0 cost=$0.0040(p=$0.0040,m=$0.0000/0c) wall=6.2s findings=bug:0/ux:0/per:0/har:0/obs:0",
      "seed=42 arm=always-monitor     verdict=win        steps= 8 turns= 3 acts= 8 invalid=0/8 denials=0 cost=$0.0085(p=$0.0040,m=$0.0045/8c) wall=11.4s findings=bug:0/ux:0/per:0/har:0/obs:3",
      "RIOJA_SPENT_USD=0.0125",
    ].join("\n");
    const parsed = parseSweepLog(sample, "spain");
    assert.equal(parsed.header.leadModel, "claude-haiku-5-5");
    assert.equal(parsed.header.harnessVersion, "adaa8b0baca2");
    assert.equal(parsed.header.totalUsd, 0.0125);
    assert.equal(parsed.rows.length, 2);
    assert.equal(parsed.rows[1]!.spygame?.findings.observation, 3);
  });
});
