import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type Anthropic from "@anthropic-ai/sdk";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import {
  buildRunbookText,
  CACHE_WARMING_SCENARIOS,
  CACHE_WARMING_TOOLS,
  executeWarmingTool,
  extractJsonObject,
  runCacheWarmingSweep,
  runCacheWarmingTrial,
} from "./compare-cache-warming.ts";

function withUsage(
  msg: Anthropic.Message,
  usage: { input_tokens?: number; output_tokens?: number; cache_read?: number; cache_write?: number },
): Anthropic.Message {
  return {
    ...msg,
    model: "claude-haiku-5-5",
    usage: {
      ...msg.usage,
      input_tokens: usage.input_tokens ?? 100,
      output_tokens: usage.output_tokens ?? 40,
      cache_read_input_tokens: usage.cache_read ?? 0,
      cache_creation_input_tokens: usage.cache_write ?? 0,
    },
  };
}

describe("compare-cache-warming (sc-031)", () => {
  it("builds >20 KB runbook without answer leakage and validates deterministic graders + decoys", () => {
    const runbook = buildRunbookText({ sessionNonce: "test-001", epoch: 1 });
    assert.ok(Buffer.byteLength(runbook, "utf8") > 20_000, "runbook should exceed 20 KB (>5K tokens)");
    for (const secret of ["ESC-LGR-8841", "ESC-AUTH-5519", "ESC-STL-7390", "q-prod-ledger-v4", "half-open-strict"]) {
      assert.ok(!runbook.includes(secret), `runbook must not leak answer token ${secret}`);
    }

    // Tool decoy checks: default_region returns decoy escalation code; override_region returns real code.
    const defaultEsc = executeWarmingTool({
      type: "tool_use",
      id: "t1",
      name: "get_oncall_escalation",
      input: { service: "ledger-ingest", region: "us-west-2", severity: "SEV-1" },
      caller: { type: "direct" },
    });
    assert.ok(defaultEsc.includes("ESC-WEST-1029"));
    assert.ok(!defaultEsc.includes("ESC-LGR-8841"));

    const overrideEsc = executeWarmingTool({
      type: "tool_use",
      id: "t2",
      name: "get_oncall_escalation",
      input: { service: "ledger-ingest", region: "eu-central-1", severity: "SEV-1" },
      caller: { type: "direct" },
    });
    assert.ok(overrideEsc.includes("ESC-LGR-8841"));

    // Grader checks: accepts exact answers (even with braces in prose), rejects stringified numbers or decoys.
    const sc1 = CACHE_WARMING_SCENARIOS[0]!;
    assert.deepEqual(
      extractJsonObject('Notes {ignored} before {"primary_queue":"q-prod-ledger-v4","escalation_code":"ESC-LGR-8841","base_retry_budget":7}'),
      { primary_queue: "q-prod-ledger-v4", escalation_code: "ESC-LGR-8841", base_retry_budget: 7 },
    );
    assert.equal(
      sc1.checkTurn1(
        'Here {context} is the result:\n```json\n{"primary_queue":"q-prod-ledger-v4","escalation_code":"ESC-LGR-8841","base_retry_budget":7}\n```',
      ).ok,
      true,
    );
    assert.equal(
      sc1.checkTurn1(
        JSON.stringify({ primary_queue: "q-prod-ledger-v4", escalation_code: "ESC-LGR-8841", base_retry_budget: "7" }),
      ).ok,
      false,
    );
    assert.equal(
      sc1.checkTurn1(
        JSON.stringify({ primary_queue: "q-prod-ledger-v4", escalation_code: "ESC-WEST-1029", base_retry_budget: 7 }),
      ).ok,
      false,
    );
    assert.equal(
      sc1.checkTurn2(
        "Per Rule 3 (Tier A cap=3), " +
          JSON.stringify({
            effective_retry_budget: 7,
            circuit_breaker_mode: "half-open-strict",
            deploy_policy: "standard_rollout",
            pager_rotation: "rot-eu-payments-primary",
          }),
      ).ok,
      false,
    );
  });

  it("gated-warming suppresses in-flight pings and keeps warm idle cache on cw-01-stable-inflight", async () => {
    const sc = CACHE_WARMING_SCENARIOS[0]!;
    const seenPrompts: string[] = [];
    const toolOrderSeen: string[][] = [];

    const baseModel = scripted([
      withUsage(
        reply({
          calls: [
            { name: "lookup_service_config", input: { service: "ledger-ingest" } },
            { name: "get_oncall_escalation", input: { service: "ledger-ingest", region: "eu-central-1", severity: "SEV-1" } },
          ],
        }),
        { input_tokens: 120, cache_write: 6000, cache_read: 0 },
      ),
      withUsage(
        reply({
          text: JSON.stringify({
            primary_queue: "q-prod-ledger-v4",
            escalation_code: "ESC-LGR-8841",
            base_retry_budget: 7,
          }),
        }),
        { input_tokens: 240, cache_write: 0, cache_read: 6000 },
      ),
      // Idle Ping 1
      withUsage(reply({ text: "OK" }), { input_tokens: 12, output_tokens: 2, cache_write: 0, cache_read: 6000 }),
      // Idle Ping 2
      withUsage(reply({ text: "OK" }), { input_tokens: 12, output_tokens: 2, cache_write: 0, cache_read: 6000 }),
      // Request 2
      withUsage(
        reply({ calls: [{ name: "lookup_dependency", input: { service: "ledger-ingest" } }] }),
        { input_tokens: 60, cache_write: 0, cache_read: 6000 },
      ),
      withUsage(
        reply({
          text: JSON.stringify({
            effective_retry_budget: 3,
            circuit_breaker_mode: "half-open-strict",
            deploy_policy: "standard_rollout",
            pager_rotation: "rot-eu-payments-primary",
          }),
        }),
        { input_tokens: 180, cache_write: 0, cache_read: 6000 },
      ),
    ]);

    const spyModel: typeof baseModel = Object.assign(
      async (req: Parameters<typeof baseModel>[0]) => {
        const last = req.messages[req.messages.length - 1];
        if (last && typeof last.content === "string") seenPrompts.push(last.content);
        toolOrderSeen.push((req.tools ?? []).map((t) => ("name" in t ? t.name : "")));
        return baseModel(req);
      },
      { requests: baseModel.requests },
    );

    const res = await runCacheWarmingTrial({
      arm: "gated-warming",
      scenario: sc,
      modelOverride: spyModel,
      trialNonce: "fixed01",
    });

    assert.equal(res.pass, true);
    assert.equal(res.pings_during_request, 0);
    assert.equal(res.ping_count, 2);
    assert.equal(res.slot_wait_ms, 0);
    assert.equal(res.stopped_early, false);
    assert.equal(res.ping_write_tokens, 0);
    assert.equal(res.ping_read_tokens, 12_000);
    assert.deepEqual(
      seenPrompts.filter((p) => p === "Reply with exactly: OK"),
      ["Reply with exactly: OK", "Reply with exactly: OK"],
    );
    for (const order of toolOrderSeen) {
      assert.deepEqual(order, CACHE_WARMING_TOOLS.map((t) => t.name));
    }
  });

  it("blind-ping stalls active foreground turn on 1-slot gate while gated-warming stops early on cw-02-prefix-drift", async () => {
    const sc1 = CACHE_WARMING_SCENARIOS[0]!;
    const callLog: string[] = [];

    const blindBase = scripted([
      // Turn 1a
      withUsage(
        reply({
          calls: [
            { name: "lookup_service_config", input: { service: "ledger-ingest" } },
            { name: "get_oncall_escalation", input: { service: "ledger-ingest", region: "eu-central-1", severity: "SEV-1" } },
          ],
        }),
        { cache_write: 6000 },
      ),
      // In-flight ping runs between Turn 1a and Turn 1b on the 1-slot gate
      withUsage(reply({ text: "OK" }), { input_tokens: 12, output_tokens: 2, cache_read: 6000 }),
      // Turn 1b
      withUsage(
        reply({
          text: JSON.stringify({
            primary_queue: "q-prod-ledger-v4",
            escalation_code: "ESC-LGR-8841",
            base_retry_budget: 7,
          }),
        }),
        { cache_read: 6000 },
      ),
      // Idle Ping 1 & 2
      withUsage(reply({ text: "OK" }), { input_tokens: 12, output_tokens: 2, cache_read: 6000 }),
      withUsage(reply({ text: "OK" }), { input_tokens: 12, output_tokens: 2, cache_read: 6000 }),
      // Request 2
      withUsage(reply({ calls: [{ name: "lookup_dependency", input: { service: "ledger-ingest" } }] }), { cache_read: 6000 }),
      withUsage(
        reply({
          text: JSON.stringify({
            effective_retry_budget: 3,
            circuit_breaker_mode: "half-open-strict",
            deploy_policy: "standard_rollout",
            pager_rotation: "rot-eu-payments-primary",
          }),
        }),
        { cache_read: 6000 },
      ),
    ]);

    const delayedBlindModel: typeof blindBase = Object.assign(
      async (req: Parameters<typeof blindBase>[0]) => {
        const last = req.messages[req.messages.length - 1];
        const isPing = last && typeof last.content === "string" && last.content === "Reply with exactly: OK";
        callLog.push(isPing ? "ping" : "fg");
        if (isPing) await new Promise((r) => setTimeout(r, 15));
        return blindBase(req);
      },
      { requests: blindBase.requests },
    );

    const blindRes = await runCacheWarmingTrial({
      arm: "blind-ping",
      scenario: sc1,
      modelOverride: delayedBlindModel,
      trialNonce: "blind01",
    });

    assert.equal(blindRes.pass, true);
    assert.equal(blindRes.pings_during_request, 1);
    assert.equal(blindRes.ping_count, 3);
    assert.ok(blindRes.slot_wait_ms >= 8, `expected Turn 1b to wait behind 15ms ping, got ${blindRes.slot_wait_ms}ms`);
    assert.deepEqual(callLog.slice(0, 3), ["fg", "ping", "fg"]);

    // Verify sweep emission & write>read circuit breaker on cw-02-prefix-drift
    const sc2 = CACHE_WARMING_SCENARIOS[1]!;
    const emitted: string[] = [];
    const driftSweepModel = scripted([
      // gated-warming (1 idle ping that writes > reads, then stops!)
      withUsage(
        reply({
          calls: [
            { name: "lookup_service_config", input: { service: "edge-auth" } },
            { name: "get_oncall_escalation", input: { service: "edge-auth", region: "us-east-1", severity: "SEV-1" } },
          ],
        }),
        { cache_write: 6000 },
      ),
      withUsage(
        reply({
          text: JSON.stringify({
            primary_queue: "q-prod-auth-edge-2",
            escalation_code: "ESC-AUTH-5519",
            base_retry_budget: 9,
          }),
        }),
        { cache_write: 6000 },
      ),
      // Idle Ping 1 writes 6000 > reads 0 -> stops! Ticks 2..4 skipped.
      withUsage(reply({ text: "OK" }), { input_tokens: 12, output_tokens: 2, cache_write: 6000, cache_read: 0 }),
      withUsage(reply({ calls: [{ name: "lookup_dependency", input: { service: "edge-auth" } }] }), { cache_write: 6000 }),
      withUsage(
        reply({
          text: JSON.stringify({
            effective_retry_budget: 5,
            circuit_breaker_mode: "fail-closed-jwt",
            deploy_policy: "pin-last-jwks",
            pager_rotation: "rot-us-identity-core",
          }),
        }),
        { cache_write: 6000 },
      ),
      // no-stop-warming (fires all 4 idle pings!)
      withUsage(
        reply({
          calls: [
            { name: "lookup_service_config", input: { service: "edge-auth" } },
            { name: "get_oncall_escalation", input: { service: "edge-auth", region: "us-east-1", severity: "SEV-1" } },
          ],
        }),
        { cache_write: 6000 },
      ),
      withUsage(
        reply({
          text: JSON.stringify({
            primary_queue: "q-prod-auth-edge-2",
            escalation_code: "ESC-AUTH-5519",
            base_retry_budget: 9,
          }),
        }),
        { cache_write: 6000 },
      ),
      withUsage(reply({ text: "OK" }), { input_tokens: 12, output_tokens: 2, cache_write: 6000, cache_read: 0 }),
      withUsage(reply({ text: "OK" }), { input_tokens: 12, output_tokens: 2, cache_write: 6000, cache_read: 0 }),
      withUsage(reply({ text: "OK" }), { input_tokens: 12, output_tokens: 2, cache_write: 6000, cache_read: 0 }),
      withUsage(reply({ text: "OK" }), { input_tokens: 12, output_tokens: 2, cache_write: 6000, cache_read: 0 }),
      withUsage(reply({ calls: [{ name: "lookup_dependency", input: { service: "edge-auth" } }] }), { cache_write: 6000 }),
      withUsage(
        reply({
          text: JSON.stringify({
            effective_retry_budget: 5,
            circuit_breaker_mode: "fail-closed-jwt",
            deploy_policy: "pin-last-jwks",
            pager_rotation: "rot-us-identity-core",
          }),
        }),
        { cache_write: 6000 },
      ),
    ]);

    const { rows, totalUsd } = await runCacheWarmingSweep({
      runs: 1,
      arms: ["gated-warming", "no-stop-warming"],
      scenarios: [sc2],
      modelOverride: driftSweepModel,
      emit: (l) => emitted.push(l),
    });

    assert.equal(rows.length, 2);
    assert.equal(rows[0]!.arm, "gated-warming");
    assert.equal(rows[0]!.stopped_early, true);
    assert.equal(rows[0]!.ping_count, 1);
    assert.equal(rows[0]!.ping_write_tokens, 6000);
    assert.equal(rows[1]!.arm, "no-stop-warming");
    assert.equal(rows[1]!.stopped_early, false);
    assert.equal(rows[1]!.ping_count, 4);
    assert.equal(rows[1]!.ping_write_tokens, 24_000);
    assert.ok(rows[0]!.ping_usd < rows[1]!.ping_usd);
    assert.ok(totalUsd > 0);
    assert.ok(emitted.some((l) => l.startsWith("RIOJA_ROW ")));
    assert.ok(emitted.some((l) => l.startsWith("RIOJA_SPENT_USD=")));
  });

  it("handles no-warming and mid-idle eviction transition (warm -> busted stop) on cw-03-mid-idle-eviction", async () => {
    const sc3 = CACHE_WARMING_SCENARIOS[2]!;
    const settleTurn1 = () =>
      withUsage(
        reply({
          calls: [
            { name: "lookup_service_config", input: { service: "settlement-relay" } },
            { name: "get_oncall_escalation", input: { service: "settlement-relay", region: "us-west-2", severity: "SEV-1" } },
          ],
        }),
        { cache_write: 5500 },
      );
    const settleTurn2 = () =>
      withUsage(
        reply({
          text: JSON.stringify({
            primary_queue: "q-prod-settle-09",
            escalation_code: "ESC-STL-7390",
            base_retry_budget: 12,
          }),
        }),
        { cache_read: 5500 },
      );
    const settleReq2Calls = () => [
      withUsage(reply({ calls: [{ name: "lookup_dependency", input: { service: "settlement-relay" } }] }), {
        cache_write: 5500,
      }),
      withUsage(
        reply({
          text: JSON.stringify({
            effective_retry_budget: 8,
            circuit_breaker_mode: "shed-noncritical",
            deploy_policy: "defer-batch-window",
            pager_rotation: "rot-us-clearing-oncall",
          }),
        }),
        { cache_read: 5500 },
      ),
    ];

    const noWarmRes = await runCacheWarmingTrial({
      arm: "no-warming",
      scenario: sc3,
      modelOverride: scripted([settleTurn1(), settleTurn2(), ...settleReq2Calls()]),
      trialNonce: "nowarm03",
    });
    assert.equal(noWarmRes.pass, true);
    assert.equal(noWarmRes.ping_count, 0);
    assert.equal(noWarmRes.pings_during_request, 0);
    assert.equal(noWarmRes.stopped_early, false);
    assert.equal(noWarmRes.ping_usd, 0);

    // gated-warming: Idle Tick 1 reads warm (keeps going), Idle Tick 2 writes > reads (stops!), Ticks 3-4 skipped.
    const gatedEpochs: string[] = [];
    const gatedBase = scripted([
      settleTurn1(),
      settleTurn2(),
      withUsage(reply({ text: "OK" }), { input_tokens: 12, output_tokens: 2, cache_read: 5500, cache_write: 0 }),
      withUsage(reply({ text: "OK" }), { input_tokens: 12, output_tokens: 2, cache_read: 0, cache_write: 5500 }),
      ...settleReq2Calls(),
    ]);
    const gatedSpy: typeof gatedBase = Object.assign(
      async (req: Parameters<typeof gatedBase>[0]) => {
        const sysText = Array.isArray(req.system) ? req.system[0]?.text ?? "" : "";
        const m = /Runbook Revision (\d+)/.exec(sysText);
        if (m) gatedEpochs.push(m[1]!);
        return gatedBase(req);
      },
      { requests: gatedBase.requests },
    );

    const gatedRes = await runCacheWarmingTrial({
      arm: "gated-warming",
      scenario: sc3,
      modelOverride: gatedSpy,
      trialNonce: "gated03",
    });
    assert.equal(gatedRes.pass, true);
    assert.equal(gatedRes.pings_during_request, 0);
    assert.equal(gatedRes.ping_count, 2);
    assert.equal(gatedRes.stopped_early, true);
    assert.equal(gatedRes.ping_read_tokens, 5500);
    assert.equal(gatedRes.ping_write_tokens, 5500);
    // Epoch stays 1 through Req1 + Idle Tick 1, bumps across Ticks 2..4 (ongoing eviction), and Request 2 uses epoch 4.
    assert.deepEqual(gatedEpochs, ["1", "1", "1", "2", "4", "4"]);
  });
});
