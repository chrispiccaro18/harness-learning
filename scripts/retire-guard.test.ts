import assert from "node:assert/strict";
import { test } from "node:test";
import { citePattern, citing } from "./retire-guard.ts";

const REL = "experiments/02-limit";

test("a guide, a source or a template candidate citing the folder blocks retire", () => {
  const hits = ["docs/guides/control.md", "docs/sources.md", "templates/CANDIDATES.md"];
  assert.deepEqual(citing(hits, REL), hits);
});

test("logs and the folder itself don't block retire", () => {
  const hits = [
    "JOURNAL.md",
    "docs/changes.md",
    "docs/queue.jsonl",
    "watch/decisions.jsonl",
    "watch/memory/openclaw.md",
    "experiments/02-limit/README.md",
  ];
  assert.deepEqual(citing(hits, REL), []);
});

test("the pattern matches the folder name, not a longer one", () => {
  const re = new RegExp(citePattern(REL));
  assert.ok(re.test("see `experiments/02-limit/README.md`"));
  assert.ok(re.test("(experiments/02-limit)"));
  assert.ok(re.test("ends with experiments/02-limit"));
  assert.ok(!re.test("experiments/02-limited-retries/README.md"));
  assert.ok(!re.test("experiments/02-limit-2/"));
});
