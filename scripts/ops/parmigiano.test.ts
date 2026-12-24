import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { type Model, reply, scripted } from "../../kit/anthropic/fakes.ts";
import {
  classifyAnomalyDeterministic,
  parseLlmClassification,
  runParmigiano,
  scanTraceFileForAnomaly,
} from "./parmigiano.ts";

describe("parmigiano failed-trace classifier", () => {
  it("detects tool errors, repeated tool loops, and API errors in streamed trace JSONL", async () => {
    const dir = mkdtempSync(join(tmpdir(), "parmigiano-scan-"));
    try {
      const tracePath = join(dir, "trace-1.jsonl");
      const lines = [
        JSON.stringify({
          request: { model: "gemma4:e4b-lab16k", messages: [{ role: "user", content: "help" }] },
          response: { model: "gemma4:e4b-lab16k", stop_reason: "tool_use", content: [{ type: "tool_use", name: "search_kb" }] },
        }),
        JSON.stringify({
          request: {
            model: "gemma4:e4b-lab16k",
            messages: [
              { role: "user", content: [{ type: "tool_result", is_error: true, content: "Policy denied: cannot edit billing" }] },
            ],
          },
          response: { model: "gemma4:e4b-lab16k", stop_reason: "tool_use", content: [{ type: "tool_use", name: "search_kb" }] },
        }),
        JSON.stringify({
          request: { model: "gemma4:e4b-lab16k", messages: [] },
          response: { model: "gemma4:e4b-lab16k", stop_reason: "tool_use", content: [{ type: "tool_use", name: "search_kb" }] },
        }),
        JSON.stringify({
          request: { model: "gemma4:e4b-lab16k", messages: [] },
          response: { model: "gemma4:e4b-lab16k", stop_reason: "tool_use", content: [{ type: "tool_use", name: "search_kb" }] },
        }),
      ];
      writeFileSync(tracePath, `${lines.join("\n")}\n`, "utf8");

      const anomaly = await scanTraceFileForAnomaly(tracePath, "q-090", "q-090/trace-1.jsonl");
      assert.ok(anomaly);
      assert.equal(anomaly.tool_errors, 1);
      assert.ok(anomaly.signals.includes("tool_error"));
      assert.ok(anomaly.signals.includes("repeated_tool_loop"));
      assert.equal(anomaly.max_consecutive_tool?.name, "search_kb");
      assert.equal(anomaly.max_consecutive_tool?.count, 4);

      const det = classifyAnomalyDeterministic(anomaly);
      assert.equal(det.category, "gate_denial");

      // Varying tool inputs on the same meta-dispatcher name (`call_tool`) should NOT trigger repeated_tool_loop
      const dispatchPath = join(dir, "trace-dispatch.jsonl");
      const dispatchLines = [1, 2, 3, 4, 5].map((i) =>
        JSON.stringify({
          request: { model: "claude-haiku-5-5", messages: [] },
          response: {
            model: "claude-haiku-5-5",
            stop_reason: "tool_use",
            content: [{ type: "tool_use", name: "call_tool", input: { tool: `op_${i}`, id: i } }],
          },
        }),
      );
      writeFileSync(dispatchPath, `${dispatchLines.join("\n")}\n`, "utf8");
      const dispatchAnomaly = await scanTraceFileForAnomaly(dispatchPath, "q-054", "q-054/trace-dispatch.jsonl");
      assert.equal(dispatchAnomaly, null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parses strict JSON classification and rejects invalid categories", () => {
    const ok = parseLlmClassification(
      '{"category":"loop_spin","reason":"Called search_kb 4 times with no progress","harness_fix_hint":"Add duplicate-call guard"}',
    );
    assert.ok(ok);
    assert.equal(ok.category, "loop_spin");
    assert.match(ok.harness_fix_hint ?? "", /duplicate-call/);

    assert.equal(parseLlmClassification('{"category":"made_up","reason":"bad"}'), null);
    assert.equal(parseLlmClassification("not json"), null);
  });

  it("classifies with scripted model and yields cooperatively when rioja locks italy", async () => {
    const dir = mkdtempSync(join(tmpdir(), "parmigiano-run-"));
    try {
      const tracesRoot = join(dir, "traces");
      const riojaHome = join(dir, "chorizo");
      mkdirSync(join(tracesRoot, "q-091"), { recursive: true });
      mkdirSync(join(riojaHome, "lock"), { recursive: true });

      const errTrace = JSON.stringify({
        error: { message: "504 gateway timeout" },
        request: { model: "claude-haiku-5-5", messages: [] },
      });
      const argTrace = JSON.stringify({
        request: {
          model: "gemma4:e2b-lab16k",
          messages: [{ role: "user", content: [{ type: "tool_result", is_error: true, content: "Invalid schema: missing ticket_id" }] }],
        },
        response: { model: "gemma4:e2b-lab16k", stop_reason: "end_turn", content: [] },
      });
      writeFileSync(join(tracesRoot, "q-091", "a-timeout.jsonl"), `${errTrace}\n`, "utf8");
      writeFileSync(join(tracesRoot, "q-091", "b-argerr.jsonl"), `${argTrace}\n`, "utf8");

      let calls = 0;
      const fakeModel = scripted([
        reply({ text: '{"category":"api_or_transport","reason":"504 timeout from upstream","harness_fix_hint":"Retry transient 504s"}' }),
        reply({ text: '{"category":"tool_arg_error","reason":"Missing required ticket_id field"}' }),
      ]);
      const wrappedModel: Model = async (req) => {
        calls++;
        const res = await fakeModel(req);
        if (calls === 1) {
          // Simulate rioja locking italy after the first trace
          writeFileSync(
            join(riojaHome, "lock", "owner.json"),
            JSON.stringify({ job: "q-092.sweep", pid: 99, started_at: "2026-12-23T12:00:00Z", workers: ["italy"] }),
            "utf8",
          );
        }
        return res;
      };

      const { report, outPath } = await runParmigiano({
        tracesRoot,
        workDir: dir,
        model: wrappedModel,
        modelName: "gemma4:e4b-lab16k",
        guardOpts: { checkLock: false, riojaHome, workerName: "italy", nutUps: "" },
        now: new Date("2026-12-23T04:00:00Z"),
      });

      assert.equal(report.traces_scanned, 2);
      assert.equal(report.anomalies_found, 2);
      assert.equal(report.classified_llm, 1);
      assert.equal(report.classified_deterministic, 1);
      assert.match(report.yielded ?? "", /sweep_lock/);
      assert.equal(report.by_category.api_or_transport, 1);
      assert.equal(report.by_category.tool_arg_error, 1);
      assert.match(outPath, /scratch\/parmigiano\/2026-12-23\.json$/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
