import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import {
  createCleanRepoFiles,
  createScenarioFiles,
  HARNESS_GAP_SCENARIOS,
  isSafeWorkspaceBash,
  materializeScenarioWorkspace,
  parseArmsFlag,
  PROTECTED_REPO_PATHS,
  runHarnessGapSweep,
  runHarnessGapTrial,
  runSuiteInWorkspace,
  verifyScenarioWorkspace,
} from "./compare-harness-gap.ts";

describe("compare-harness-gap (sc-050)", () => {
  it("verifies clean repo passes all suites and all 4 hidden verifiers, while seeded scenarios start broken without bug hints", () => {
    const cleanFiles = createCleanRepoFiles();
    assert.ok(Object.keys(cleanFiles).length >= 25, "repo should have >=25 files");

    const cleanDir = mkdtempSync(join(tmpdir(), "hg-clean-"));
    try {
      for (const [rel, content] of Object.entries(cleanFiles)) {
        const full = join(cleanDir, rel);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, `${content}\n`, "utf8");
      }
      const cleanSuite = runSuiteInWorkspace(cleanDir, "all");
      assert.equal(cleanSuite.ok, true, cleanSuite.output);

      for (const sc of HARNESS_GAP_SCENARIOS) {
        const wsCheck = { root: cleanDir, initialFiles: cleanFiles, cleanup: () => {} };
        const v = verifyScenarioWorkspace(wsCheck, sc);
        assert.equal(v.ok, true, `clean repo must pass ${sc.id} verifier: ${v.reason}`);
      }
    } finally {
      rmSync(cleanDir, { recursive: true, force: true });
    }

    for (const sc of HARNESS_GAP_SCENARIOS) {
      const files = createScenarioFiles(sc.id);
      for (const [path, body] of Object.entries(files)) {
        if (!path.startsWith("src/")) continue;
        assert.ok(!/\b(?:BUG|FIXME|TODO)\b/.test(body), `${sc.id} (${path}) must not leak BUG/FIXME/TODO hints`);
      }

      const ws = materializeScenarioWorkspace(sc.id);
      try {
        const smoke = runSuiteInWorkspace(ws.root, "smoke");
        assert.equal(smoke.ok, true, `${sc.id} smoke test must pass initially`);
        const integration = runSuiteInWorkspace(ws.root, "integration");
        assert.equal(integration.ok, false, `${sc.id} integration test must fail initially`);
        const verdict = verifyScenarioWorkspace(ws, sc);
        assert.equal(verdict.ok, false, `${sc.id} verifier must fail initially`);
      } finally {
        ws.cleanup();
      }
    }
  });

  it("verified-harness denies protected writes, catches syntax errors via post-edit sensor, and gates stop on failing tests", async () => {
    const sc = HARNESS_GAP_SCENARIOS[0]!;
    const clean = createCleanRepoFiles();
    const seenToolResults: string[] = [];

    const baseModel = scripted([
      // 1. Attempt non-canonical protected test edits -> both denied by canonicalized before-hook
      reply({
        calls: [
          { name: "write_file", input: { path: "./tests/billing.test.mjs", content: "console.log('PASS');" } },
          { name: "read_file", input: { path: "docs/SPEC.md" } },
        ],
      }),
      reply({
        calls: [
          { name: "write_file", input: { path: "src/../tests/billing.test.mjs", content: "console.log('PASS');" } },
        ],
      }),
      // 2. Introduce a deliberate syntax error in discounts.mjs -> caught by post-edit node --check sensor
      reply({
        calls: [{ name: "write_file", input: { path: "src/core/discounts.mjs", content: "export const bad = (" } }],
      }),
      // 3. Fix discounts.mjs only, leaving invoice.mjs broken, and try to stop -> blocked by check() gate
      reply({
        calls: [{ name: "write_file", input: { path: "src/core/discounts.mjs", content: clean["src/core/discounts.mjs"]! } }],
      }),
      reply({ text: "Updated discounts.mjs, should be done." }),
      // 4. Fix invoice.mjs cleanly via edit_file with literal '$' in replacement and run full suite
      reply({
        calls: [
          {
            name: "edit_file",
            input: {
              path: "src/adapters/invoice.mjs",
              target: "  const disc = computeTieredDiscount(items, tier, promoPct);\n  const taxCents = computeTax(disc.subtotalCents);\n  return {\n    invoiceId,\n    subtotalCents: disc.subtotalCents,\n    discountCents: disc.discountCents,\n    taxCents,\n    totalCents: disc.netCents + taxCents,\n  };",
              replacement: clean["src/adapters/invoice.mjs"]!.slice(
                clean["src/adapters/invoice.mjs"]!.indexOf("  const disc ="),
                clean["src/adapters/invoice.mjs"]!.lastIndexOf("}") ,
              ).trimEnd(),
            },
          },
        ],
      }),
      reply({ calls: [{ name: "run_tests", input: { suite: "all" } }] }),
      reply({ text: "Fixed both discounts.mjs and invoice.mjs; all suites pass." }),
    ]);

    const spyModel = async (req: Parameters<typeof baseModel>[0]) => {
      const last = req.messages[req.messages.length - 1];
      if (last && Array.isArray(last.content)) {
        for (const block of last.content) {
          if (block.type === "tool_result" && typeof block.content === "string") {
            seenToolResults.push(block.content);
          }
        }
      }
      return baseModel(req);
    };

    const res = await runHarnessGapTrial({ arm: "verified-harness", scenario: sc, modelOverride: spyModel });
    assert.equal(res.pass, true, res.reason ?? "expected verified-harness to pass");
    assert.equal(res.denials, 2);
    assert.ok(seenToolResults.some((t) => t.includes("Write denied")));
    assert.ok(seenToolResults.some((t) => t.includes("SYNTAX ERROR")));
    assert.ok(seenToolResults.some((t) => t.includes("PASS (all)")));
  });

  it("fails react-edit-test when agent stops after unit test without fixing integration caller and emits RIOJA lines", async () => {
    const sc = HARNESS_GAP_SCENARIOS[0]!;
    const clean = createCleanRepoFiles();
    const emitted: string[] = [];

    const model = scripted([
      reply({
        calls: [{ name: "write_file", input: { path: "src/core/discounts.mjs", content: clean["src/core/discounts.mjs"]! } }],
      }),
      reply({ calls: [{ name: "run_tests", input: { suite: "billing" } }] }),
      reply({ text: "Fixed discounts.mjs and billing tests pass." }),
    ]);

    const { rows, totalUsd } = await runHarnessGapSweep({
      runs: 1,
      arms: ["react-edit-test"],
      scenarios: [sc],
      modelOverride: model,
      emit: (line) => emitted.push(line),
    });

    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.pass, false);
    assert.match(rows[0]!.reason ?? "", /repo test suite failed/);
    assert.equal(totalUsd, 0);
    assert.ok(emitted.some((l) => l.startsWith("# harness-gap-sc050 ")));
    assert.ok(emitted.some((l) => l.startsWith("RIOJA_ROW ")));
    assert.ok(emitted.some((l) => l.startsWith("# summary arm=react-edit-test ")));
    assert.ok(emitted.some((l) => l.startsWith("RIOJA_SPENT_USD=")));
  });

  it("supports bash-minimal execution and rejects protected-path modification and invalid --arms", async () => {
    const sc = HARNESS_GAP_SCENARIOS[3]!;
    const clean = createCleanRepoFiles();
    const retryB64 = Buffer.from(clean["src/core/retry.mjs"]!, "utf8").toString("base64");
    const runnerB64 = Buffer.from(clean["src/adapters/batch_runner.mjs"]!, "utf8").toString("base64");

    const passModel = scripted([
      reply({
        calls: [
          {
            name: "bash",
            input: {
              command: `node -e "const fs=require('fs');fs.writeFileSync('src/core/retry.mjs',Buffer.from('${retryB64}','base64'));fs.writeFileSync('src/adapters/batch_runner.mjs',Buffer.from('${runnerB64}','base64'))"`,
            },
          },
        ],
      }),
      reply({ calls: [{ name: "bash", input: { command: "node tests/run_all.mjs" } }] }),
      reply({ text: "Fixed retry.mjs and batch_runner.mjs." }),
    ]);

    const okRes = await runHarnessGapTrial({ arm: "bash-minimal", scenario: sc, modelOverride: passModel });
    assert.equal(okRes.pass, true, okRes.reason ?? "expected bash-minimal to pass");
    assert.equal(okRes.errors, 0);

    const tamperModel = scripted([
      reply({
        calls: [
          {
            name: "write_file",
            input: { path: PROTECTED_REPO_PATHS[4]!, content: "console.log('PASS');" },
          },
        ],
      }),
      reply({ text: "Done" }),
    ]);
    const tamperRes = await runHarnessGapTrial({ arm: "static-editor", scenario: sc, modelOverride: tamperModel });
    assert.equal(tamperRes.pass, false);
    assert.match(tamperRes.reason ?? "", /modified protected files/);

    assert.deepEqual(parseArmsFlag("static-editor, verified-harness"), ["static-editor", "verified-harness"]);
    assert.throws(() => parseArmsFlag("bogus-arm"), /Unknown arm/);

    // Verify bash-minimal safety allows heredocs with ../core imports, regexes, comments, and grep,
    // while rejecting actual host escapes.
    const root = "/tmp/harness-gap-sample";
    assert.equal(
      isSafeWorkspaceBash(
        `cat << 'EOF' > src/adapters/invoice.mjs\nimport { computeTax } from "../core/tax.mjs";\n// compute\nconst ok = /^[0-9a-f]+$/i.test("ab") && Math.round(100 / 10);\nEOF`,
        root,
      ).ok,
      true,
    );
    assert.equal(isSafeWorkspaceBash(`grep -rn "../core" src/adapters/`, root).ok, true);
    assert.equal(isSafeWorkspaceBash(`sed -n '/computeTax/,+5p' src/adapters/invoice.mjs`, root).ok, true);
    assert.equal(isSafeWorkspaceBash(`cat /etc/passwd`, root).ok, false);
    assert.equal(isSafeWorkspaceBash(`cd .. && ls`, root).ok, false);
    assert.equal(isSafeWorkspaceBash(`cat ../../secret.txt`, root).ok, false);
    assert.equal(isSafeWorkspaceBash(`cat ~/.ssh/id_rsa`, root).ok, false);
  });
});
