import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  CANARY_SUITE,
  evaluateBehaviorCanary,
  evaluateCostCanary,
  planCanarySweep,
  renderCanaryPlanMarkdown,
} from "./canaries.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

describe("Stage 2 Canary Suite", () => {
  it("validates every canary script and guarded guide exists on disk and covers all 13 topic guides", () => {
    assert.equal(CANARY_SUITE.length, 8);
    const guarded = new Set<string>();
    for (const c of CANARY_SUITE) {
      assert.ok(existsSync(join(ROOT, c.script)), `missing canary script ${c.script}`);
      assert.ok(c.guards_guides.length >= 1);
      for (const g of c.guards_guides) {
        assert.ok(existsSync(join(ROOT, g)), `missing guarded guide ${g}`);
        guarded.add(g);
      }
    }
    const topicGuides = readdirSync(join(ROOT, "docs", "guides"))
      .filter((f) => f.endsWith(".md") && f !== "README.md")
      .map((f) => `docs/guides/${f}`);
    for (const g of topicGuides) {
      assert.ok(guarded.has(g), `guide ${g} has no canary in CANARY_SUITE`);
    }
  });

  it("reopens behavior guides only when pass-rate gap clears both >= 15 pp and p < 0.05", () => {
    const c = CANARY_SUITE[0]!;
    // Noise-floor difference (10/10 vs 9/10 -> -10 pp, p > 0.05): do NOT reopen
    const quiet = evaluateBehaviorCanary(c, Array(10).fill(true), [...Array(9).fill(true), false]);
    assert.equal(quiet.reopen, false);

    // Clear regression (10/10 vs 3/10 -> -70 pp, p < 0.01): REOPEN
    const regressed = evaluateBehaviorCanary(c, Array(10).fill(true), [...Array(3).fill(true), ...Array(7).fill(false)]);
    assert.equal(regressed.reopen, true);
    assert.equal(regressed.diff_pp, -70);
    assert.ok(regressed.p_value < 0.05);
  });

  it("reopens cost guides when relative shift >= 25%", () => {
    const c = CANARY_SUITE.find((x) => x.kind === "cost")!;
    assert.equal(evaluateCostCanary(c, 0.74, 0.80).reopen, false); // +8.1%
    const shifted = evaluateCostCanary(c, 0.74, 0.50); // -32.4%
    assert.equal(shifted.reopen, true);
    assert.ok(shifted.shift_pct <= -25);
  });

  it("builds a complete sweep plan with estimated cost under $10", () => {
    const plan = planCanarySweep("claude-haiku-5-6", "claude-haiku-5-5");
    assert.equal(plan.canaries.length, 8);
    assert.equal(plan.est_total_usd, 1.5);
    const md = renderCanaryPlanMarkdown(plan);
    assert.match(md, /claude-haiku-5-6/);
    assert.match(md, /\$1\.50/);
  });
});
