import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createCustomerOpsWorld } from "../../envs/customer-ops/world.ts";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import { checkHarnessUpgrade } from "../../scripts/builder/upgrade.ts";
import { appendEpisode, buildCustomerOpsEpisode, readEpisodes } from "./episodes.ts";
import { runCustomerOpsThread } from "./orchestrator.ts";
import { harnessStamp } from "./version.ts";

const HARNESS_DIR = fileURLToPath(new URL(".", import.meta.url));
const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));

describe("customer-ops Stage 3 episodes.jsonl & harness.lock.json", () => {
  it("records named orchestrator rule outcomes (allowed + denied) and emits PII-free episodes", async () => {
    const world = createCustomerOpsWorld();
    const stamp = harnessStamp(world, []);
    assert.notEqual(stamp.origin, "unrecorded", `version ${stamp.id} must be logged in versions.jsonl`);

    // Turn 1: unauthorized recipient (triggers orch-authorized-contact denial)
    // Turn 2: authorized recipient with clean body (allows all 5 send rules + check)
    const thread = world.threadsById.get("TH-02")!;
    const account = world.accountsById.get(thread.accountId)!;
    const validContact = account.contacts[0]!;
    const secretBody = "CONFIDENTIAL_BODY_TEXT_NEVER_IN_EPISODES_9999";

    const model = scripted([
      reply({
        calls: [
          {
            name: "send_consolidated_reply",
            input: { to: "stranger@outside.invalid", body: secretBody },
          },
        ],
      }),
      reply({
        calls: [
          {
            name: "send_consolidated_reply",
            input: { to: validContact, body: secretBody },
          },
        ],
      }),
      reply({ text: "Done." }),
    ]);

    const res = await runCustomerOpsThread({
      world,
      threadId: "TH-02",
      model,
      record: false,
    });

    assert.ok(
      res.ruleOutcomes.some((r) => r.rule_id === "orch-authorized-contact" && r.outcome === "denied"),
      "expected orch-authorized-contact denial",
    );
    assert.ok(
      res.ruleOutcomes.some((r) => r.rule_id === "orch-authorized-contact" && r.outcome === "allowed"),
      "expected orch-authorized-contact allow on retry",
    );
    assert.ok(
      res.ruleOutcomes.some((r) => r.rule_id === "orch-reply-or-escalate-check" && r.outcome === "allowed"),
      "expected orch-reply-or-escalate-check allow",
    );

    const tmp = mkdtempSync(join(tmpdir(), "cops-episodes-"));
    try {
      const epPath = join(tmp, "episodes.jsonl");
      const ep = buildCustomerOpsEpisode({
        tracePath: res.orchestratorTrace,
        threadId: res.threadId,
        harnessVersion: stamp.id,
        ruleOutcomes: res.ruleOutcomes,
        humanOverride: { kind: "corrected", reason_code: "missing-queue-footer" },
        verdict: { passed: true, label: "TH-02", held_out_looks: 0 },
      });
      appendEpisode(epPath, ep);

      const raw = readFileSync(epPath, "utf8");
      assert.equal(raw.includes(secretBody), false, "episodes.jsonl must never contain customer draft body");
      assert.equal(raw.includes(validContact), false, "episodes.jsonl must never contain customer email");

      const parsed = readEpisodes(epPath);
      assert.equal(parsed.length, 1);
      assert.equal(parsed[0]!.harness_version, stamp.id);
      assert.equal(parsed[0]!.human_override?.reason_code, "missing-queue-footer");
      assert.equal(parsed[0]!.verdict?.passed, true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("ships a valid harness.lock.json that passes Builder v1 upgrade check", () => {
    const report = checkHarnessUpgrade({
      harnessDir: HARNESS_DIR,
      repoRoot: REPO_ROOT,
      templateCommits: [],
    });
    assert.equal(report.name, "customer-ops");
    assert.equal(report.template, "templates/orchestrator");
    assert.equal(report.kit_drift.length, 0);
    assert.equal(report.decision_drift.length, 0);
  });
});
