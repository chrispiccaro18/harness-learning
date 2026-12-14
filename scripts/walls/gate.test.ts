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

test("W2 counts non-test lines under lessons/, field/ and replications/ against 1,500, excluding field/*/runs/ outputs", () => {
  const fits = [
    file("lessons/12-x/a-one.ts", 1000),
    file("field/f/run.ts", 500),
    file("lessons/12-x/a.test.ts", 4000),
    file("field/spygame/runs/q-040.log", 2000),
    file("field/spygame/runs/q-040.md", 100),
    file("field/spygame/runs/q-040.receipt.json", 50),
    file("field/customer-ops/runs/q-039.job.json", 50),
    file("docs/sources.md", 9000),
  ];
  assert.deepEqual(g.sliceBudget(fits, []), []);
  const over = [...fits, file("replications/noodle/run.ts", 1)];
  assert.deepEqual(walls(g.sliceBudget(over, [])), ["W2"]);
  assert.match(g.sliceBudget(over, [])[0]?.message ?? "", /adds 1,501 lines/);
  assert.deepEqual(walls(g.sliceBudget(over, ["big-slice"])), ["W2 (big-slice)"]);
  // Code files placed under field/*/runs/ still count against W2.
  const codeInRuns = [...fits, file("field/spygame/runs/helper.ts", 1)];
  assert.deepEqual(walls(g.sliceBudget(codeInRuns, [])), ["W2"]);
  // Non-run .md/.json files under field/ still count against W2.
  const planInField = [...fits, file("field/spygame/PLAN.md", 1)];
  assert.deepEqual(walls(g.sliceBudget(planInField, [])), ["W2"]);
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
    "tsconfig.json",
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

test("gate runs the ratchet when the PR touches or renames allow.json", () => {
  const grown = { ...BASE, W3: ["one", "two", "new"] };
  assert.deepEqual(g.gate({ files: [file("docs/x.md")], labels: [], baseAllow: BASE, headAllow: grown }), []);
  assert.deepEqual(walls(g.gate({ files: [file("scripts/walls/allow.json")], labels: [], baseAllow: BASE, headAllow: grown })), ["ratchet"]);
  // Renaming allow.json away sets previous_filename === ALLOW_FILE and headAllow === {} (drops all keys).
  assert.deepEqual(
    walls(g.gate({ files: [file("scripts/old-allow.json", 1, "scripts/walls/allow.json")], labels: [], baseAllow: BASE, headAllow: {} })),
    ["ratchet"],
  );
});

test("queueAppendOnly allows appending new lines, and blocks editing or deleting existing ones without walls-change", () => {
  const line1 = JSON.stringify({ ts: "2026-12-07", id: "q-010", event: "opened", expect: "lift" });
  const line2 = JSON.stringify({ ts: "2026-12-07", id: "q-011", event: "opened", expect: "vat" });
  const edited1 = JSON.stringify({ ts: "2026-12-07", id: "q-010", event: "opened", expect: "changed" });

  // Appending a new line passes with no labels.
  assert.deepEqual(g.queueAppendOnly(`${line1}\n`, `${line1}\n${line2}\n`, []), []);
  assert.deepEqual(
    g.gate({ files: [file("docs/queue.jsonl")], labels: [], baseAllow: BASE, headAllow: BASE, baseQueue: `${line1}\n`, headQueue: `${line1}\n${line2}\n` }),
    [],
  );

  // Modifying an existing line fails without walls-change, passes with walls-change.
  const mod = g.queueAppendOnly(`${line1}\n`, `${edited1}\n${line2}\n`, []);
  assert.deepEqual(walls(mod), ["queue-append-only"]);
  assert.match(mod[0]?.message ?? "", /modifies existing line 1 \(q-010 opened\)/);
  assert.deepEqual(walls(g.queueAppendOnly(`${line1}\n`, `${edited1}\n${line2}\n`, ["walls-change"])), ["queue-append-only (walls-change)"]);

  // Deleting an existing line (or renaming docs/queue.jsonl away) fails without walls-change.
  const del = g.gate({
    files: [file("docs/old-queue.jsonl", 1, "docs/queue.jsonl")],
    labels: [],
    baseAllow: BASE,
    headAllow: BASE,
    baseQueue: `${line1}\n`,
    headQueue: "",
  });
  assert.deepEqual(walls(del), ["queue-append-only"]);
  assert.match(del[0]?.message ?? "", /deletes existing line 1/);
});
