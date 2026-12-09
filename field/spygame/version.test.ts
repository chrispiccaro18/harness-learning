import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readVersions, spygameStamp, validateVersions } from "./version.ts";

describe("field/spygame version stamping", () => {
  it("validates field/spygame/versions.jsonl format and parent ordering", () => {
    const lines = readVersions();
    assert.ok(lines.length >= 1, "expected at least one version line in field/spygame/versions.jsonl");
    assert.deepEqual(validateVersions(lines), []);
  });

  it("records the current spygame play.ts import-graph hash in versions.jsonl", () => {
    const stamp = spygameStamp();
    assert.match(stamp.id, /^[a-f0-9]{12}$/);
    assert.notEqual(stamp.origin, "unrecorded", `current spygame hash ${stamp.id} is not recorded in field/spygame/versions.jsonl`);
  });

  it("rejects out-of-order parent references and malformed IDs", () => {
    const bad = validateVersions([
      {
        ts: "2026-12-09",
        id: "aaaaaaaaaaaa",
        parent: "bbbbbbbbbbbb",
        origin: "built",
        by: "agent",
        use_case: "all",
        what: "test",
        why: "test",
        eval: "test",
        claim: "domain only",
        lab: null,
        commit: null,
      },
    ]);
    assert.ok(bad.some((p) => /must appear earlier/.test(p)));
  });
});
