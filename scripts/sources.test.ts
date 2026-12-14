import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  extractFromLegacySourcesMarkdown,
  listUntestedClaims,
  parseSourcesJsonl,
  renderSourcesMarkdown,
  serializeSourcesJsonl,
  updateClaimStatusInRepo,
} from "./sources.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

describe("Structured sources ledger (docs/sources.jsonl -> docs/sources.md)", () => {
  it("extracts claims and compact source cards and round-trips through JSONL", () => {
    const sampleMd = [
      "# Sources",
      "## Claims at a glance",
      "| claim | from | evidence | where we'd test it | status |",
      "|---|---|---|---|---|",
      "| Hooks beat prompts. | [Foo](#foo-bar) | measured | 06b | untested |",
      "| Cache survives static tools. | [Bar](#bar-baz) | described | 07h | **held** (07h) *Revisit when* 500+ tools. |",
      "## Tools",
      "### Foo: bar",
      "Read 2026-12-01. See [notes](../notes/foo.md). Long essay paragraph explaining details.",
    ].join("\n");

    const { claims, sources } = extractFromLegacySourcesMarkdown(sampleMd);
    assert.equal(claims.length, 2);
    assert.equal(sources.length, 1);
    assert.equal(sources[0]!.heading, "Foo: bar");
    assert.equal(listUntestedClaims(claims).length, 1);

    const jsonl = serializeSourcesJsonl(claims, sources);
    const parsed = parseSourcesJsonl(jsonl);
    assert.deepEqual(parsed.errors, []);
    assert.equal(parsed.claims.length, 2);
    assert.equal(parsed.sources.length, 1);

    const rendered = renderSourcesMarkdown(parsed.claims, parsed.sources);
    assert.match(rendered, /### Foo: bar/);
    assert.match(rendered, /`sc-001`/);
    assert.match(rendered, /\*Revisit when\*/);
  });

  it("updates a claim status and re-renders docs/sources.md cleanly", () => {
    const tmp = mkdtempSync(join(tmpdir(), "sources-test-"));
    try {
      mkdirSync(join(tmp, "docs"), { recursive: true });
      const jsonl = serializeSourcesJsonl(
        [{ kind: "claim", id: "sc-001", claim: "X beats Y", from: "[A](#a)", evidence: "argued", where_to_test: "07", status: "untested" }],
        [{ kind: "source", id: "src-001", section: "Tools", heading: "A", summary: "Summary." }],
      );
      writeFileSync(join(tmp, "docs", "sources.jsonl"), jsonl, "utf8");
      const ok = updateClaimStatusInRepo(tmp, "sc-001", "**held** (`q-099`) *Revisit when* new model.");
      assert.equal(ok, true);
      const md = readFileSync(join(tmp, "docs", "sources.md"), "utf8");
      assert.match(md, /\*\*held\*\* \(`q-099`\)/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("keeps committed docs/sources.jsonl valid and in sync with docs/sources.md", () => {
    const parsed = parseSourcesJsonl(readFileSync(join(ROOT, "docs", "sources.jsonl"), "utf8"));
    assert.deepEqual(parsed.errors, []);
    assert.ok(parsed.claims.length >= 100);
    assert.ok(parsed.sources.length >= 100);
    const expected = renderSourcesMarkdown(parsed.claims, parsed.sources);
    const actual = readFileSync(join(ROOT, "docs", "sources.md"), "utf8");
    assert.equal(actual, expected);
  });
});
