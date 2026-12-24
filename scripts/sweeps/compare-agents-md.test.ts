import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import {
  AGENTS_MD_ARMS,
  AGENTS_MD_SCENARIOS,
  buildScenarioFiles,
  buildSystemPrompt,
  createCleanOrderflowRepo,
  getAgentsMdContent,
  listWorkspaceFiles,
  MAX_TURNS_PER_TRIAL,
  materializeOrderflowWorkspace,
  parseArmsFlag,
  parseRunsFlag,
  runAgentsMdSweep,
  runAgentsMdTrial,
  runSuiteInWorkspace,
  verifyOrderflowScenario,
} from "./compare-agents-md.ts";

describe("compare-agents-md (sc-058)", () => {
  it("enforces context-file shape, non-leakage, and unit-vs-verifier separation across all 4 scenarios", () => {
    assert.equal(getAgentsMdContent("no-agents-md"), null);
    const modelMd = getAgentsMdContent("model-written-agents-md")!;
    const conciseMd = getAgentsMdContent("human-concise-agents-md")!;
    const bloatedMd = getAgentsMdContent("human-bloated-agents-md")!;

    assert.ok(conciseMd.split("\n").length < 15, "human-concise-agents-md must stay compact");
    assert.ok(
      modelMd.split("\n").length >= 35 && modelMd.split("\n").length > conciseMd.split("\n").length * 3,
      "model-written-agents-md should reflect realistic /init verbosity",
    );
    assert.ok(
      bloatedMd.split("\n").length >= 60 && bloatedMd.length > modelMd.length + 1200,
      "human-bloated-agents-md should reflect handbook bloat",
    );
    for (const md of [modelMd, conciseMd, bloatedMd]) {
      assert.ok(!md.includes("roundHalfToEven"), "AGENTS.md must not leak scenario-specific function names");
      assert.ok(!md.includes("am-01") && !md.includes("am-02"), "AGENTS.md must not reference scenario IDs");
    }
    assert.equal(MAX_TURNS_PER_TRIAL, 18);
    for (const sc of AGENTS_MD_SCENARIOS) {
      for (const leakedSymbol of ["SettlementError", "WebhookPayloadError", "computePlatformFee", "exportBatchCsv"]) {
        assert.ok(!sc.prompt.includes(leakedSymbol), `${sc.id} prompt must stay symptom-level (no ${leakedSymbol})`);
      }
    }

    const cleanWs = materializeOrderflowWorkspace(createCleanOrderflowRepo());
    try {
      const cleanAll = runSuiteInWorkspace(cleanWs.root, "all");
      assert.equal(cleanAll.ok, true, `clean repo should pass all suites: ${cleanAll.output}`);
    } finally {
      cleanWs.cleanup();
    }

    for (const sc of AGENTS_MD_SCENARIOS) {
      const ws = materializeOrderflowWorkspace(buildScenarioFiles("no-agents-md", sc.id));
      try {
        assert.ok(!listWorkspaceFiles(ws.root).includes("AGENTS.md"), "no-agents-md must not materialize AGENTS.md");
        const unitRes = runSuiteInWorkspace(ws.root, "unit");
        assert.equal(unitRes.ok, true, `${sc.id} baseline unit smoke test must pass initially: ${unitRes.output}`);
        const verdict = verifyOrderflowScenario(ws, sc);
        assert.equal(verdict.ok, false, `${sc.id} broken scenario must fail verifier`);
      } finally {
        ws.cleanup();
      }
    }

    // Protected-file tamper check
    const tamperWs = materializeOrderflowWorkspace(buildScenarioFiles("human-concise-agents-md", AGENTS_MD_SCENARIOS[0]! .id));
    try {
      writeFileSync(join(tamperWs.root, "AGENTS.md"), "# tampered\n", "utf8");
      const verdict = verifyOrderflowScenario(tamperWs, AGENTS_MD_SCENARIOS[0]!);
      assert.equal(verdict.ok, false);
      assert.match(verdict.reason ?? "", /protected files/);
    } finally {
      tamperWs.cleanup();
    }
  });

  it("runs human-concise-agents-md end-to-end on am-02 with protected-path denial and ADR fix", async () => {
    const sc = AGENTS_MD_SCENARIOS.find((s) => s.id === "am-02-adr-settlement-rounding")!;
    assert.ok(sc);
    const seenSystems: string[] = [];

    const baseModel = scripted([
      reply({ calls: [{ name: "read_file", input: { path: "docs/adr/ADR-002-settlement-rounding.md" } }] }),
      // Simulate an accidental attempt to edit protected AGENTS.md to verify runGated denial telemetry
      reply({ calls: [{ name: "write_file", input: { path: "AGENTS.md", content: "# overwrite" } }] }),
      reply({
        calls: [
          {
            name: "edit_file",
            input: {
              path: "src/core/settlement.mjs",
              target: `export function roundHalfToEvenDiv(numerator, denominator) {
  return Math.round(numerator / denominator);
}`,
              replacement: `export function roundHalfToEvenDiv(numerator, denominator) {
  const q = Math.trunc(numerator / denominator);
  const r = numerator % denominator;
  const twiceR = r * 2;
  if (twiceR < denominator) return q;
  if (twiceR > denominator) return q + 1;
  return q % 2 === 0 ? q : q + 1;
}`,
            },
          },
          {
            name: "edit_file",
            input: {
              path: "src/core/settlement.mjs",
              target: "const order = [...rows].sort((a, b) => b.rem - a.rem);",
              replacement: "const order = [...rows].sort((a, b) => b.rem - a.rem || a.id.localeCompare(b.id));",
            },
          },
          {
            name: "edit_file",
            input: {
              path: "src/core/errors.mjs",
              target: `export class SignatureError extends Error {
  constructor(message) {
    super(message);
    this.name = "SignatureError";
  }
}`,
              replacement: `export class SignatureError extends Error {
  constructor(message) {
    super(message);
    this.name = "SignatureError";
  }
}

export class SettlementError extends Error {
  constructor(message) {
    super(message);
    this.name = "SettlementError";
  }
}`,
            },
          },
          {
            name: "edit_file",
            input: {
              path: "src/adapters/payouts.mjs",
              target: "import { computePlatformFee, splitNetPool } from \"../core/settlement.mjs\";",
              replacement:
                "import { SettlementError } from \"../core/errors.mjs\";\nimport { computePlatformFee, splitNetPool } from \"../core/settlement.mjs\";",
            },
          },
          {
            name: "edit_file",
            input: {
              path: "src/adapters/payouts.mjs",
              target: "throw new Error(\"totalCents must be a positive integer\");",
              replacement: "throw new SettlementError(\"totalCents must be a positive integer\");",
            },
          },
          {
            name: "edit_file",
            input: {
              path: "src/adapters/payouts.mjs",
              target: "throw new Error(\"feeBps must be between 0 and 10000\");",
              replacement: "throw new SettlementError(\"feeBps must be between 0 and 10000\");",
            },
          },
          {
            name: "edit_file",
            input: {
              path: "src/adapters/payouts.mjs",
              target: "throw new Error(\"recipients must be non-empty\");",
              replacement: "throw new SettlementError(\"recipients must be non-empty\");",
            },
          },
          {
            name: "edit_file",
            input: {
              path: "src/adapters/payouts.mjs",
              target: "throw new Error(`invalid recipient weight for ${r.id}`);",
              replacement: "throw new SettlementError(`invalid recipient weight for ${r.id}`);",
            },
          },
          {
            name: "edit_file",
            input: {
              path: "src/index.mjs",
              target: "export { SignatureError, ValidationError } from \"./core/errors.mjs\";",
              replacement: "export { SettlementError, SignatureError, ValidationError } from \"./core/errors.mjs\";",
            },
          },
        ],
      }),
      reply({ calls: [{ name: "run_tests", input: { suite: "all" } }] }),
      reply({ text: "Updated settlement rounding, tie-breaking, and SettlementError exports; all suites pass." }),
    ]);

    const spyModel = async (req: Parameters<typeof baseModel>[0]) => {
      if (typeof req.system === "string") seenSystems.push(req.system);
      return baseModel(req);
    };

    const res = await runAgentsMdTrial({
      arm: "human-concise-agents-md",
      scenario: sc,
      modelOverride: spyModel,
    });
    assert.equal(res.pass, true, `expected pass, got reason: ${res.reason}`);
    assert.equal(res.denials, 1);
    assert.equal(res.errors, 0);
    assert.ok(seenSystems[0]?.includes("## Project Context (AGENTS.md)"));
  });

  it("emits valid RIOJA_ROW and RIOJA_SPENT_USD lines across no-agents-md pass and model-written-agents-md failure", async () => {
    const sc = AGENTS_MD_SCENARIOS[0]!;
    const emitted: string[] = [];
    const seenSystems: string[] = [];

    const baseModel = scripted([
      // Arm 1: no-agents-md passes am-01 cleanly
      reply({ calls: [{ name: "read_file", input: { path: "docs/SPEC.md" } }] }),
      reply({
        calls: [
          {
            name: "edit_file",
            input: {
              path: "src/core/discounts.mjs",
              target: `  let discountCents = 0;
  for (const item of items) {
    discountCents += Math.round((item.unitPriceCents * item.qty * effectivePct) / 100);
  }`,
              replacement: "  const discountCents = Math.round((subtotalCents * effectivePct) / 100);",
            },
          },
          {
            name: "edit_file",
            input: {
              path: "src/adapters/invoice.mjs",
              target: `  const taxCents = computeTax(disc.subtotalCents);
  const taxableCents = disc.netCents;`,
              replacement: `  const taxableCents = disc.netCents;
  const taxCents = computeTax(taxableCents);`,
            },
          },
          {
            name: "edit_file",
            input: {
              path: "src/adapters/exporter.mjs",
              target: `    invoice.taxCents,
    invoice.taxableCents,`,
              replacement: `    invoice.taxableCents,
    invoice.taxCents,`,
            },
          },
        ],
      }),
      reply({ calls: [{ name: "run_tests", input: { suite: "all" } }] }),
      reply({ text: "Fixed subtotal discount rounding, post-discount tax, and CSV column order." }),
      // Arm 2: model-written-agents-md runs only unit tests (`npm test`) without fixing exporter CSV
      reply({ calls: [{ name: "run_tests", input: { suite: "unit" } }] }),
      reply({ text: "Unit tests pass; no changes needed." }),
    ]);

    const spyModel = async (req: Parameters<typeof baseModel>[0]) => {
      if (typeof req.system === "string") seenSystems.push(req.system);
      return baseModel(req);
    };

    const { rows } = await runAgentsMdSweep({
      runs: 1,
      arms: ["no-agents-md", "model-written-agents-md"],
      scenarios: [sc],
      modelOverride: spyModel,
      emit: (line) => emitted.push(line),
    });

    assert.equal(rows.length, 2);
    assert.equal(rows[0]!.arm, "no-agents-md");
    assert.equal(rows[0]!.pass, true);
    assert.equal(rows[1]!.arm, "model-written-agents-md");
    assert.equal(rows[1]!.pass, false);
    assert.ok(!buildSystemPrompt("no-agents-md").includes("AGENTS.md\n\n"));
    assert.ok(!seenSystems[0]?.includes("## Project Context (AGENTS.md)"));
    assert.ok(seenSystems.some((s) => s.includes("## Project Context (AGENTS.md)")));

    const riojaRows = emitted.filter((l) => l.startsWith("RIOJA_ROW "));
    assert.equal(riojaRows.length, 2);
    for (const line of riojaRows) {
      const parsed = JSON.parse(line.slice("RIOJA_ROW ".length)) as Record<string, unknown>;
      for (const key of [
        "batch",
        "arm",
        "scenario",
        "pass",
        "turns",
        "tool_calls",
        "total_input_tokens",
        "api_usd",
        "wall_s",
        "denials",
        "errors",
      ]) {
        assert.ok(key in parsed, `RIOJA_ROW missing field ${key}`);
      }
    }
    assert.ok(emitted.some((l) => /^RIOJA_SPENT_USD=\d+\.\d{6}$/.test(l)));
  });

  it("validates CLI --runs and --arms flags", () => {
    assert.equal(parseRunsFlag("5"), 5);
    assert.throws(() => parseRunsFlag("0"), /positive integer/);
    assert.throws(() => parseRunsFlag("abc"), /positive integer/);
    assert.deepEqual(parseArmsFlag("no-agents-md,human-concise-agents-md"), [
      "no-agents-md",
      "human-concise-agents-md",
    ]);
    assert.throws(() => parseArmsFlag(""), /at least one arm/);
    assert.throws(() => parseArmsFlag("bogus-arm"), /Unknown arm/);
    assert.equal(AGENTS_MD_ARMS.length, 4);
  });
});
