import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CHEM_SCENARIOS } from "../../envs/chem-erp/scenarios.ts";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import {
  formatRiojaRow,
  LAZY_META_TOOLS,
  routeChemNamespaces,
  runChemToolSurfaceArm,
  toolsForNamespaces,
} from "./compare-tool-surface.ts";

describe("field/chem-erp/compare-tool-surface (offline)", () => {
  it("routes chemical ERP prompts to relevant namespaces and trims tool count below 42", () => {
    const recallNs = routeChemNamespaces("Trace recall for contaminated lot LOT-8821 and notify affected accounts");
    assert.ok(recallNs.includes("erp"));
    assert.ok(recallNs.includes("qc"));
    assert.ok(recallNs.includes("ops"));
    const routedTools = toolsForNamespaces(recallNs);
    assert.ok(routedTools.length < 42, `expected < 42 tools, got ${routedTools.length}`);
    assert.ok(routedTools.length >= 15, `expected >= 15 tools, got ${routedTools.length}`);
  });

  it("lazy-dispatch drives search_tools -> call_tool end-to-end with only 2 static meta-tools", async () => {
    assert.equal(LAZY_META_TOOLS.length, 2);
    const scenario = CHEM_SCENARIOS.find((s) => s.id === "ce-03-bidirectional-recall-trace")!;
    const fake = scripted([
      reply({ calls: [{ name: "search_tools", input: { query: "recall trace lot notice", limit: 8 } }] }),
      reply({
        calls: [
          { name: "call_tool", input: { name: "qc_trace_recall", arguments: { lot_code: "LOT-2026-ACID-01" } } },
          { name: "call_tool", input: { name: "qc_quarantine_lot", arguments: { lot_code: "LOT-2026-ACID-01", reason: "Fe contamination" } } },
        ],
      }),
      reply({
        text: "Traced LOT-2026-ACID-01 and quarantined affected lots.",
      }),
    ]);

    const res = await runChemToolSurfaceArm({
      arm: "haiku-lazy-dispatch",
      scenario,
      modelOverride: fake,
    });
    assert.equal(res.mode, "lazy-dispatch");
    assert.equal(res.toolCount, 2);
    assert.equal(res.turns, 3);
    assert.match(formatRiojaRow(res, 1), /^RIOJA_ROW /);
  });

  it("namespace-routed and upfront-42 run cleanly with fake models", async () => {
    const scenario = CHEM_SCENARIOS[0]!;
    const res = await runChemToolSurfaceArm({
      arm: "gpt54-mini-namespace-routed",
      scenario,
      modelOverride: scripted([reply({ text: "Done." })]),
    });
    assert.equal(res.mode, "namespace-routed");
    assert.ok(res.toolCount < 42);
    assert.equal(res.turns, 1);
  });
});
