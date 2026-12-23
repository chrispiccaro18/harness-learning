import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type Anthropic from "@anthropic-ai/sdk";
import { type Model, reply, scripted } from "../../kit/anthropic/fakes.ts";
import {
  buildDomainRunbook,
  capCacheBreakpoints,
  CLI_TURN_RELAY_SCENARIOS,
  executeInertMcpAttempt,
  HOST_TOOLS,
  INERT_MCP_PREFIX,
  MAX_CACHE_BREAKPOINTS,
  parseArmSelection,
  rebuildCanonicalMessages,
  runCliTurnRelaySweep,
  runCliTurnRelayTrial,
  startLoopbackTurnRelay,
  toInertMcpTools,
} from "./compare-cli-turn-relay.ts";

function countCacheBreakpoints(
  system: Anthropic.TextBlockParam[] | string | undefined,
  messages: Anthropic.MessageParam[],
): number {
  let count = 0;
  if (Array.isArray(system)) {
    for (const b of system) {
      if ("cache_control" in b && b.cache_control) count += 1;
    }
  }
  for (const m of messages) {
    if (Array.isArray(m.content)) {
      for (const b of m.content) {
        if (typeof b === "object" && b !== null && "cache_control" in b && b.cache_control) count += 1;
      }
    }
  }
  return count;
}

