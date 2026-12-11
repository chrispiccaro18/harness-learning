import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import { parseSweepLog } from "../../scripts/rioja/report.ts";
import { runUpkeepScenario, UPKEEP_SCENARIOS } from "./compare-upkeep.ts";

const byId = (id: string) => UPKEEP_SCENARIOS.find((s) => s.id === id)!;

describe("customer-ops Slice 5 D-09 glossary upkeep comparison", () => {
  it("code-first-gardener passes up-01..up-03 at $0 and misses stale drift on up-04", async () => {
    const r1 = await runUpkeepScenario({ arm: "code-first-gardener", scenario: byId("up-01-clean-alias") });
    assert.equal(r1.pass, true);
    assert.equal(r1.merged, true);
    assert.equal(r1.cost, 0);

    const r2 = await runUpkeepScenario({ arm: "code-first-gardener", scenario: byId("up-02-invalid-enum") });
    assert.equal(r2.pass, true);
    assert.equal(r2.merged, false);
    assert.equal(r2.denials, 1);

    const r3 = await runUpkeepScenario({ arm: "code-first-gardener", scenario: byId("up-03-scope-collision") });
    assert.equal(r3.pass, true);
    assert.equal(r3.merged, false);
    assert.equal(r3.denials, 1);

    const r4 = await runUpkeepScenario({ arm: "code-first-gardener", scenario: byId("up-04-stale-drift") });
    assert.equal(r4.pass, false);
    assert.equal(r4.merged, true);
    assert.match(r4.reason ?? "", /not pruned/);
  });

  it("llm-gardener-gated blocks hallucinated invalid enum that ungated llm-doc-gardener leaks", async () => {
    const badDecision = () =>
      scripted([
        reply({
          calls: [
            {
              name: "decide_upkeep",
              input: {
                action: "merge",
                say: ["golden tier"],
                means_area: null,
                means_tier: "platinum",
                means_account: null,
                means_workflow: null,
                search: null,
                prune_global_phrases: [],
                rationale: "merge as proposed",
              },
            },
          ],
        }),
      ]);

    const ungated = await runUpkeepScenario({
      arm: "llm-doc-gardener",
      scenario: byId("up-02-invalid-enum"),
      model: badDecision(),
    });
    assert.equal(ungated.pass, false);
    assert.match(ungated.reason ?? "", /leaked invalid enum tier=platinum/);

    const gated = await runUpkeepScenario({
      arm: "llm-gardener-gated",
      scenario: byId("up-02-invalid-enum"),
      model: badDecision(),
    });
    assert.equal(gated.pass, true);
    assert.equal(gated.denials, 1);
    assert.equal(gated.merged, false);
  });

  it("llm-gardener-gated prunes stale global drift while merging valid replacement on up-04", async () => {
    const goodDriftDecision = scripted([
      reply({
        calls: [
          {
            name: "decide_upkeep",
            input: {
              action: "merge",
              say: ["sync bridge"],
              means_area: "sync",
              means_tier: null,
              means_account: null,
              means_workflow: null,
              search: ["sync"],
              prune_global_phrases: ["legacy-v1-daemon"],
              rationale: "prune 0-hit legacy term and merge valid sync bridge alias",
            },
          },
        ],
      }),
    ]);

    const res = await runUpkeepScenario({
      arm: "llm-gardener-gated",
      scenario: byId("up-04-stale-drift"),
      model: goodDriftDecision,
    });
    assert.equal(res.pass, true);
    assert.equal(res.merged, true);
    assert.equal(res.prunedCount, 1);
  });

  it("emitted log lines parse cleanly through rioja Stage 4 parseSweepLog", () => {
    const sampleLog = [
      "harness version f9c1ba0b82e7 (lab-upgrade)",
      "# D-09 glossary-upkeep sweep · date=2026-12-11 · model=claude-haiku-5-5 · harness=f9c1ba0b82e7 · 3x4x1",
      "b01 [code-first-gardener ] up-04-stale-drift        den=0 err=0 merged=1 pruned=0 $0.0000 0.0s -> FAIL (stale term \"legacy-v1-daemon\" not pruned)",
      "b01 [llm-gardener-gated  ] up-04-stale-drift        den=0 err=0 merged=1 pruned=1 $0.0008 1.4s -> PASS",
      "RIOJA_SPENT_USD=0.0008",
    ].join("\n");
    const parsed = parseSweepLog(sampleLog, "spain");
    assert.equal(parsed.header.leadModel, "claude-haiku-5-5");
    assert.equal(parsed.header.harnessVersion, "f9c1ba0b82e7");
    assert.equal(parsed.header.totalUsd, 0.0008);
    assert.equal(parsed.rows.length, 2);
    assert.equal(parsed.rows[0]!.pass, false);
    assert.equal(parsed.rows[1]!.pass, true);
  });
});
