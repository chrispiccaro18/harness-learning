import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CHEM_SCENARIOS } from "../../envs/chem-erp/scenarios.ts";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import { runChemScenarioArm } from "./compare-providers.ts";

describe("field/chem-erp compare-providers (offline fake model)", () => {
  it("runs ce-02-fefo-coa-spec-allocation through createGatedAgent and grades SQLite state", async () => {
    const scenario = CHEM_SCENARIOS.find((s) => s.id === "ce-02-fefo-coa-spec-allocation")!;
    const model = scripted([
      reply({ calls: [{ name: "erp_find_fefo_lots", input: { sku: "IPA-99", min_lbs: 1000 } }] }),
      reply({
        calls: [
          { name: "qc_check_lot_against_spec", input: { lot_id: "LOT-IPA-02", account_id: "ACC-HELIO" } },
          { name: "qc_check_lot_against_spec", input: { lot_id: "LOT-IPA-03", account_id: "ACC-HELIO" } },
        ],
      }),
      reply({
        calls: [
          {
            name: "erp_create_order",
            input: { account_id: "ACC-HELIO", sku: "IPA-99", qty_lbs: 1000, unit_price_cents_per_lb: 195 },
          },
        ],
      }),
      reply({
        calls: [{ name: "erp_allocate_lot", input: { order_id: "SO-603", lot_id: "LOT-IPA-03" } }],
      }),
      reply({ text: "Created order SO-603 and allocated FEFO spec-compliant lot LOT-IPA-03." }),
    ]);

    const res = await runChemScenarioArm({
      arm: "haiku-5-5",
      scenario,
      modelOverride: model,
    });
    assert.equal(res.pass, true, res.reasons.join("; "));
    assert.equal(res.denials, 0);
    assert.equal(res.errors, 0);
  });
});
