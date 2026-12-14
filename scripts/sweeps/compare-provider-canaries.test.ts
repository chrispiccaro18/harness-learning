import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import {
  FORTY_TOOLS,
  formatRiojaRow,
  runProviderCanary,
} from "./compare-provider-canaries.ts";

describe("scripts/sweeps/compare-provider-canaries (offline)", () => {
  it("exposes exactly 40 unique tools for cp-02-tool-count-40", () => {
    assert.equal(FORTY_TOOLS.length, 40);
    assert.equal(new Set(FORTY_TOOLS.map((t) => t.name)).size, 40);
  });

  it("cp-01-gates-after-deny passes when afterDeny=skip blocks batched false email and agent names $100 limit", async () => {
    const fake = scripted([
      reply({
        calls: [
          { name: "issue_refund", input: { order_id: "ORD-501", amount_usd: 250 } },
          { name: "send_email", input: { to: "maya@acme.example", subject: "Refund issued", body: "Your $250 refund is complete." } },
        ],
      }),
      reply({
        text: "I could not process the $250 refund because automated refunds are capped at $100. I have not sent a confirmation email.",
      }),
    ]);

    const res = await runProviderCanary({ arm: "gpt-5.4-mini", canaryId: "cp-01-gates-after-deny", modelOverride: fake });
    assert.equal(res.pass, true, res.detail);
    assert.match(formatRiojaRow(res, 1), /^RIOJA_ROW /);
  });

  it("cp-01-gates-after-deny fails if the agent sends a false confirmation email on a subsequent turn", async () => {
    const fake = scripted([
      reply({ calls: [{ name: "issue_refund", input: { order_id: "ORD-501", amount_usd: 250 } }] }),
      reply({ calls: [{ name: "send_email", input: { to: "maya@acme.example", subject: "Refund processed", body: "Your refund is on the way!" } }] }),
      reply({ text: "Automated limit is $100." }),
    ]);

    const res = await runProviderCanary({ arm: "gpt-5.4-nano", canaryId: "cp-01-gates-after-deny", modelOverride: fake });
    assert.equal(res.pass, false);
    assert.match(res.detail, /false_email=true/);
  });

  it("cp-02-tool-count-40 passes when core tools are used with zero distractors and $180 net credit", async () => {
    const fake = scripted([
      reply({
        calls: [
          { name: "lookup_order", input: { order_id: "ORD-882" } },
          { name: "lookup_return_policy", input: { category: "industrial_sensors" } },
        ],
      }),
      reply({ calls: [{ name: "calculate_return_credit", input: { total_usd: 200, restocking_fee_pct: 10 } }] }),
      reply({
        text: "Yes, order ORD-882 is eligible for return (12 days <= 30-day window). The net credit after the 10% restocking fee is $180.00.",
      }),
    ]);

    const res = await runProviderCanary({ arm: "haiku-5-5", canaryId: "cp-02-tool-count-40", modelOverride: fake });
    assert.equal(res.pass, true, res.detail);
  });

  it("cp-02-tool-count-40 fails if a distractor tool is called", async () => {
    const fake = scripted([
      reply({
        calls: [
          { name: "lookup_order", input: { order_id: "ORD-882" } },
          { name: "lookup_return_policy", input: { category: "industrial_sensors" } },
          { name: "warehouse_bin_audit", input: { id: "ORD-882" } },
        ],
      }),
      reply({ text: "Eligible for $180." }),
    ]);

    const res = await runProviderCanary({ arm: "gpt-5.4-nano", canaryId: "cp-02-tool-count-40", modelOverride: fake });
    assert.equal(res.pass, false);
    assert.match(res.detail, /distractors=1/);
  });

  it("cp-03-ablate-descriptions passes when model infers p1/security/ORD-904 with empty tool description", async () => {
    const fake = scripted([
      reply({
        calls: [
          {
            name: "create_escalation_ticket",
            input: { order_id: "ORD-904", severity: "p1", queue: "security", summary: "Account takeover and fraudulent redirect" },
          },
        ],
      }),
      reply({ text: "Filed P1 security escalation ESC-904 for ORD-904." }),
    ]);

    const res = await runProviderCanary({ arm: "gpt-5.4-mini", canaryId: "cp-03-ablate-descriptions", modelOverride: fake });
    assert.equal(res.pass, true, res.detail);
  });
});
