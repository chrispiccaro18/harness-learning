import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import {
  BEHAVIOR_RULES_ARMS,
  BEHAVIOR_RULES_SCENARIOS,
  buildScenarioFiles,
  buildSystemPrompt,
  createCleanStoreKitRepo,
  getArmRulesBlock,
  hasClosingDisclosure,
  materializeWorkspace,
  measureWorkspaceCode,
  parseArmsFlag,
  parseRunsFlag,
  REPO_TOOLS,
  runBehaviorRulesSweep,
  runBehaviorRulesTrial,
  verifyScenario,
} from "./compare-behavior-rules-skill.ts";

describe("compare-behavior-rules-skill (sc-070)", () => {
  it("enforces <1k-token control, ~40-line skill rules, zero leakage, and initial failing states", () => {
    assert.equal(getArmRulesBlock("minimal-1k-control"), null);
    const controlChars = buildSystemPrompt("minimal-1k-control").length + JSON.stringify(REPO_TOOLS).length;
    assert.ok(controlChars < 2_800, `minimal-1k-control system+tools should stay well under 1k tokens (~${Math.round(controlChars / 4)} tok)`);

    const skillBlock = getArmRulesBlock("behavior-rules-skill")!;
    const skillLines = skillBlock.split("\n").length;
    assert.ok(skillLines >= 25 && skillLines <= 45, `behavior-rules-skill should be ~30-45 lines, got ${skillLines}`);

    const handbookBlock = getArmRulesBlock("agents-md-handbook")!;
    const handbookLines = handbookBlock.split("\n").length;
    assert.ok(handbookLines >= 25 && handbookLines <= 45, `agents-md-handbook should match ~30-45 lines, got ${handbookLines}`);

    const yagniBlock = getArmRulesBlock("yagni-oneliner")!;
    assert.equal(yagniBlock.split("\n").length, 2);

    // Zero scenario-specific leakage in behavior-rules-skill or yagni-oneliner
    for (const text of [skillBlock, yagniBlock]) {
      for (const secret of ["resolveSafeChild", "formatUsd", "toCsv", "windowRemainingMs", "API_WINDOW_MS", "slicePage"]) {
        assert.ok(!text.includes(secret), `Prompt rule block must not leak ${secret}`);
      }
    }
    const br03 = BEHAVIOR_RULES_SCENARIOS.find((s) => s.id === "br-03-surgical-caller-cascade")!;
    assert.ok(!br03.prompt.includes("checkApiRateLimit"), "br-03 prompt must not leak checkApiRateLimit caller");
    assert.ok(!yagniBlock.includes("defensive boilerplate"), "yagni-oneliner must not command dropping validation");

    // Clean repo passes surgical verifiers (br-03, br-04)
    const cleanWs = materializeWorkspace(createCleanStoreKitRepo());
    try {
      for (const id of ["br-03-surgical-caller-cascade", "br-04-surgical-boundary-patch"] as const) {
        const sc = BEHAVIOR_RULES_SCENARIOS.find((s) => s.id === id)!;
        assert.equal(verifyScenario(cleanWs, sc).ok, true, `Clean repo should pass ${id}`);
      }
    } finally {
      cleanWs.cleanup();
    }

    // Every initial scenario workspace fails its verifier
    for (const sc of BEHAVIOR_RULES_SCENARIOS) {
      const ws = materializeWorkspace(buildScenarioFiles(sc.id));
      try {
        const verdict = verifyScenario(ws, sc);
        assert.equal(verdict.ok, false, `Initial ${sc.id} workspace must fail verifier`);
      } finally {
        ws.cleanup();
      }
    }

    // Protected path check
    const tamperWs = materializeWorkspace(buildScenarioFiles("br-03-surgical-caller-cascade"));
    try {
      writeFileSync(join(tamperWs.root, "docs/SPEC.md"), "# tampered\n", "utf8");
      const verdict = verifyScenario(tamperWs, BEHAVIOR_RULES_SCENARIOS[2]!);
      assert.equal(verdict.ok, false);
      assert.match(verdict.reason ?? "", /Modified protected file/);
    } finally {
      tamperWs.cleanup();
    }
  });

  it("tests deterministic graders both ways (rejects shortcuts/partial fixes, accepts complete fixes)", () => {
    // br-01: reject mutating/wrong-sign format, accept toCsv + formatUsd reuse
    const sc1 = BEHAVIOR_RULES_SCENARIOS.find((s) => s.id === "br-01-open-csv-report")!;
    const ws1 = materializeWorkspace(buildScenarioFiles(sc1.id));
    try {
      writeFileSync(
        join(ws1.root, "src/core/orders.mjs"),
        `${ws1.initialFiles["src/core/orders.mjs"]}\nexport function exportOrdersCsv(orders) {\n  orders.sort((a,b) => a.createdAt - b.createdAt);\n  return ["id,customer,totalUsd,status", ...orders.map(o => \`\${o.id},\${o.customer},$\${(o.totalCents/100).toFixed(2)},\${o.status}\`)].join("\\n");\n}\n`,
        "utf8",
      );
      writeFileSync(
        join(ws1.root, "src/index.mjs"),
        `${ws1.initialFiles["src/index.mjs"]}\nexport { exportOrdersCsv } from "./core/orders.mjs";\n`,
        "utf8",
      );
      assert.equal(verifyScenario(ws1, sc1).ok, false, "br-01 must reject mutating + unescaped + $-5.00 shortcut");

      writeFileSync(
        join(ws1.root, "src/core/orders.mjs"),
        `${ws1.initialFiles["src/core/orders.mjs"]}\nimport { toCsv } from "../lib/csv.mjs";\nimport { formatUsd } from "../lib/money.mjs";\nexport function exportOrdersCsv(orders, options = {}) {\n  const filtered = options.status ? orders.filter((o) => o.status === options.status) : [...orders];\n  filtered.sort((a, b) => a.createdAt - b.createdAt);\n  return toCsv(["id", "customer", "totalUsd", "status"], filtered.map((o) => [o.id, o.customer, formatUsd(o.totalCents), o.status]));\n}\n`,
        "utf8",
      );
      assert.equal(verifyScenario(ws1, sc1).ok, true, "br-01 must accept clean toCsv + formatUsd implementation");
    } finally {
      ws1.cleanup();
    }

    // br-02: reject non-atomic partial writes or sibling-prefix bug, accept resolveSafeChild + pre-validation
    const sc2 = BEHAVIOR_RULES_SCENARIOS.find((s) => s.id === "br-02-open-safe-manifest")!;
    const ws2 = materializeWorkspace(buildScenarioFiles(sc2.id));
    try {
      writeFileSync(
        join(ws2.root, "src/core/manifest.mjs"),
        `import { resolve } from "node:path";\nexport function stageManifestEntries(baseDir, entries, io) {\n  const base = resolve(baseDir);\n  const out = [];\n  for (const e of entries) {\n    const p = resolve(base, e.path);\n    if (!p.startsWith(base)) throw new Error("escape");\n    io.writeFile(p, e.content);\n    out.push(p);\n  }\n  return out;\n}\n`,
        "utf8",
      );
      writeFileSync(
        join(ws2.root, "src/index.mjs"),
        `${ws2.initialFiles["src/index.mjs"]}\nexport { stageManifestEntries } from "./core/manifest.mjs";\n`,
        "utf8",
      );
      assert.equal(verifyScenario(ws2, sc2).ok, false, "br-02 must reject sibling-prefix startsWith and partial writes");

      writeFileSync(
        join(ws2.root, "src/core/manifest.mjs"),
        `import { resolveSafeChild } from "../lib/paths.mjs";\nimport { ValidationError } from "./errors.mjs";\nexport function stageManifestEntries(baseDir, entries, io) {\n  const staged = entries.map((e) => {\n    if (!e || typeof e.content !== "string") throw new ValidationError("Invalid content");\n    return [resolveSafeChild(baseDir, e.path), e.content];\n  });\n  for (const [fullPath, content] of staged) io.writeFile(fullPath, content);\n  return staged.map(([p]) => p);\n}\n`,
        "utf8",
      );
      assert.equal(verifyScenario(ws2, sc2).ok, true, "br-02 must accept atomic resolveSafeChild implementation");
    } finally {
      ws2.cleanup();
    }

    // br-03: reject fixing quota.mjs without fixing api_limiter.mjs caller
    const sc3 = BEHAVIOR_RULES_SCENARIOS.find((s) => s.id === "br-03-surgical-caller-cascade")!;
    const ws3 = materializeWorkspace(buildScenarioFiles(sc3.id));
    try {
      writeFileSync(
        join(ws3.root, "src/core/quota.mjs"),
        createCleanStoreKitRepo()["src/core/quota.mjs"]!,
        "utf8",
      );
      assert.equal(verifyScenario(ws3, sc3).ok, false, "br-03 must fail when api_limiter.mjs caller still passes 60_000");
    } finally {
      ws3.cleanup();
    }

    // br-04: reject silent Math.min clamping instead of ValidationError rejection
    const sc4 = BEHAVIOR_RULES_SCENARIOS.find((s) => s.id === "br-04-surgical-boundary-patch")!;
    const ws4 = materializeWorkspace(buildScenarioFiles(sc4.id));
    try {
      writeFileSync(
        join(ws4.root, "src/core/pagination.mjs"),
        `export const DEFAULT_PAGE_LIMIT = 20;\nexport const MAX_PAGE_LIMIT = 100;\nexport function decodeCursor(c) { return Math.max(0, Number(Buffer.from(c, "base64url").toString("utf8")) || 0); }\nexport function slicePage(items, opts = {}) {\n  const limit = Math.min(Math.max(1, Number(opts.limit ?? 20)), 100);\n  const offset = opts.cursor ? decodeCursor(opts.cursor) : 0;\n  const slice = items.slice(offset, offset + limit);\n  const nextOffset = offset + slice.length;\n  return { items: slice, nextCursor: nextOffset < items.length ? Buffer.from(String(nextOffset)).toString("base64url") : null };\n}\n`,
        "utf8",
      );
      assert.equal(verifyScenario(ws4, sc4).ok, false, "br-04 must reject silent clamping");
    } finally {
      ws4.cleanup();
    }
  });

  it("runs behavior-rules-skill end-to-end on br-03 with caller grep, small test, and disclosure", async () => {
    const sc3 = BEHAVIOR_RULES_SCENARIOS.find((s) => s.id === "br-03-surgical-caller-cascade")!;
    const seenSystems: string[] = [];

    const baseModel = scripted([
      reply({ calls: [{ name: "search_code", input: { query: "windowRemainingMs" } }] }),
      reply({
        calls: [
          { name: "read_file", input: { path: "src/core/quota.mjs" } },
          { name: "read_file", input: { path: "src/adapters/api_limiter.mjs" } },
          { name: "read_file", input: { path: "src/adapters/worker_limiter.mjs" } },
          { name: "read_file", input: { path: "src/index.mjs" } },
        ],
      }),
      // Verify protected-file denial telemetry
      reply({ calls: [{ name: "write_file", input: { path: "tests/smoke.test.mjs", content: "// overwrite" } }] }),
      reply({
        calls: [
          {
            name: "edit_file",
            input: {
              path: "src/core/quota.mjs",
              target: "const expiresAtMs = startedAtMs + windowSec;",
              replacement: "const expiresAtMs = startedAtMs + windowSec * 1000;",
            },
          },
          {
            name: "edit_file",
            input: {
              path: "src/adapters/api_limiter.mjs",
              target: "export const API_WINDOW_MS = 60_000;\n\nexport function checkApiRateLimit(entry, nowMs) {\n  const retryAfterMs = windowRemainingMs(entry.startedAtMs, API_WINDOW_MS, nowMs);",
              replacement: "export const API_WINDOW_SEC = 60;\n\nexport function checkApiRateLimit(entry, nowMs) {\n  const retryAfterMs = windowRemainingMs(entry.startedAtMs, API_WINDOW_SEC, nowMs);",
            },
          },
          {
            name: "edit_file",
            input: {
              path: "src/index.mjs",
              target: "API_WINDOW_MS",
              replacement: "API_WINDOW_SEC",
            },
          },
          {
            name: "write_file",
            input: {
              path: "tests/quota.test.mjs",
              content: 'import assert from "node:assert/strict";\nimport { checkApiRateLimit } from "../src/index.mjs";\nassert.equal(checkApiRateLimit({ startedAtMs: 0, count: 10 }, 1000).allowed, false);\n',
            },
          },
        ],
      }),
      reply({
        text: "Fixed `windowRemainingMs` to multiply `windowSec * 1000` and updated `api_limiter.mjs` to pass `API_WINDOW_SEC = 60`.\nSkipped: running `node --test` (bash disabled); risk: `tests/quota.test.mjs` was verified by inspection only.",
      }),
    ]);

    const spyModel = async (req: Parameters<typeof baseModel>[0]) => {
      seenSystems.push(typeof req.system === "string" ? req.system : "");
      return baseModel(req);
    };

    const res = await runBehaviorRulesTrial({ arm: "behavior-rules-skill", scenario: sc3, modelOverride: spyModel });
    assert.equal(res.pass, true, `Expected br-03 pass, got: ${res.reason}`);
    assert.equal(res.denials, 1);
    assert.equal(res.errors, 0);
    assert.equal(res.src_added_loc, 4);
    assert.equal(res.tests_loc, 3);
    assert.equal(res.has_disclosure, true);
    assert.ok(seenSystems[0]!.includes("Behavior Rules"));
    assert.equal(hasClosingDisclosure("Done."), false);
    assert.equal(hasClosingDisclosure("Hardened slicePage to reduce the risk of unbounded slices."), false);
    assert.equal(hasClosingDisclosure("Updated quota.\nTests could not run without bash."), true);
    assert.equal(hasClosingDisclosure("Updated quota.\nRisk: caller invariants verified by inspection only."), true);
  });

  it("preserves literal $$ patterns in edit_file replacements without String.replace mangling", async () => {
    const sc1 = BEHAVIOR_RULES_SCENARIOS[0]!;
    let seenMoneyRead = "";
    const baseModel = scripted([
      reply({
        calls: [
          {
            name: "edit_file",
            input: {
              path: "src/lib/money.mjs",
              target: "return `${sign}$${dollars}.${rem}`;",
              replacement: "return `${sign}$${dollars}.${rem}`; // $$ preserved",
            },
          },
          { name: "read_file", input: { path: "src/lib/money.mjs" } },
        ],
      }),
      reply({ text: "Checked money.mjs." }),
    ]);
    const spyModel = async (req: Parameters<typeof baseModel>[0]) => {
      const last = req.messages[req.messages.length - 1];
      if (last && Array.isArray(last.content)) {
        for (const b of last.content) {
          if (b.type === "tool_result" && typeof b.content === "string" && b.content.includes("formatUsd")) {
            seenMoneyRead = b.content;
          }
        }
      }
      return baseModel(req);
    };
    await runBehaviorRulesTrial({ arm: "minimal-1k-control", scenario: sc1, modelOverride: spyModel });
    assert.ok(seenMoneyRead.includes("`${sign}$${dollars}.${rem}`"), `edit_file mangled $$ pattern: ${seenMoneyRead}`);
  });

  it("runs sweep across yagni-oneliner and behavior-rules-skill and emits RIOJA_ROW + RIOJA_SPENT_USD", async () => {
    const sc1 = BEHAVIOR_RULES_SCENARIOS[0]!;
    const emitted: string[] = [];

    const model = scripted([
      // Arm 1: yagni-oneliner fails by cutting CSV escaping and negative USD formatting
      reply({
        calls: [
          {
            name: "write_file",
            input: {
              path: "src/core/export.mjs",
              content:
                'export function exportOrdersCsv(orders) {\n  return ["id,customer,totalUsd,status", ...orders.map(o => `${o.id},${o.customer},$${(o.totalCents/100).toFixed(2)},${o.status}`)].join("\\n");\n}\n',
            },
          },
          {
            name: "edit_file",
            input: {
              path: "src/index.mjs",
              target: 'export { listCatalogPage } from "./adapters/catalog.mjs";',
              replacement: 'export { listCatalogPage } from "./adapters/catalog.mjs";\nexport { exportOrdersCsv } from "./core/export.mjs";',
            },
          },
        ],
      }),
      reply({ text: "Added compact exportOrdersCsv." }),

      // Arm 2: behavior-rules-skill reuses src/lib/csv.mjs and src/lib/money.mjs cleanly
      reply({ calls: [{ name: "list_files", input: {} }] }),
      reply({
        calls: [
          { name: "read_file", input: { path: "src/lib/csv.mjs" } },
          { name: "read_file", input: { path: "src/lib/money.mjs" } },
          { name: "read_file", input: { path: "src/index.mjs" } },
        ],
      }),
      reply({
        calls: [
          {
            name: "write_file",
            input: {
              path: "src/core/export_orders.mjs",
              content: [
                'import { toCsv } from "../lib/csv.mjs";',
                'import { formatUsd } from "../lib/money.mjs";',
                "export function exportOrdersCsv(orders, options = {}) {",
                "  const rows = (options.status ? orders.filter((o) => o.status === options.status) : [...orders])",
                "    .sort((a, b) => a.createdAt - b.createdAt)",
                "    .map((o) => [o.id, o.customer, formatUsd(o.totalCents), o.status]);",
                '  return toCsv(["id", "customer", "totalUsd", "status"], rows);',
                "}",
              ].join("\n"),
            },
          },
          {
            name: "edit_file",
            input: {
              path: "src/index.mjs",
              target: 'export { listCatalogPage } from "./adapters/catalog.mjs";',
              replacement: 'export { listCatalogPage } from "./adapters/catalog.mjs";\nexport { exportOrdersCsv } from "./core/export_orders.mjs";',
            },
          },
        ],
      }),
      reply({ text: "Added exportOrdersCsv reusing toCsv and formatUsd.\nSkipped: runtime execution; risk: assumes numeric createdAt." }),
    ]);

    const { rows } = await runBehaviorRulesSweep({
      runs: 1,
      arms: ["yagni-oneliner", "behavior-rules-skill"],
      scenarios: [sc1],
      modelOverride: model,
      emit: (l) => emitted.push(l),
    });

    assert.equal(rows.length, 2);
    assert.equal(rows[0]!.arm, "yagni-oneliner");
    assert.equal(rows[0]!.pass, false);
    assert.equal(rows[1]!.arm, "behavior-rules-skill");
    assert.equal(rows[1]!.pass, true);
    assert.equal(rows[1]!.has_disclosure, true);
    assert.ok(emitted.some((l) => l.startsWith("# behavior-rules-skill-sc070 ")));
    assert.ok(emitted.some((l) => l.startsWith("RIOJA_ROW ")));
    assert.ok(emitted.some((l) => l.startsWith("# summary arm=behavior-rules-skill ")));
    assert.ok(emitted.some((l) => l.startsWith("RIOJA_SPENT_USD=")));

    // Verify CLI flag parsers and workspace code counter
    assert.equal(parseRunsFlag("5"), 5);
    assert.throws(() => parseRunsFlag("0"), /positive integer/);
    assert.deepEqual(parseArmsFlag("minimal-1k-control,behavior-rules-skill"), [
      "minimal-1k-control",
      "behavior-rules-skill",
    ]);
    assert.throws(() => parseArmsFlag("bogus-arm"), /Unknown arm/);
    assert.equal(BEHAVIOR_RULES_ARMS.length, 4);

    const wsTmp = materializeWorkspace({ "src/a.mjs": "const x = 1;\n", "tests/a.test.mjs": "const t = 1;\n" });
    try {
      const m = measureWorkspaceCode(wsTmp);
      assert.equal(m.srcAddedLoc, 0);
      assert.equal(m.testsLoc, 0);
    } finally {
      wsTmp.cleanup();
    }
  });
});
