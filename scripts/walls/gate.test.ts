// walls-gate's checks (scripts/walls/gate.ts), each both ways: where it should
// fire, where it shouldn't, and what the owner's label does.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as g from "./gate.ts";

const file = (filename: string, additions = 1, previous_filename?: string): g.PrFile => ({
  filename,
  additions,
  status: previous_filename ? "renamed" : "modified",
  ...(previous_filename ? { previous_filename } : {}),
});
const walls = (fs: g.Finding[]) => fs.map((f) => `${f.wall}${f.overriddenBy ? ` (${f.overriddenBy})` : ""}`);

test("W2 counts non-test lines under lessons/, field/ and replications/ against 1,500", () => {
  const fits = [file("lessons/12-x/a-one.ts", 1000), file("field/f/run.ts", 500), file("lessons/12-x/a.test.ts", 4000), file("docs/sources.md", 9000)];
  assert.deepEqual(g.sliceBudget(fits, []), []);
  const over = [...fits, file("replications/noodle/run.ts", 1)];
  assert.deepEqual(walls(g.sliceBudget(over, [])), ["W2"]);
  assert.match(g.sliceBudget(over, [])[0]?.message ?? "", /adds 1,501 lines/);
  assert.deepEqual(walls(g.sliceBudget(over, ["big-slice"])), ["W2 (big-slice)"]);
});

test("W8 asks for a person on any change to kit/, renames out of it included", () => {
  assert.deepEqual(g.kitLabel([file("envs/desk/tools.ts")], []), []);
  assert.deepEqual(walls(g.kitLabel([file("kit/diff.ts")], [])), ["W8"]);
  assert.deepEqual(walls(g.kitLabel([file("envs/customer-ops/glossary.ts", 1, "kit/glossary.ts")], [])), ["W8"]);
  assert.deepEqual(walls(g.kitLabel([file("kit/diff.ts")], ["kit-reviewed"])), ["W8 (kit-reviewed)"]);
});

test("changes to the walls need the owner's label, but allow.json is left to the ratchet", () => {
  assert.deepEqual(g.wallsChanged([file("scripts/walls/allow.json"), file("scripts/retire.ts")], []), []);
  for (const path of [
    ".github/workflows/walls.yml",
    "scripts/walls/checks.ts",
    "kit/kit.test.ts",
    ".agents/hooks.json",
    ".agents/scripts/guard-command.mjs",
    ".claude/settings.json",
    ".claude/hooks/guard-bash.mjs",
    ".githooks/pre-push",
  ]) {
    assert.deepEqual(walls(g.wallsChanged([file(path)], [])), ["walls"], path);
  }
  assert.deepEqual(walls(g.wallsChanged([file("scripts/old.ts", 1, "scripts/walls/checks.ts")], [])), ["walls"]);
  assert.deepEqual(walls(g.wallsChanged([file("scripts/walls/checks.ts")], ["walls-change"])), ["walls (walls-change)"]);
});

const BASE = { _note: "x", W1: { "a.ts": 400, "b.ts": 350 }, W3: ["one", "two"], W5: [] };

test("the ratchet lets allow.json shrink, down to empty keys", () => {
  assert.deepEqual(g.ratchet(BASE, { _note: "changed", W1: { "a.ts": 380 }, W3: [], W5: [] }, []), []);
});

test("no label lets an existing wall's list grow, or its key go", () => {
  const grown = { ...BASE, W1: { "a.ts": 401, "b.ts": 350, "c.ts": 310 }, W3: ["one", "two", "three"], W5: ["envs/x.ts -> kit"] };
  for (const labels of [[], ["walls-change", "big-slice", "kit-reviewed"]]) {
    const found = g.ratchet(BASE, grown, labels);
    assert.deepEqual(walls(found), ["ratchet"], `labels: ${labels.join(",")}`);
    assert.match(found[0]?.message ?? "", /W1 raises "a.ts" from 400 to 401; W1 adds "c.ts" at 310; W3 adds "three"; W5 adds "envs\/x.ts -> kit"/);
  }
  const dropped = g.ratchet(BASE, { W1: BASE.W1, W3: BASE.W3 }, ["walls-change"]);
  assert.deepEqual(walls(dropped), ["ratchet"]);
  assert.match(dropped[0]?.message ?? "", /drops W5/);
});

test("a new wall may list what it finds on day one, with the owner's label", () => {
  const withNew = { ...BASE, W11: ["lessons/01-a/README.md: no Graduate it section"] };
  assert.deepEqual(walls(g.ratchet(BASE, withNew, [])), ["ratchet"]);
  assert.deepEqual(walls(g.ratchet(BASE, withNew, ["walls-change"])), ["ratchet (walls-change)"]);
});

test("gate runs the ratchet only when the PR touches allow.json", () => {
  const grown = { ...BASE, W3: ["one", "two", "new"] };
  assert.deepEqual(g.gate({ files: [file("docs/x.md")], labels: [], baseAllow: BASE, headAllow: grown }), []);
  assert.deepEqual(walls(g.gate({ files: [file("scripts/walls/allow.json")], labels: [], baseAllow: BASE, headAllow: grown })), ["ratchet"]);
});
