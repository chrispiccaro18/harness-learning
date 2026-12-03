import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { forkOrCreate, shortSha256, templateKitHashes } from "./new.ts";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

test("templateKitHashes finds transitive kit/ dependencies of templates/tool-loop and excludes examples/ and tests", () => {
  const hashes = templateKitHashes("templates/tool-loop", REPO_ROOT);
  const paths = hashes.map((h) => h.path);

  assert.deepEqual(paths, [
    "kit/anthropic/blocks.ts",
    "kit/anthropic/client.ts",
    "kit/anthropic/fakes.ts",
    "kit/anthropic/loop.ts",
    "kit/anthropic/trace.ts",
    "kit/diff.ts",
    "kit/jsonl.ts",
    "kit/term.ts",
  ]);
  for (const h of hashes) {
    assert.match(h.sha256, /^[0-9a-f]{12}$/);
  }
});

test("forkOrCreate writes template origin and transitive kit hashes into the fork README", () => {
  const root = mkdtempSync(join(tmpdir(), "harness-new-"));
  try {
    mkdirSync(join(root, "kit", "anthropic"), { recursive: true });
    mkdirSync(join(root, "templates", "mini", "examples"), { recursive: true });

    const leafSrc = "export const leaf = 1;\n";
    const loopSrc = 'import { leaf } from "./leaf.ts";\nexport const loop = leaf;\n';
    const exampleOnlySrc = "export const exampleOnly = true;\n";
    writeFileSync(join(root, "kit", "anthropic", "leaf.ts"), leafSrc);
    writeFileSync(join(root, "kit", "anthropic", "loop.ts"), loopSrc);
    writeFileSync(join(root, "kit", "example-only.ts"), exampleOnlySrc);

    writeFileSync(
      join(root, "templates", "mini", "core.ts"),
      'import type { loop } from "../../kit/anthropic/loop.ts";\nexport type L = typeof loop;\n',
    );
    writeFileSync(
      join(root, "templates", "mini", "examples", "demo.ts"),
      'import { exampleOnly } from "../../../kit/example-only.ts";\nconsole.log(exampleOnly);\n',
    );
    writeFileSync(
      join(root, "templates", "mini", "README.md"),
      "# Mini\n\nRun `./run templates/mini/examples/demo.ts`.\n",
    );

    const { rel, number } = forkOrCreate({
      slug: "trial-agent",
      from: "mini",
      root,
      date: "2026-12-03",
    });

    assert.equal(number, "01");
    assert.equal(rel, "experiments/01-trial-agent");

    const readme = readFileSync(join(root, rel, "README.md"), "utf8");
    assert.match(readme, /> Forked from `templates\/mini`/);
    assert.match(
      readme,
      new RegExp(
        `> Kit dependencies \\(\`sha256\\[:12\\]\`\\): \`kit/anthropic/leaf\\.ts@${shortSha256(leafSrc)}\`, \`kit/anthropic/loop\\.ts@${shortSha256(loopSrc)}\``,
      ),
    );
    assert.equal(readme.includes("kit/example-only.ts"), false, "examples/ imports should not pollute core kit hashes");
    assert.match(readme, /`\.\/run experiments\/01-trial-agent\/examples\/demo\.ts`/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
