import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import {
  formatToolLogResult,
  HEAD_TRUNCATE_LINES,
  OUTPUT_SPILL_SCENARIOS,
  runOutputSpillSweep,
  runOutputSpillTrial,
  SPILL_THRESHOLD_BYTES,
} from "./compare-output-spilling.ts";

describe("compare-output-spilling (sc-025)", () => {
  it("generates realistic >50 KB logs with needles placed deep past head-truncate", () => {
    for (const sc of OUTPUT_SPILL_SCENARIOS) {
      const bytes = Buffer.byteLength(sc.logText, "utf8");
      const lines = sc.logText.split("\n");
      assert.ok(bytes > 50_000, `${sc.id} should exceed 50 KB, got ${bytes}`);
      assert.ok(lines.length >= 600, `${sc.id} should have >=600 lines, got ${lines.length}`);

      const truncated = formatToolLogResult("head-truncate", sc.service, sc.logText);
      assert.ok(!truncated.output.includes("SEV-1"), `${sc.id} head-truncate must not contain SEV-1 needle`);
      assert.equal(truncated.spilledPath, undefined);

      const spilled = formatToolLogResult("spill-to-file", sc.service, sc.logText);
      assert.equal(spilled.spilledPath, `/outputs/${sc.service}.log`);
      assert.ok(
        Buffer.byteLength(spilled.output, "utf8") < SPILL_THRESHOLD_BYTES,
        `${sc.id} spilled preview must stay under inline cap`,
      );
      assert.ok(spilled.output.includes(`/outputs/${sc.service}.log`));
      assert.ok(HEAD_TRUNCATE_LINES < 100);
    }
  });

  it("runs spill-to-file end-to-end with grep_output across two turns using scripted fake model", async () => {
    const sc = OUTPUT_SPILL_SCENARIOS[0]!;
    const seenToolResults: string[] = [];
    const baseModel = scripted([
      reply({ calls: [{ name: "fetch_service_log", input: { service: "payments-api" } }] }),
      reply({ calls: [{ name: "grep_output", input: { path: "/outputs/payments-api.log", query: "SEV-1" } }] }),
      reply({ text: "Production SEV-1 incident is INC-8492 caused by deploy_sha 9f4c21a." }),
      reply({ calls: [{ name: "grep_output", input: { path: "/outputs/payments-api.log", query: "INC-8492" } }] }),
      reply({ text: "The rollback_ticket for INC-8492 was OPS-3104." }),
    ]);

    const spyModel = async (req: Parameters<typeof baseModel>[0]) => {
      const lastMsg = req.messages[req.messages.length - 1];
      if (lastMsg && Array.isArray(lastMsg.content)) {
        for (const block of lastMsg.content) {
          if (block.type === "tool_result" && typeof block.content === "string") {
            seenToolResults.push(block.content);
          }
        }
      }
      return baseModel(req);
    };

    const res = await runOutputSpillTrial({ arm: "spill-to-file", scenario: sc, modelOverride: spyModel });
    assert.equal(res.pass, true);
    assert.equal(res.tool_calls, 3);
    assert.equal(res.errors, 0);
    assert.ok(seenToolResults[0]!.includes("/outputs/payments-api.log"));
    assert.ok(seenToolResults[1]!.includes("INC-8492"));
    assert.ok(seenToolResults[2]!.includes("OPS-3104"));
  });

  it("fails head-truncate when needle is truncated and emits RIOJA_ROW summary lines", async () => {
    const sc = OUTPUT_SPILL_SCENARIOS[1]!;
    const emitted: string[] = [];
    const model = scripted([
      reply({ calls: [{ name: "fetch_service_log", input: { service: "auth-gateway" } }] }),
      reply({ text: "No SEV-1 incident appears in the truncated output." }),
      reply({ text: "Unable to see the mitigation_flag because the log was truncated." }),
    ]);

    const { rows } = await runOutputSpillSweep({
      runs: 1,
      arms: ["head-truncate"],
      scenarios: [sc],
      modelOverride: model,
      emit: (l) => emitted.push(l),
    });

    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.pass, false);
    assert.match(rows[0]!.reason ?? "", /INC-9107/);
    assert.ok(emitted.some((l) => l.startsWith("RIOJA_ROW ")));
    assert.ok(emitted.some((l) => l.startsWith("RIOJA_SPENT_USD=")));
  });

  it("requires grep_output + read_output_lines chaining on sp-03-checkout-stacktrace", async () => {
    const sc = OUTPUT_SPILL_SCENARIOS.find((s) => s.id === "sp-03-checkout-stacktrace");
    assert.ok(sc, "sp-03-checkout-stacktrace scenario must exist");

    // Verify >30 decoy hits on root_cause_commit so naive grep truncates before the production trace.
    const commitMatches = sc.logText.split("\n").filter((l) => l.includes("root_cause_commit="));
    assert.ok(commitMatches.length > 30, `expected >30 root_cause_commit lines, got ${commitMatches.length}`);
    const sev1Idx = sc.logText.split("\n").findIndex((l) => l.includes("SEV-1"));
    assert.ok(sev1Idx > 500, `SEV-1 line should be deep in log, got line ${sev1Idx + 1}`);
    const sev1Line = sc.logText.split("\n")[sev1Idx]!;
    assert.ok(!sev1Line.includes("4a8e91c") && !sev1Line.includes("RB-4409"), "SEV-1 line alone must not contain answers");

    const seenToolResults: string[] = [];
    const baseModel = scripted([
      reply({ calls: [{ name: "fetch_service_log", input: { service: "checkout-worker" } }] }),
      reply({ calls: [{ name: "grep_output", input: { path: "/outputs/checkout-worker.log", query: "SEV-1" } }] }),
      reply({
        calls: [
          {
            name: "read_output_lines",
            input: { path: "/outputs/checkout-worker.log", start_line: sev1Idx + 1, end_line: sev1Idx + 10 },
          },
        ],
      }),
      reply({ text: "Production SEV-1 root_cause_commit is 4a8e91c on corrupted_shard shard-eu-07." }),
      reply({ text: "The recovery_runbook listed in that trace is RB-4409." }),
    ]);

    const spyModel = async (req: Parameters<typeof baseModel>[0]) => {
      const lastMsg = req.messages[req.messages.length - 1];
      if (lastMsg && Array.isArray(lastMsg.content)) {
        for (const block of lastMsg.content) {
          if (block.type === "tool_result" && typeof block.content === "string") {
            seenToolResults.push(block.content);
          }
        }
      }
      return baseModel(req);
    };

    const res = await runOutputSpillTrial({ arm: "spill-to-file", scenario: sc, modelOverride: spyModel });
    assert.equal(res.pass, true);
    assert.equal(res.tool_calls, 3);
    assert.equal(res.errors, 0);
    assert.ok(seenToolResults[1]!.includes("INC-7731"));
    assert.ok(!seenToolResults[1]!.includes("4a8e91c"));
    assert.ok(seenToolResults[2]!.includes("4a8e91c") && seenToolResults[2]!.includes("RB-4409"));
  });
});
