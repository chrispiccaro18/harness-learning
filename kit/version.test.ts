import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { codeHash, importGraph, requireRecordedVersion, validateVersions, type VersionLine } from "./version.ts";

describe("kit/version shared harness versioning", () => {
  it("computes deterministic transitive import graphs and code hashes", () => {
    const files: Record<string, string> = {
      "field/demo/run.ts": 'import { a } from "./a.ts";\nimport { k } from "../../kit/jsonl.ts";\n',
      "field/demo/a.ts": 'export const a = 1;\n',
      "kit/jsonl.ts": "export const k = 2;\n",
    };
    const read = (p: string) => files[p] ?? "";
    assert.deepEqual(importGraph("field/demo/run.ts", read), ["field/demo/a.ts", "field/demo/run.ts", "kit/jsonl.ts"]);
    const h1 = codeHash(read, "field/demo/run.ts");
    assert.match(h1, /^[a-f0-9]{12}$/);
    files["kit/jsonl.ts"] = "export const k = 3;\n";
    assert.notEqual(codeHash(read, "field/demo/run.ts"), h1);
  });

  it("validates versions.jsonl ordering and refuses unrecorded measured runs", () => {
    const valid: VersionLine[] = [
      {
        ts: "2026-12-28",
        id: "abcdef012345",
        parent: null,
        origin: "built",
        by: "agent",
        use_case: "all",
        what: "initial build",
        why: "first version",
        eval: "offline tests",
        claim: "domain only",
        lab: null,
        commit: null,
      },
    ];
    assert.deepEqual(validateVersions(valid), []);
    assert.doesNotThrow(() =>
      requireRecordedVersion({ id: "abcdef012345", code: "abcdef012345", origin: "built" }, "run.ts", valid, "field/demo/versions.jsonl"),
    );
    assert.throws(
      () =>
        requireRecordedVersion({ id: "000000000000", code: "000000000000", origin: "unrecorded" }, "run.ts", valid, "field/demo/versions.jsonl"),
      /version 000000000000 has no line in field\/demo\/versions\.jsonl/,
    );
  });
});
