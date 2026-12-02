import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createCustomerOpsWorld, createOpsRunState } from "../../envs/customer-ops/world.ts";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import { readTrace } from "../../kit/anthropic/trace.ts";
import { runTaskAgent } from "./agents.ts";
import {
  codeHash,
  ENTRY,
  harnessStamp,
  importGraph,
  ORIGINS,
  readVersions,
  type VersionLine,
  requireRecorded,
  versionId,
} from "./version.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const onDisk = (path: string) => readFileSync(join(ROOT, path), "utf8");

const FILES: Record<string, string> = {
  "a/run.ts": [
    'import { x } from "./b.ts";',
    "import {",
    "  y,",
    '} from "../c/c.ts";',
    'import type Anthropic from "@anthropic-ai/sdk";',
    'import { readFileSync } from "node:fs";',
  ].join("\n"),
  "a/b.ts": 'export { z } from "./d.ts";\nexport const x = 1;',
  "a/d.ts": "export const z = 1;",
  "c/c.ts": "export const y = 1;",
  "a/unused.ts": "export const u = 1;",
};
const read = (files: Record<string, string>) => (path: string) => {
  const src = files[path];
  if (src === undefined) throw new Error(`no file ${path}`);
  return src;
};

describe("customer-ops harness version", () => {
  it("follows relative imports, including multi-line and re-exports, and skips packages", () => {
    assert.deepEqual(importGraph("a/run.ts", read(FILES)), ["a/b.ts", "a/d.ts", "a/run.ts", "c/c.ts"]);
  });

  it("changes the code hash when a reachable file changes, not an unreachable one", () => {
    const before = codeHash(read(FILES), "a/run.ts");
    assert.equal(codeHash(read({ ...FILES, "a/unused.ts": "changed" }), "a/run.ts"), before);
    assert.notEqual(codeHash(read({ ...FILES, "a/d.ts": "export const z = 2;" }), "a/run.ts"), before);
  });

  it("covers the harness, its domain and the kit files it uses, not its tests or comparison scripts", () => {
    const graph = importGraph(ENTRY, onDisk);
    for (const path of [
      "field/customer-ops/orchestrator.ts",
      "field/customer-ops/reviewer.ts",
      "envs/customer-ops/world.ts",
      "kit/anthropic/gated.ts",
    ]) {
      assert.ok(graph.includes(path), `${path} should be in the version`);
    }
    assert.ok(!graph.some((p) => p.endsWith(".test.ts")));
    assert.ok(!graph.includes("field/customer-ops/compare-knowledge.ts"));
  });

  it("gives one id per version, whatever order the patches are in", () => {
    const parts = { code: "abc", patchIds: ["p2", "p1"], globalGlossary: 1, policy: 1 };
    assert.equal(versionId(parts), versionId({ ...parts, patchIds: ["p1", "p2"] }));
    assert.notEqual(versionId(parts), versionId({ ...parts, patchIds: ["p1"] }));
    assert.notEqual(versionId(parts), versionId({ ...parts, globalGlossary: 2 }));
    assert.notEqual(versionId(parts), versionId({ ...parts, policy: 2 }));
  });

  it("puts the stamp on every line of a task agent's trace", async () => {
    const world = createCustomerOpsWorld();
    const res = await runTaskAgent({
      role: "sales-handoff",
      brief: "Nothing to do; reply that you're done.",
      world,
      state: createOpsRunState(),
      thread: world.threadsById.get("TH-03")!,
      model: scripted(Array.from({ length: 4 }, () => reply({ text: "Done." }))),
      record: true,
    });
    try {
      const lines = readTrace(res.subagent.trace);
      assert.ok(lines.length > 0);
      const expected = harnessStamp(world, []).id;
      for (const line of lines) {
        assert.equal((line.env?.harness as { id?: string } | undefined)?.id, expected);
      }
    } finally {
      rmSync(res.subagent.trace, { force: true });
    }
  });

  it("refuses a measured run on an unrecorded version, and says what line to add", () => {
    const world = { globalGlossary: { version: 1 }, policy: { version: 1 } };
    const id = versionId({ code: "abc", patchIds: [], globalGlossary: 1, policy: 1 });
    const recorded = [{ id, origin: "built" } as VersionLine];
    assert.doesNotThrow(() =>
      requireRecorded(harnessStamp(world, [], { code: "abc", versions: recorded }), "run.ts --eval", recorded),
    );
    const unrecorded = harnessStamp(world, [{ id: "p1" }], { code: "abc", versions: recorded });
    assert.throws(
      () => requireRecorded(unrecorded, "run.ts --eval", recorded),
      (err: Error) =>
        err.message.includes(`version ${unrecorded.id} has no line`) &&
        err.message.includes(`"parent":"${id}"`) &&
        err.message.includes("upstream"),
    );
  });

  it("gates both measured entry points, with no way around it", () => {
    const run = onDisk("field/customer-ops/run.ts");
    const evalBranch = run.slice(run.indexOf("if (values.eval)"));
    assert.match(evalBranch.slice(0, 600), /requireRecorded\(stamp, "run\.ts --eval"\)/);
    const compare = onDisk("field/customer-ops/compare-knowledge.ts");
    assert.match(compare, /requireRecorded\(harness, "compare-knowledge\.ts"\)/);
    for (const src of [run, compare]) assert.doesNotMatch(src, /--unrecorded|allowUnrecorded/);
  });

  it("stamps the origin from versions.jsonl, or unrecorded when nobody logged the version", () => {
    const world = { globalGlossary: { version: 1 }, policy: { version: 1 } };
    const id = versionId({ code: "abc", patchIds: [], globalGlossary: 1, policy: 1 });
    const line = { id, origin: "field-fix" } as VersionLine;
    assert.equal(harnessStamp(world, [], { code: "abc", versions: [line] }).origin, "field-fix");
    assert.equal(harnessStamp(world, [{ id: "p1" }], { code: "abc", versions: [line] }).origin, "unrecorded");
  });
});

describe("field/customer-ops/versions.jsonl", () => {
  const lines = readVersions();

  it("has well-formed lines", () => {
    assert.ok(lines.length > 0);
    for (const v of lines) {
      assert.match(v.ts, /^\d{4}-\d{2}-\d{2}$/, `bad ts in ${v.id}`);
      assert.ok(ORIGINS.includes(v.origin), `bad origin in ${v.id}`);
      for (const key of ["id", "by", "use_case", "what", "why", "eval", "claim"] as const) {
        assert.equal(typeof v[key], "string", `${v.id}: ${key} must be a string`);
        assert.ok(v[key].length > 0, `${v.id}: ${key} is empty`);
      }
    }
  });

  it("never reuses an id, and each parent is an earlier version", () => {
    const seen = new Set<string>();
    for (const v of lines) {
      assert.ok(!seen.has(v.id), `${v.id} is used twice`);
      if (v.parent !== null) assert.ok(seen.has(v.parent), `${v.id}'s parent ${v.parent} isn't an earlier line`);
      seen.add(v.id);
    }
  });
});
