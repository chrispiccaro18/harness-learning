import assert from "node:assert/strict";
import { test } from "node:test";
import { blockers, citationsIn, citePattern, citing } from "./retire-guard.ts";

const REL = "experiments/02-limit";
const SHA = "09a2869ce8646c434ccf86d03f0616ae7e2459dc";
const PINNED = `https://github.com/o/r/tree/${SHA}/${REL}`;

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

test("a plain path is a citation with no pin", () => {
  assert.deepEqual(citationsIn("intro\nsee `experiments/02-limit/`\n", REL), [{ line: 2 }]);
});

test("a tree or blob link at a commit is pinned to that commit", () => {
  const text = `[experiment 02](${PINNED})\n[its README](https://github.com/o/r/blob/09a2869/${REL}/README.md)`;
  assert.deepEqual(citationsIn(text, REL), [
    { line: 1, pin: SHA },
    { line: 2, pin: "09a2869" },
  ]);
});

test("a link on a branch isn't pinned", () => {
  assert.deepEqual(citationsIn(`https://github.com/o/r/tree/master/${REL}`, REL), [{ line: 1 }]);
});

test("link text that repeats the path still counts as a plain citation", () => {
  assert.deepEqual(citationsIn(`[\`${REL}\`](${PINNED})`, REL), [{ line: 1 }, { line: 1, pin: SHA }]);
});

test("pinned citations to a commit that holds the folder don't block retire", () => {
  const files = [{ path: "docs/guides/control.md", text: `[experiment 02](${PINNED})` }];
  assert.deepEqual(blockers(files, REL, () => true), []);
});

test("plain paths and pins to a commit without the folder block retire", () => {
  const files = [
    { path: "docs/guides/control.md", text: `[experiment 02](${PINNED})\n\`${REL}\`` },
    { path: "docs/sources.md", text: `[experiment 02](https://github.com/o/r/tree/abc1234/${REL})` },
  ];
  assert.deepEqual(blockers(files, REL, (sha) => sha === SHA), [
    "docs/guides/control.md:2 names it without a pinned link",
    `docs/sources.md:1 pins it to abc1234, which doesn't hold ${REL}`,
  ]);
});