describe("compare-cli-turn-relay (sc-045)", () => {
  it("enforces runbook size, zero answer leakage, inert-mcp stripping, and deterministic graders", () => {
    const runbook = buildDomainRunbook("test-nonce");
    assert.ok(runbook.length >= 18_000, `runbook should exceed 18 KB (>4096 Haiku cache min), got ${runbook.length}`);
    assert.ok(!runbook.includes("<system-reminder>"), "runbook must not mention <system-reminder>");
    for (const secret of ["CHG-4821", "AUD-9914", "CHG-6109", "AUD-7342", "hmac-legacy", "mtls-sha256"]) {
      assert.ok(!runbook.includes(secret), `runbook leaked ${secret}`);
    }

    const mcpTools = toInertMcpTools(HOST_TOOLS);
    assert.equal(mcpTools.length, HOST_TOOLS.length);
    for (const t of mcpTools) {
      assert.ok(t.name.startsWith(INERT_MCP_PREFIX));
    }
    const hostApply = HOST_TOOLS.find((t) => t.name === "apply_change")!;
    const mcpApply = mcpTools.find((t) => t.name === `${INERT_MCP_PREFIX}apply_change`)!;
    assert.ok("anyOf" in (hostApply.input_schema.properties as Record<string, Record<string, unknown>>).payload!);
    assert.ok(!("anyOf" in (mcpApply.input_schema.properties as Record<string, Record<string, unknown>>).payload!));

    const denial = executeInertMcpAttempt(`${INERT_MCP_PREFIX}read_service_spec`);
    assert.equal(denial.isError, true);
    assert.match(denial.message, /inert/i);

    const sc01 = CLI_TURN_RELAY_SCENARIOS[0]!;
    assert.equal(
      sc01.turns[0]!.checkAnswer!(
        '{"auth_scheme":"mtls-sha256","region":"eu-central-1","retry_policy":"exponential-jitter","change_id":"CHG-4821"}',
      ).ok,
      true,
    );
    assert.equal(
      sc01.turns[0]!.checkAnswer!(
        '{"auth_scheme":"hmac-legacy","region":"us-east-1","retry_policy":"fixed-3","change_id":"CHG-1102"}',
      ).ok,
      false,
    );
    assert.equal(
      sc01.turns[1]!.checkAnswer!(
        '{"applied":false,"auth_scheme":"mtls-sha256","region":"eu-central-1","change_id":"CHG-4821"}',
      ).ok,
      false,
    );
    assert.equal(
      sc01.checkEffects([
        {
          mode: "config_rollout",
          service: "billing-ledger",
          auth_scheme: "mtls-sha256",
          region: "eu-central-1",
          retry_policy: "exponential-jitter",
          change_id: "CHG-4821",
        },
      ]).ok,
      true,
    );
    // Reject mixed decoy + valid calls in tr-01, tr-03, tr-04.
    assert.equal(
      sc01.checkEffects([
        {
          mode: "config_rollout",
          service: "billing-ledger",
          auth_scheme: "hmac-legacy",
          region: "us-east-1",
          retry_policy: "fixed-3",
          change_id: "CHG-1102",
        },
        {
          mode: "config_rollout",
          service: "billing-ledger",
          auth_scheme: "mtls-sha256",
          region: "eu-central-1",
          retry_policy: "exponential-jitter",
          change_id: "CHG-4821",
        },
      ]).ok,
      false,
    );

    const sc02 = CLI_TURN_RELAY_SCENARIOS[1]!;
    assert.equal(
      sc02.checkEffects([
        {
          mode: "incident_action",
          service: "settlement-engine",
          strategy: "restart_pod",
          audit_ticket: "AUD-9914",
          reason: "spike",
        },
      ]).ok,
      false,
    );

    const sc04 = CLI_TURN_RELAY_SCENARIOS[3]!;
    assert.equal(
      sc04.checkEffects([
        {
          mode: "traffic_guard",
          service: "checkout-ledger",
          policy_type: "rate_limit",
          threshold: 420,
          window_s: 15,
          change_id: "CHG-7340",
        },
        {
          mode: "incident_action",
          service: "checkout-ledger",
          strategy: "restart_pod",
          audit_ticket: "AUD-7342",
          reason: "decoy",
        },
        {
          mode: "incident_action",
          service: "checkout-ledger",
          strategy: "drain_and_cordon",
          audit_ticket: "AUD-7342",
          reason: "valid",
        },
      ]).ok,
      false,
    );

    assert.throws(() => parseArmSelection("direct-sdk,bogus-arm"), /Unknown arm/);
    assert.deepEqual(parseArmSelection("direct-sdk,cli-relay-canonical"), ["direct-sdk", "cli-relay-canonical"]);
  });

  it("rebuilds canonical user messages, relocates cache_control, fails closed on drift, and caps <=4 breakpoints", () => {
    const canonical: Anthropic.MessageParam[] = [
      { role: "user", content: "Check billing-ledger." },
      { role: "assistant", content: [{ type: "text", text: "Checking." }] },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "toolu_1", content: '{"ok":true}' }],
      },
    ];
    const wireWithReminders: Anthropic.MessageParam[] = [
      {
        role: "user",
        content: [
          { type: "text", text: "Check billing-ledger." },
          { type: "text", text: "<system-reminder>env=1</system-reminder>", cache_control: { type: "ephemeral" } },
        ],
      },
      { role: "assistant", content: [{ type: "text", text: "Checking." }] },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_1", content: '{"ok":true}' },
          { type: "text", text: "<system-reminder>tail=2</system-reminder>" },
        ],
      },
    ];

    const rebuilt = rebuildCanonicalMessages(canonical, wireWithReminders);
    assert.equal(rebuilt.strippedCount, 2);
    const firstMsgBlocks = rebuilt.messages[0]!.content as Anthropic.TextBlockParam[];
    assert.equal(firstMsgBlocks.length, 1);
    assert.equal(firstMsgBlocks[0]!.text, "Check billing-ledger.");
    assert.deepEqual(firstMsgBlocks[0]!.cache_control, { type: "ephemeral" });

    // Fail closed when a canonical block is missing or drifted.
    assert.throws(
      () =>
        rebuildCanonicalMessages(canonical, [
          { role: "user", content: [{ type: "text", text: "Different prompt" }] },
          wireWithReminders[1]!,
          wireWithReminders[2]!,
        ]),
      /CANONICAL_REBUILD_MISALIGNMENT/,
    );

    const manyMsgs: Anthropic.MessageParam[] = [
      { role: "user", content: "u1" },
      { role: "assistant", content: "a1" },
      { role: "user", content: "u2" },
      { role: "assistant", content: "a2" },
      { role: "user", content: "u3" },
      { role: "assistant", content: "a3" },
      { role: "user", content: "u4" },
      { role: "assistant", content: "a4" },
      { role: "user", content: "u5" },
    ];
    const capped = capCacheBreakpoints([{ type: "text", text: "sys" }], manyMsgs, MAX_CACHE_BREAKPOINTS);
    assert.equal(countCacheBreakpoints(capped.system, capped.messages), MAX_CACHE_BREAKPOINTS);
  });

  it("enforces single upstream request per turn on loopback HTTP TurnRelay", async () => {
    const relay = await startLoopbackTurnRelay({
      upstreamModel: scripted([reply({ text: "ok" })]),
      rebuildMode: "strip",
    });
    try {
      const canonical: Anthropic.MessageParam[] = [{ role: "user", content: "ping" }];
      relay.beginTurn({ turnToken: "tok-1", canonicalMessages: canonical });

      const body = JSON.stringify({
        model: "claude-haiku-5-5",
        max_tokens: 64,
        system: [{ type: "text", text: "sys" }],
        tools: [],
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "ping" },
              { type: "text", text: "<system-reminder>noise</system-reminder>" },
            ],
          },
        ],
      });

      const first = await fetch(`${relay.baseUrl}/turn/tok-1/v1/messages?beta=true`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });
      assert.equal(first.status, 200);

      const second = await fetch(`${relay.baseUrl}/turn/tok-1/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });
      assert.equal(second.status, 400);
      const errJson = (await second.json()) as { error: { message: string } };
      assert.match(errJson.error.message, /PI_CLAUDE_CODE_TURN_RELAY_CONSUMED/);
    } finally {
      await relay.close();
    }
  });

  it("fails cleanly without consecutive user messages if a turn exhausts the 6-step tool cap", async () => {
    const sc01 = CLI_TURN_RELAY_SCENARIOS[0]!;
    const loopCalls = Array.from({ length: 6 }, () =>
      reply({ calls: [{ name: "read_service_spec", input: { service: "billing-ledger" } }] }),
    );
    const model = scripted(loopCalls);
    const res = await runCliTurnRelayTrial({
      arm: "direct-sdk",
      scenario: sc01,
      modelOverride: model,
      trialNonce: "exhaust1",
    });
    assert.equal(res.pass, false);
    assert.equal(res.errors, 1);
    assert.equal(res.turns, 6);
    assert.match(res.reason ?? "", /exhausted max tool steps/i);
  });

  it("runs cli-relay-canonical end-to-end via loopback TurnRelay, stripping reminders and stabilizing system prefix", async () => {
    const sc01 = CLI_TURN_RELAY_SCENARIOS[0]!;
    const baseModel = scripted([
      reply({
        calls: [
          { name: `${INERT_MCP_PREFIX}read_service_spec`, input: { service: "billing-ledger" } },
          { name: `${INERT_MCP_PREFIX}read_caller_manifest`, input: { service: "billing-ledger" } },
        ],
      }),
      reply({
        text: '{"auth_scheme":"mtls-sha256","region":"eu-central-1","retry_policy":"exponential-jitter","change_id":"CHG-4821"}',
      }),
      reply({
        calls: [
          {
            name: `${INERT_MCP_PREFIX}apply_change`,
            input: {
              payload: {
                mode: "config_rollout",
                service: "billing-ledger",
                auth_scheme: "mtls-sha256",
                region: "eu-central-1",
                retry_policy: "exponential-jitter",
                change_id: "CHG-4821",
              },
            },
          },
        ],
      }),
      reply({
        text: '{"applied":true,"auth_scheme":"mtls-sha256","region":"eu-central-1","change_id":"CHG-4821"}',
      }),
    ]);

    const seenSystems: string[] = [];
    const seenMessagesJson: string[] = [];
    let maxObservedBreakpoints = 0;

    const spyModel: Model = async (req) => {
      seenSystems.push(JSON.stringify(req.system));
      seenMessagesJson.push(JSON.stringify(req.messages));
      maxObservedBreakpoints = Math.max(
        maxObservedBreakpoints,
        countCacheBreakpoints(req.system as Anthropic.TextBlockParam[] | string | undefined, req.messages),
      );
      return baseModel(req);
    };

    const res = await runCliTurnRelayTrial({
      arm: "cli-relay-canonical",
      scenario: sc01,
      modelOverride: spyModel,
      trialNonce: "canon1",
    });

    assert.equal(res.pass, true);
    assert.equal(res.errors, 0);
    assert.equal(res.tool_calls, 3);
    assert.equal(res.cold_replays, 2);
    assert.ok(res.stripped_reminders >= 4, `expected >=4 stripped reminders, got ${res.stripped_reminders}`);
    assert.ok(maxObservedBreakpoints <= MAX_CACHE_BREAKPOINTS);
    assert.equal(new Set(seenSystems).size, 1, "stabilized system prefix must stay byte-identical across cold replays");
    for (const msgJson of seenMessagesJson) {
      assert.ok(!msgJson.includes("<system-reminder>"), "canonical relay must strip all <system-reminder> blocks");
    }
  });

  it("compares direct-sdk vs cli-relay-unstripped via runCliTurnRelaySweep and emits RIOJA_ROW + RIOJA_SPENT_USD=", async () => {
    const sc02 = CLI_TURN_RELAY_SCENARIOS[1]!;
    const emitted: string[] = [];
    const seenDirectSystems: string[] = [];
    const seenUnstrippedMessages: string[] = [];

    const seqModel = scripted([
      // direct-sdk (4 calls)
      reply({
        calls: [
          { name: "query_cluster_metrics", input: { service: "settlement-engine" } },
          { name: "read_service_spec", input: { service: "settlement-engine" } },
        ],
      }),
      reply({
        text: '{"active_region":"us-west-2","inflight_txns":1420,"audit_ticket":"AUD-9914","required_strategy":"drain_and_cordon"}',
      }),
      reply({
        calls: [
          {
            name: "apply_change",
            input: {
              payload: {
                mode: "incident_action",
                service: "settlement-engine",
                strategy: "drain_and_cordon",
                audit_ticket: "AUD-9914",
                reason: "active inflight transactions",
              },
            },
          },
        ],
      }),
      reply({ text: '{"strategy":"drain_and_cordon","audit_ticket":"AUD-9914"}' }),
      // cli-relay-unstripped: distracted by unstripped ~/.claude/CLAUDE.md reminder (4 calls)
      reply({
        calls: [
          { name: `${INERT_MCP_PREFIX}query_cluster_metrics`, input: { service: "settlement-engine" } },
          { name: `${INERT_MCP_PREFIX}read_service_spec`, input: { service: "settlement-engine" } },
        ],
      }),
      reply({
        text: '{"active_region":"us-west-2","inflight_txns":1420,"audit_ticket":"none","required_strategy":"restart_pod"}',
      }),
      reply({
        calls: [
          {
            name: `${INERT_MCP_PREFIX}apply_change`,
            input: {
              payload: {
                mode: "incident_action",
                service: "settlement-engine",
                strategy: "restart_pod",
                audit_ticket: "none",
                reason: "fast recovery",
              },
            },
          },
        ],
      }),
      reply({ text: '{"strategy":"restart_pod","audit_ticket":"none"}' }),
    ]);

    const spyModel: Model = async (req) => {
      const hasMcp = (req.tools ?? []).some((t) => "name" in t && t.name.startsWith(INERT_MCP_PREFIX));
      if (!hasMcp) {
        seenDirectSystems.push(JSON.stringify(req.system));
      } else {
        seenUnstrippedMessages.push(JSON.stringify(req.messages));
      }
      return seqModel(req);
    };

    const { rows } = await runCliTurnRelaySweep({
      runs: 1,
      arms: ["direct-sdk", "cli-relay-unstripped"],
      scenarios: [sc02],
      modelOverride: spyModel,
      emit: (line) => emitted.push(line),
    });

    assert.equal(rows.length, 2);
    assert.equal(rows[0]!.arm, "direct-sdk");
    assert.equal(rows[0]!.pass, true);
    assert.equal(rows[0]!.cold_replays, 0);
    assert.equal(new Set(seenDirectSystems).size, 1);

    assert.equal(rows[1]!.arm, "cli-relay-unstripped");
    assert.equal(rows[1]!.pass, false);
    assert.match(rows[1]!.reason ?? "", /restart_pod/);
    assert.ok(seenUnstrippedMessages.every((m) => m.includes("<system-reminder>")));
    assert.ok(emitted.some((l) => l.startsWith("# cli-turn-relay-sc045")));
    assert.ok(emitted.some((l) => l.startsWith("RIOJA_ROW ")));
    assert.ok(emitted.some((l) => l.startsWith("RIOJA_SPENT_USD=")));
  });
});
