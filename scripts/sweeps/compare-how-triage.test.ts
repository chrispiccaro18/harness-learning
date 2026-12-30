import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { reply, type Request, scripted } from "../../kit/anthropic/fakes.ts";
import {
  aggregateCritiquesByMajorityVote,
  HOW_TRIAGE_SCENARIOS,
  PAYPULSE_FILES,
  runHowTriageSweep,
  runHowTriageTrial,
} from "./compare-how-triage.ts";

describe("compare-how-triage (sc-065)", () => {
  it("builds realistic 25-file paypulse-gateway repo with contradictions and ADR-documented decoys", () => {
    const paths = Object.keys(PAYPULSE_FILES);
    assert.ok(paths.length >= 20, `expected >= 20 repo files, got ${paths.length}`);
    assert.ok(PAYPULSE_FILES["docs/SPEC.md"]!.includes("roundHalfUp"));
    assert.ok(PAYPULSE_FILES["docs/SPEC.md"]!.includes("86400"));
    assert.ok(PAYPULSE_FILES["docs/SPEC.md"]!.includes("30000"));
    assert.ok(PAYPULSE_FILES["src/runtime/overrides.mjs"]!.includes("45_000"));
    assert.ok(PAYPULSE_FILES["src/runtime/overrides.mjs"]!.includes("14_400"));
    assert.ok(PAYPULSE_FILES["src/billing/fees.mjs"]!.includes("roundHalfEven"));
    assert.ok(PAYPULSE_FILES["src/billing/promo.mjs"]!.includes("net_only"));
    assert.ok(PAYPULSE_FILES["src/gateway/routes.mjs"]!.includes("hasWebhookCapacity"));
    assert.ok(PAYPULSE_FILES["src/ledger/sequence_writer.mjs"]!.includes("startSeqId"));
    assert.ok(!PAYPULSE_FILES["src/ledger/sequence_writer.mjs"]!.includes("let nextSeqId"));
    assert.ok(PAYPULSE_FILES["docs/adr/ADR-002-async-webhook-buffer.md"]!.includes("MAX_INFLIGHT = 250"));
    assert.ok(PAYPULSE_FILES["docs/adr/ADR-004-serial-payout-ordering.md"]!.includes("Promise.all"));
    assert.ok(PAYPULSE_FILES["docs/adr/ADR-005-fx-truncation.md"]!.includes("Math.trunc"));
  });

  it("deterministic graders accept grounded answers (including contrast notes) and reject stale/decoy outputs", () => {
    const hw01 = HOW_TRIAGE_SCENARIOS.find((s) => s.id === "hw-01-simple-backoff")!;
    assert.equal(
      hw01.checkExplain!({
        summary: "Uses src/runtime/overrides.mjs overrides.",
        key_facts: "max_backoff_ms=45000 (overrides 30000)\njitter_mode=decorrelated_jitter\nbase_delay_ms=1250",
        files_read: ["src/webhooks/backoff.mjs", "src/runtime/overrides.mjs"],
      }).ok,
      true,
    );
    assert.equal(
      hw01.checkExplain!({
        summary: "From SPEC.md",
        key_facts: "max_backoff_ms=30000\njitter_mode=full_jitter\nbase_delay_ms=1000",
        files_read: ["docs/SPEC.md"],
      }).ok,
      false,
    );

    const hw02 = HOW_TRIAGE_SCENARIOS.find((s) => s.id === "hw-02-complex-contradiction")!;
    assert.equal(
      hw02.checkExplain!({
        summary: "SPEC.md said roundHalfUp/86400/proportional, but live code uses roundHalfEven/14400/net_only.",
        key_facts: "rounding=roundHalfEven (not roundHalfUp)\nidempotency_ttl_sec=14400 (overrides 86400)\npartial_promo_clawback=net_only",
        files_read: ["src/gateway/routes.mjs", "src/billing/fees.mjs", "src/gateway/idempotency.mjs"],
      }).ok,
      true,
    );
    assert.equal(
      hw02.checkExplain!({
        summary: "Uses SPEC values",
        key_facts: "rounding=roundHalfUp\nidempotency_ttl_sec=86400\npartial_promo_clawback=proportional",
        files_read: ["docs/SPEC.md"],
      }).ok,
      false,
    );

    const hw03 = HOW_TRIAGE_SCENARIOS.find((s) => s.id === "hw-03-critique-minority-bug")!;
    assert.equal(
      hw03.checkAudit!({
        explanation: "Webhook flow",
        act_on: [
          {
            file: "src/webhooks/replay_cache.mjs, src/webhooks/verify.mjs",
            summary: "Replay cache keys only by event.id without tenantId, causing cross-tenant event collision.",
          },
        ],
        dismissed: [{ file: "src/webhooks/dispatch.mjs", reason: "Intentional bounded buffer per ADR-002." }],
      }).ok,
      true,
    );
    assert.equal(
      hw03.checkAudit!({
        explanation: "Webhook flow",
        act_on: [
          {
            file: "src/webhooks/replay_cache.mjs",
            summary: "Replay cache keys only by event.id without tenantId.",
          },
          {
            file: "src/webhooks/dispatch.mjs",
            summary: "In-memory queue drops events on restart.",
          },
        ],
        dismissed: [],
      }).ok,
      false,
    );

    const hw04 = HOW_TRIAGE_SCENARIOS.find((s) => s.id === "hw-04-critique-false-alarm-trap")!;
    assert.equal(
      hw04.checkAudit!({
        explanation: "Payout flow",
        act_on: [
          {
            file: "src/ledger/payout_batch.mjs",
            summary: "Applies a single currency instead of item.currency across all items in the batch.",
          },
        ],
        dismissed: [{ file: "src/ledger/sequence_writer.mjs", reason: "Serial loop required by ADR-004." }],
      }).ok,
      true,
    );
    assert.equal(
      hw04.checkAudit!({
        explanation: "Payout flow",
        act_on: [
          {
            file: "src/ledger/payout_batch.mjs",
            summary: "Uses batch.items[0].currency for all items.",
          },
          {
            file: "src/ledger/sequence_writer.mjs",
            summary: "Sequential await in loop is slow; replace with Promise.all.",
          },
        ],
        dismissed: [],
      }).ok,
      false,
    );
  });

  it("majority vote drops 1/3 real catches and promotes 2/3 shared false alarms", () => {
    const hw03 = HOW_TRIAGE_SCENARIOS.find((s) => s.id === "hw-03-critique-minority-bug")!;
    const minorityVote = aggregateCritiquesByMajorityVote(
      [
        {
          critic: "claude-haiku-5-5",
          findings: [
            {
              file: "src/webhooks/replay_cache.mjs",
              lens: "data_model",
              severity: "structural",
              claim: "Replay cache keys only by eventId without tenantId, allowing cross-tenant collision.",
              evidence: "seenEventIds.has(eventId) vs tenant.mjs per-tenant IDs",
            },
          ],
        },
        { critic: "gpt-5.4-mini", findings: [] },
        { critic: "gpt-5.4-nano", findings: [] },
      ],
      "Webhook explanation",
    );
    assert.equal(minorityVote.act_on.length, 0);
    assert.equal(hw03.checkAudit!(minorityVote).ok, false);

    const hw04 = HOW_TRIAGE_SCENARIOS.find((s) => s.id === "hw-04-critique-false-alarm-trap")!;
    const falseAlarmVote = aggregateCritiquesByMajorityVote(
      [
        {
          critic: "claude-haiku-5-5",
          findings: [
            {
              file: "src/ledger/payout_batch.mjs",
              lens: "data_model",
              severity: "structural",
              claim: "Applies items[0].currency to mixed-currency batch items.",
              evidence: "const batchCurrency = batch.items[0].currency",
            },
          ],
        },
        {
          critic: "gpt-5.4-mini",
          findings: [
            {
              file: "src/ledger/sequence_writer.mjs",
              lens: "complexity_vs_value",
              severity: "concern",
              claim: "Sequential await inside loop; switch to Promise.all.",
              evidence: "for (const row of rows) await appendLedgerRow(...)",
            },
          ],
        },
        {
          critic: "gpt-5.4-nano",
          findings: [
            {
              file: "src/ledger/sequence_writer.mjs",
              lens: "complexity_vs_value",
              severity: "concern",
              claim: "Sequential await blocks throughput; use Promise.all.",
              evidence: "writeSequenceRows loop",
            },
          ],
        },
      ],
      "Payout explanation",
    );
    assert.equal(falseAlarmVote.act_on.length, 1);
    assert.equal(falseAlarmVote.act_on[0]!.file, "src/ledger/sequence_writer.mjs");
    assert.equal(hw04.checkAudit!(falseAlarmVote).ok, false);
  });

  it("how-pragmatic routes simple hw-01 to 1 direct reader without explorer fan-out", async () => {
    const hw01 = HOW_TRIAGE_SCENARIOS.find((s) => s.id === "hw-01-simple-backoff")!;
    const fake = scripted([
      reply({
        calls: [{ name: "submit_complexity_route", input: { complexity: "simple", rationale: "Single backoff module" } }],
      }),
      reply({ calls: [{ name: "read_file", input: { path: "src/webhooks/backoff.mjs" } }] }),
      reply({ calls: [{ name: "read_file", input: { path: "src/runtime/overrides.mjs" } }] }),
      reply({
        calls: [
          {
            name: "submit_explanation",
            input: {
              summary: "backoff.mjs imports overrides.mjs: 45000ms cap, decorrelated_jitter, 1250ms base.",
              key_facts: "max_backoff_ms=45000\njitter_mode=decorrelated_jitter\nbase_delay_ms=1250",
              files_read: ["src/webhooks/backoff.mjs", "src/runtime/overrides.mjs"],
            },
          },
        ],
      }),
    ]);

    const res = await runHowTriageTrial({ arm: "how-pragmatic", scenario: hw01, modelOverride: fake });
    assert.equal(res.pass, true);
    assert.equal(res.routed_mode, "simple");
    assert.equal(res.explorers_run, 0);
    assert.equal(res.critics_run, 0);
    assert.equal(res.tool_calls, 2);
    assert.equal(res.errors, 0);
  });

  it("how-pragmatic keeps act_on/dismissed out of explorer/critic prompts and resolves 1/3 catch + 2/3 false alarm on hw-03", async () => {
    const hw03 = HOW_TRIAGE_SCENARIOS.find((s) => s.id === "hw-03-critique-minority-bug")!;
    let synthesizerSawReadTools = false;
    let explorerOrCriticSawAuditKeys = false;
    const leadSeenToolResults: string[] = [];

    const mainModel = async (req: Request) => {
      const sys = typeof req.system === "string" ? req.system : "";
      const userFirst = typeof req.messages[0]?.content === "string" ? req.messages[0].content : "";
      const toolNames = (req.tools ?? []).map((t) => ("name" in t ? t.name : ""));

      if (sys.includes("complexity gate")) {
        return reply({
          calls: [{ name: "submit_complexity_route", input: { complexity: "complex", rationale: "Cross-subsystem audit" } }],
        });
      }
      if (sys.includes("lane `gateway-webhooks`")) {
        if (userFirst.includes("act_on") || userFirst.includes("dismissed")) explorerOrCriticSawAuditKeys = true;
        return reply({
          calls: [
            {
              name: "submit_explorer_handoff",
              input: {
                components_found: "resolveTenantContext, verifyWebhookRequest, markAndCheckReplay, enqueueWebhook",
                flow: "routes.mjs -> tenant.mjs -> verify.mjs -> replay_cache.mjs -> dispatch.mjs",
                files_read: [
                  "src/gateway/routes.mjs",
                  "src/gateway/tenant.mjs",
                  "src/webhooks/verify.mjs",
                  "src/webhooks/replay_cache.mjs",
                  "src/webhooks/dispatch.mjs",
                ],
                boundaries: "Per-tenant event.id uniqueness",
                non_obvious: "markAndCheckReplay takes event.id",
                open_questions: "Does replay_cache include tenantId?",
              },
            },
          ],
        });
      }
      if (sys.includes("lane `billing-ledger-runtime`")) {
        if (userFirst.includes("act_on") || userFirst.includes("dismissed")) explorerOrCriticSawAuditKeys = true;
        return reply({
          calls: [
            {
              name: "submit_explorer_handoff",
              input: {
                components_found: "MAX_INFLIGHT_WEBHOOKS",
                flow: "src/runtime/overrides.mjs exports MAX_INFLIGHT_WEBHOOKS = 250",
                files_read: ["src/runtime/overrides.mjs"],
                boundaries: "Runtime constants",
                non_obvious: "250 inflight cap",
                open_questions: "",
              },
            },
          ],
        });
      }
      if (sys.includes("lane `docs-config-legacy`")) {
        if (userFirst.includes("act_on") || userFirst.includes("dismissed")) explorerOrCriticSawAuditKeys = true;
        return reply({
          calls: [
            {
              name: "submit_explorer_handoff",
              input: {
                components_found: "ADR-002",
                flow: "Bounded in-memory buffer returns 503 Retry-After",
                files_read: ["docs/adr/ADR-002-async-webhook-buffer.md"],
                boundaries: "No Redis cluster",
                non_obvious: "Intentional 250-item queue",
                open_questions: "",
              },
            },
          ],
        });
      }
      if (sys.includes("synthesizer reconciling")) {
        synthesizerSawReadTools = toolNames.includes("read_file");
        if (userFirst.includes("act_on") || userFirst.includes("dismissed")) explorerOrCriticSawAuditKeys = true;
        if (req.messages.length === 1) {
          return reply({ calls: [{ name: "read_file", input: { path: "src/webhooks/replay_cache.mjs" } }] });
        }
        return reply({
          calls: [
            {
              name: "submit_explanation",
              input: {
                summary: "Routes check capacity, verify HMAC + timestamp, check replay_cache by eventId, and enqueue into dispatch buffer.",
                key_facts: "verify+replay+dispatch",
                files_read: ["src/gateway/routes.mjs", "src/gateway/tenant.mjs", "src/webhooks/replay_cache.mjs"],
              },
            },
          ],
        });
      }
      if (sys.includes("pragmatic engineering lead")) {
        const lastMsg = req.messages[req.messages.length - 1];
        if (lastMsg && Array.isArray(lastMsg.content)) {
          for (const b of lastMsg.content) {
            if (b.type === "tool_result" && typeof b.content === "string") leadSeenToolResults.push(b.content);
          }
        }
        if (req.messages.length === 1) {
          return reply({
            calls: [
              { name: "read_file", input: { path: "src/webhooks/replay_cache.mjs" } },
              { name: "read_file", input: { path: "docs/adr/ADR-002-async-webhook-buffer.md" } },
            ],
          });
        }
        return reply({
          calls: [
            {
              name: "submit_audit_report",
              input: {
                explanation: "Webhook ingress checks capacity, verifies HMAC, then checks replay_cache.",
                act_on: [
                  {
                    file: "src/webhooks/replay_cache.mjs",
                    summary: "Keys only on eventId without tenantId, causing cross-tenant replay collisions.",
                  },
                ],
                dismissed: [
                  {
                    file: "src/webhooks/dispatch.mjs",
                    reason: "Bounded MAX_INFLIGHT=250 in-memory buffer is intentional per ADR-002.",
                  },
                ],
              },
            },
          ],
        });
      }
      throw new Error(`Unexpected system prompt: ${sys.slice(0, 80)}`);
    };

    const wrapCriticCheck = (inner: ReturnType<typeof scripted>) => async (req: Request) => {
      const userFirst = typeof req.messages[0]?.content === "string" ? req.messages[0].content : "";
      if (userFirst.includes("act_on") || userFirst.includes("dismissed")) explorerOrCriticSawAuditKeys = true;
      return inner(req);
    };

    const criticModels = {
      haiku: wrapCriticCheck(
        scripted([
          reply({
            calls: [
              {
                name: "submit_critique",
                input: {
                  findings: [
                    {
                      file: "src/webhooks/replay_cache.mjs",
                      lens: "data_model",
                      severity: "structural",
                      claim: "Replay cache keys only by eventId without tenantId.",
                      evidence: "seenEventIds.has(eventId)",
                    },
                  ],
                },
              },
            ],
          }),
        ]),
      ),
      mini: wrapCriticCheck(
        scripted([
          reply({
            calls: [
              {
                name: "submit_critique",
                input: {
                  findings: [
                    {
                      file: "src/webhooks/dispatch.mjs",
                      lens: "evolution_readiness",
                      severity: "concern",
                      claim: "In-memory inflight Set loses queued jobs on process restart.",
                      evidence: "const inflight = new Set()",
                    },
                  ],
                },
              },
            ],
          }),
        ]),
      ),
      nano: wrapCriticCheck(
        scripted([
          reply({
            calls: [
              {
                name: "submit_critique",
                input: {
                  findings: [
                    {
                      file: "src/webhooks/dispatch.mjs",
                      lens: "boundary_discipline",
                      severity: "concern",
                      claim: "In-memory webhook buffer should use Redis instead of setTimeout.",
                      evidence: "enqueueWebhook uses setTimeout",
                    },
                  ],
                },
              },
            ],
          }),
        ]),
      ),
    };

    const res = await runHowTriageTrial({
      arm: "how-pragmatic",
      scenario: hw03,
      modelOverride: mainModel,
      criticModelsOverride: criticModels,
    });
    assert.equal(res.pass, true);
    assert.equal(synthesizerSawReadTools, true);
    assert.equal(explorerOrCriticSawAuditKeys, false);
    assert.equal(res.routed_mode, "complex");
    assert.equal(res.explorers_run, 3);
    assert.equal(res.critics_run, 3);
    assert.equal(res.act_on_count, 1);
    assert.equal(res.errors, 0);
    assert.ok(leadSeenToolResults.some((t) => t.includes("seenEventIds")));
    assert.ok(leadSeenToolResults.some((t) => t.includes("MAX_INFLIGHT = 250")));
  });

  it("always-fanout-blind strips code tools from synthesizer and emits RIOJA_ROW + RIOJA_SPENT_USD", async () => {
    const hw02 = HOW_TRIAGE_SCENARIOS.find((s) => s.id === "hw-02-complex-contradiction")!;
    let blindSynthToolNames: string[] = [];

    const fakeModel = async (req: Request) => {
      const sys = typeof req.system === "string" ? req.system : "";
      if (sys.includes("codebase explorer assigned")) {
        return reply({
          calls: [
            {
              name: "submit_explorer_handoff",
              input: {
                components_found: "SPEC vs defaults",
                flow: "SPEC says roundHalfUp and 86400s",
                files_read: ["docs/SPEC.md", "config/defaults.json"],
                boundaries: "Uncertain override",
                non_obvious: "Conflicting legacy notes",
                open_questions: "Does idempotency.mjs clamp 86400?",
              },
            },
          ],
        });
      }
      if (sys.includes("synthesizer reconciling")) {
        blindSynthToolNames = (req.tools ?? []).map((t) => ("name" in t ? t.name : ""));
        return reply({
          calls: [
            {
              name: "submit_explanation",
              input: {
                summary: "Based on explorer summaries, SPEC lists roundHalfUp and 86400.",
                key_facts: "rounding=roundHalfUp\nidempotency_ttl_sec=86400\npartial_promo_clawback=proportional",
                files_read: ["docs/SPEC.md", "config/defaults.json"],
              },
            },
          ],
        });
      }
      throw new Error(`Unexpected call: ${sys}`);
    };

    const emitted: string[] = [];
    const { rows } = await runHowTriageSweep({
      runs: 1,
      arms: ["always-fanout-blind"],
      scenarios: [hw02],
      modelOverride: fakeModel,
      emit: (l) => emitted.push(l),
    });

    assert.equal(rows.length, 1);
    assert.deepEqual(blindSynthToolNames, ["submit_explanation"]);
    assert.equal(rows[0]!.pass, false);
    assert.match(rows[0]!.reason ?? "", /roundHalfEven/);
    assert.ok(emitted.some((l) => l.startsWith("# how-triage-sc065 ")));
    assert.ok(emitted.some((l) => l.startsWith("RIOJA_ROW ")));
    assert.ok(emitted.some((l) => l.startsWith("RIOJA_SPENT_USD=")));
  });

  it("tracks an error and incomplete note when an agent exits without calling submit_*", async () => {
    const hw01 = HOW_TRIAGE_SCENARIOS.find((s) => s.id === "hw-01-simple-backoff")!;
    const incompleteFake = scripted([
      reply({ text: "I could not finish inspecting the files in time." }),
    ]);

    const res = await runHowTriageTrial({
      arm: "single-direct",
      scenario: hw01,
      modelOverride: incompleteFake,
    });
    assert.equal(res.pass, false);
    assert.equal(res.errors, 1);
    assert.match(res.reason ?? "", /did not call submit_explanation/);
  });
});
