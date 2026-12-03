// The fake shell's own tests, for what it does whatever the env. Lesson 04's
// tools.test.ts tests it over the desk.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createShell } from "./shell.ts";

test("the fake shell shows the root its caller gives it, / included", () => {
  const files = new Map([["notes/a.md", "alpha\n"], ["notes/b.md", "beta\n"]]);
  for (const [root, shown] of [["/work", "/work"], ["/work/", "/work"], ["/", ""]] as const) {
    const sh = createShell(files, root);
    assert.equal(sh.run("pwd"), `${shown || "/"}\n`);
    assert.equal(sh.run(`cat ${shown}/notes/b.md`), "beta\n");
    assert.equal(sh.run(`ls ${shown}/notes/*.md`), `${shown}/notes/a.md\n${shown}/notes/b.md\n`);
    sh.run("cd notes");
    assert.equal(sh.run("pwd"), `${shown}/notes\n`);
    sh.run("cd ~");
    assert.equal(sh.run("pwd"), `${shown || "/"}\n`);
  }
  assert.throws(() => createShell(files, "work"), /must be an absolute path/);
});
