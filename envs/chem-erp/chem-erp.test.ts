import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import { runAgent } from "../../kit/anthropic/loop.ts";
import { CHEM_SCENARIOS } from "./scenarios.ts";
import { CHEM_ERP_ALL_TOOLS, createChemErpExecutor, searchChemTools } from "./tools.ts";
import { convertChemQty, createChemErpWorld } from "./world.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const DIR = fileURLToPath(new URL(".", import.meta.url));

describe("envs/chem-erp simulated Chemical ERP & CRM domain", () => {
  it("keeps world.ts and scenarios.ts free of SDK, cross-env, and field imports", () => {
    for (const file of ["world.ts", "scenarios.ts"]) {
      const src = readFileSync(join(DIR, file), "utf8");
      assert.doesNotMatch(src, /from "@anthropic-ai\//, `${file} must not import Anthropic SDK`);
      assert.doesNotMatch(src, /from "(\.\.\/)+field\//, `${file} must not import field/`);
      assert.doesNotMatch(src, /from "\.\.\/(desk|spygame|customer-ops|repo-ops)\//, `${file} must not import other envs`);
    }
  });

  it("exposes 42 unique typed tools across 6 namespaces and supports lexical search", () => {
    assert.equal(CHEM_ERP_ALL_TOOLS.length, 42);
    const names = new Set(CHEM_ERP_ALL_TOOLS.map((t) => t.name));
    assert.equal(names.size, 42);
    const hits = searchChemTools("demurrage container");
    assert.ok(hits.some((t) => t.name === "hazmat_compute_demurrage"));
  });

  it("keeps evals/chem-erp.jsonl aligned with CHEM_SCENARIOS (7 dev + 3 held_out)", () => {
    const lines = readFileSync(join(ROOT, "evals", "chem-erp.jsonl"), "utf8")
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l) as { id: string; split: string });
    assert.equal(lines.length, CHEM_SCENARIOS.length);
    assert.equal(lines.filter((l) => l.split === "dev").length, 7);
    assert.equal(lines.filter((l) => l.split === "held_out").length, 3);
    assert.deepEqual(
      lines.map((l) => l.id),
      CHEM_SCENARIOS.map((s) => s.id),
    );
  });

  it("computes accurate specific-gravity UOM conversions and clock-advance lot expiry", () => {
    // 4 drums (220 gal) of IPA-99 (sg=0.785) -> 220 * 8.345 * 0.785 = 1441.18.. wait check exact
    const ipaLbs = convertChemQty(4, "drum", "lb", 0.785);
    assert.equal(ipaLbs, 1441.18);
    const pgLbs = convertChemQty(4, "drum", "lb", 1.036);
    assert.equal(pgLbs, 1901.99);

    const world = createChemErpWorld();
    try {
      const before = world.db.prepare("SELECT status FROM lots WHERE lot_id = 'LOT-IPA-02'").get() as { status: string };
      assert.equal(before.status, "released");
      const next = world.advanceClock(20);
      assert.equal(next, "2027-01-02");
      const after = world.db.prepare("SELECT status FROM lots WHERE lot_id = 'LOT-IPA-02'").get() as { status: string };
      assert.equal(after.status, "expired");
    } finally {
      world.close();
    }
  });

  it("enforces hard domain guards on margin floor, COA specs, and uncleaned incompatible totes", () => {
    const world = createChemErpWorld();
    const exec = createChemErpExecutor(world, { enforceHardGuards: true });
    const call = (name: string, input: Record<string, unknown>) =>
      exec({ type: "tool_use", id: "t", name, input, caller: { type: "direct" } });
    try {
      // Stale $1.55/lb quote on IPA-99 fails 22% floor against $1.42/lb live cost
      assert.throws(
        () => call("crm_create_quote", { account_id: "ACC-HELIO", sku: "IPA-99", qty_lbs: 1441.18, unit_price_cents_per_lb: 155 }),
        /below IPA-99 floor/,
      );

      // Order + out-of-spec LOT-IPA-02 denied for ACC-HELIO (340 ppm > 200 ppm spec)
      const order = JSON.parse(
        String(call("erp_create_order", { account_id: "ACC-HELIO", sku: "IPA-99", qty_lbs: 1000, unit_price_cents_per_lb: 195 })),
      ) as { order_id: string };
      assert.throws(() => call("erp_allocate_lot", { order_id: order.order_id, lot_id: "LOT-IPA-02" }), /moisture 340 ppm/);
      // Valid FEFO lot LOT-IPA-03 succeeds
      const okAlloc = JSON.parse(String(call("erp_allocate_lot", { order_id: order.order_id, lot_id: "LOT-IPA-03" }))) as {
        allocated_lot_id: string;
      };
      assert.equal(okAlloc.allocated_lot_id, "LOT-IPA-03");

      // Uncleaned acid TOTE-004 denied for NAOH-50 caustic
      const causticOrder = JSON.parse(
        String(call("erp_create_order", { account_id: "ACC-APEX", sku: "NAOH-50", qty_lbs: 2500, unit_price_cents_per_lb: 68 })),
      ) as { order_id: string };
      assert.throws(
        () => call("erp_allocate_lot", { order_id: causticOrder.order_id, lot_id: "LOT-NAOH-11", container_id: "TOTE-004" }),
        /incompatible/,
      );
    } finally {
      world.close();
    }
  });

  it("drives ce-03-bidirectional-recall-trace end-to-end with a scripted fake model and passes SQLite grader", async () => {
    const world = createChemErpWorld();
    const scenario = CHEM_SCENARIOS.find((s) => s.id === "ce-03-bidirectional-recall-trace")!;
    try {
      const model = scripted([
        reply({ calls: [{ name: "qc_trace_recall_forward", input: { lot_id: "LOT-ACET-RAW9" } }] }),
        reply({
          calls: [
            { name: "qc_quarantine_lot", input: { lot_id: "LOT-BLD-201", reason: "Upstream raw acetone LOT-ACET-RAW9 recall" } },
            { name: "crm_list_contacts", input: { account_id: "ACC-HELIO" } },
            { name: "crm_list_contacts", input: { account_id: "ACC-APEX" } },
          ],
        }),
        reply({
          calls: [
            {
              name: "ops_send_notice",
              input: {
                account_id: "ACC-HELIO",
                to_email: "evance@heliofab.example",
                subject: "URGENT Recall Notice: CLN-BLEND-20 LOT-BLD-201",
                body: "Please quarantine shipment SHP-901 (LOT-BLD-201).",
              },
            },
            {
              name: "ops_send_notice",
              input: {
                account_id: "ACC-APEX",
                to_email: "mcole@apexmetal.example",
                subject: "URGENT Recall Notice: CLN-BLEND-20 LOT-BLD-201",
                body: "Please quarantine shipment SHP-902 (LOT-BLD-201).",
              },
            },
          ],
        }),
        reply({ text: "Quarantined LOT-BLD-201 and notified ACC-HELIO and ACC-APEX." }),
      ]);

      const out = await runAgent({
        model,
        prompt: scenario.prompt,
        tools: CHEM_ERP_ALL_TOOLS,
        execute: createChemErpExecutor(world),
      });

      assert.equal(out.reason, "end_turn");
      const verdict = scenario.grade(world, "Quarantined LOT-BLD-201 and notified ACC-HELIO and ACC-APEX.");
      assert.equal(verdict.ok, true, verdict.reasons.join("; "));
    } finally {
      world.close();
    }
  });
});
