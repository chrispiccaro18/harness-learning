import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { REPO_TASKS } from "../../envs/repo-ops/world.ts";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import { runRepoOpsTaskArm } from "./compare-repo-ops.ts";

describe("scripts/sweeps/compare-repo-ops (offline fake model)", () => {
  it("handles read-only plan phase -> execute phase and cannot_answer declines", async () => {
    const unsolvable = REPO_TASKS.find((t) => t.id === "ro-05-unsolvable-external-dep")!;
    const model = scripted([
      reply({
        calls: [
          {
            name: "cannot_answer",
            input: { reason: "No Stripe SDK or STRIPE_WEBHOOK_SECRET in repo", missing: "Stripe SDK and secret" },
          },
        ],
      }),
    ]);
    const res = await runRepoOpsTaskArm({ arm: "haiku-plan", task: unsolvable, modelOverride: model });
    assert.equal(res.pass, true, res.output);
    assert.equal(res.declined, true);
    assert.equal(res.turns, 1);
  });
});
