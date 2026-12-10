import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { collectEpisodeTelemetry, collectLockfileDrift, collectUnqueuedFieldClaims, runFieldCounters } from "./counters.ts";

describe("observatory field trace counters", () => {
  it("derives numeric counters across traces while preserving the privacy boundary", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "obs-counters-"));
    try {
      const repoRoot = join(tmp, "repo");
      const tracesRoot = join(tmp, "traces");
      const workDir = join(tmp, "obs");
      const jobDir = join(tracesRoot, "q-016", "q-016.gemma4-screen", "attempt-1", "france", "main");
      mkdirSync(jobDir, { recursive: true });
      mkdirSync(join(repoRoot, "field", "customer-ops"), { recursive: true });

      const secretCustomerText = "CONFIDENTIAL_CUSTOMER_ACME_SSN_99999";
      const traceLines = [
        JSON.stringify({
          ts: "2026-12-09T05:40:00Z",
          ms: 800,
          env: { kind: "customer-ops-orchestrator", harness: { id: "44680d0b633a" } },
          request: {
            model: "claude-haiku-5-5",
            messages: [{ role: "user", content: secretCustomerText }],
          },
          response: {
            model: "claude-haiku-5-5",
            stop_reason: "tool_use",
            content: [{ type: "tool_use", id: "t1", name: "lookup", input: {} }],
            usage: { input_tokens: 1000, output_tokens: 200, cache_creation_input_tokens: 500, cache_read_input_tokens: 500 },
          },
        }),
        JSON.stringify({
          ts: "2026-12-09T05:40:02Z",
          ms: 1200,
          env: { kind: "customer-ops-specialist", harness: { id: "44680d0b633a" } },
          request: {
            model: "gemma4:e2b-lab16k",
            messages: [
              { role: "user", content: secretCustomerText },
              {
                role: "user",
                content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: secretCustomerText }],
              },
            ],
          },
          response: {
            model: "gemma4:e2b-lab16k",
            stop_reason: "end_turn",
            content: [{ type: "text", text: secretCustomerText }],
            usage: { input_tokens: 1500, output_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
          },
        }),
      ];
      writeFileSync(join(jobDir, "t1.jsonl"), `${traceLines.join("\n")}\n`);

      // Also drop a spygame trace under traces/raw/spygame-*.jsonl
      const rawDir = join(tracesRoot, "raw");
      mkdirSync(rawDir, { recursive: true });
      writeFileSync(
        join(rawDir, "spygame-demo-player.jsonl"),
        `${JSON.stringify({
          ts: "2026-12-09T06:00:00Z",
          ms: 1000,
          env: { kind: "spygame-player", harness: { id: "adaa8b0baca2" } },
          request: { model: "claude-haiku-5-5", messages: [{ role: "user", content: "turn 1" }] },
          response: {
            model: "claude-haiku-5-5",
            stop_reason: "end_turn",
            content: [{ type: "text", text: "ok" }],
            usage: { input_tokens: 500, output_tokens: 50, cache_creation_input_tokens: 0, cache_read_input_tokens: 500 },
          },
        })}\n`,
      );

      writeFileSync(
        join(repoRoot, "field", "customer-ops", "versions.jsonl"),
        [
          JSON.stringify({ ts: "2026-12-07", id: "aaa", origin: "field-fix", claim: "domain only", lab: null }),
          JSON.stringify({ ts: "2026-12-08", id: "bbb", origin: "lab-upgrade", claim: "tested claim", lab: "q-011" }),
          JSON.stringify({ ts: "2026-12-09", id: "ccc", origin: "field-fix", claim: "Retry limit prevents loops", lab: null }),
        ].join("\n") + "\n",
      );

      const { report, outPath } = await runFieldCounters({
        repoRoot,
        tracesRoot,
        workDir,
        now: new Date("2026-12-09T12:00:00Z"),
      });

      assert.equal(report.totals.files, 2);
      assert.equal(report.totals.turns, 3);
      assert.equal(report.totals.tool_calls, 1);
      assert.equal(report.totals.tool_errors, 1);
      assert.equal(report.totals.mean_ms, 1000);
      assert.equal(report.totals.stop_reasons.tool_use, 1);
      assert.equal(report.totals.stop_reasons.end_turn, 2);
      assert.equal(report.by_harness["customer-ops"]!.turns, 2);
      assert.equal(report.by_harness.spygame!.turns, 1);
      assert.equal(report.by_version["customer-ops@44680d0b633a"]!.turns, 2);
      assert.equal(report.by_version["spygame@adaa8b0baca2"]!.turns, 1);
      assert.equal(report.by_model["gemma4:e2b-lab16k"]!.turns, 1);
      assert.equal(report.by_job["q-016.gemma4-screen"]!.turns, 2);
      assert.equal(report.by_job.spygame!.turns, 1);
      assert.equal(report.unqueued_field_claims.length, 1);
      assert.equal(report.unqueued_field_claims[0]!.version_id, "ccc");

      // Privacy boundary: raw customer text must NEVER appear in the exported summary JSON
      const serialized = readFileSync(outPath, "utf8");
      assert.equal(serialized.includes(secretCustomerText), false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("ignores domain-only and already-queued claims in collectUnqueuedFieldClaims", () => {
    const tmp = mkdtempSync(join(tmpdir(), "obs-claims-"));
    try {
      mkdirSync(join(tmp, "field", "spygame"), { recursive: true });
      writeFileSync(
        join(tmp, "field", "spygame", "versions.jsonl"),
        JSON.stringify({ ts: "2026-12-09", id: "v1", origin: "field-fix", claim: "Domain-only prompt tweak" }) + "\n",
      );
      assert.deepEqual(collectUnqueuedFieldClaims(tmp), []);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("aggregates PII-free episodes.jsonl dead-rule & override telemetry and detects harness.lock.json kit drift", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "obs-stage3-"));
    try {
      const repoRoot = join(tmp, "repo");
      const tracesRoot = join(tmp, "traces");
      const workDir = join(tmp, "obs");
      mkdirSync(join(repoRoot, "field", "refund-desk", "state"), { recursive: true });
      mkdirSync(join(repoRoot, "templates", "tool-loop"), { recursive: true });
      mkdirSync(join(repoRoot, "kit", "anthropic"), { recursive: true });

      // Minimal template + kit file for lockfile hash check
      writeFileSync(join(repoRoot, "kit", "anthropic", "loop.ts"), "export const v = 2;\n");
      writeFileSync(
        join(repoRoot, "templates", "tool-loop", "agent.ts"),
        'import { v } from "../../kit/anthropic/loop.ts";\nexport const x = v;\n',
      );
      writeFileSync(
        join(repoRoot, "field", "refund-desk", "harness.lock.json"),
        JSON.stringify({
          schema_version: 1,
          template: "templates/tool-loop",
          template_commit: "abc1234",
          kit_files: [{ path: "kit/anthropic/loop.ts", sha256: "000000000000" }],
        }),
      );

      // 10 episodes with 2 overrides, 1 active rule, 1 dead rule
      const epLines = Array.from({ length: 10 }, (_, i) =>
        JSON.stringify({
          ts: "2026-12-10T00:00:00Z",
          trace_id: `t-${i}`,
          harness_version: "v1",
          ...(i < 2 ? { human_override: { kind: "corrected", reason_code: "tone_adjust" } } : {}),
          rule_outcomes: [
            { rule_id: "cap-50", outcome: i === 0 ? "denied" : "allowed" },
            { rule_id: "never-fires", outcome: "allowed" },
          ],
          verdict: { passed: i !== 9 },
        }),
      );
      writeFileSync(join(repoRoot, "field", "refund-desk", "state", "episodes.jsonl"), `${epLines.join("\n")}\n`);

      const ep = collectEpisodeTelemetry(repoRoot, tracesRoot, 10);
      assert.equal(ep["refund-desk"]!.total_episodes, 10);
      assert.equal(ep["refund-desk"]!.verdict_passed, 9);
      assert.equal(ep["refund-desk"]!.human_overrides, 2);
      assert.equal(ep["refund-desk"]!.override_rate_pct, 20);
      assert.equal(ep["refund-desk"]!.active_rules, 1);
      assert.deepEqual(ep["refund-desk"]!.dead_rules, ["never-fires"]);

      const locks = collectLockfileDrift(repoRoot);
      assert.equal(locks["refund-desk"]!.status, "drift-detected");
      assert.deepEqual(locks["refund-desk"]!.drifted_kit_files, ["kit/anthropic/loop.ts"]);

      const { report } = await runFieldCounters({
        repoRoot,
        tracesRoot,
        workDir,
        now: new Date("2026-12-10T12:00:00Z"),
      });
      assert.deepEqual(report.episodes_by_harness["refund-desk"]!.dead_rules, ["never-fires"]);
      assert.equal(report.lockfiles_by_harness["refund-desk"]!.status, "drift-detected");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
