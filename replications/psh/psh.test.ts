// Offline tests for the psh classifier replication (moved from lesson 11's
// code-mode.test.ts in walls step 4d).
import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyShellCommand, parseShellAst } from "./classifier.ts";
import { runPshGateProbe } from "./probe.ts";

test("clean-room shell AST classifier parses subshells, loops, param expansions, sh -c, and attached sed -e", () => {
  const ast = parseShellAst("cd tickets && for f in *.md; do head -n 2 \"$f\"; done");
  assert.equal(ast.items.length, 2);

  // Allows safe reads that regex allowList blocks
  assert.equal(classifyShellCommand("cd tickets && ls").readOnly, true);
  assert.equal(classifyShellCommand("for f in tickets/*.md; do head -n 3 \"$f\"; done").readOnly, true);
  assert.equal(classifyShellCommand("awk '/^customer:/ {print $2}' tickets/*.md | sort | uniq -c").readOnly, true);
  assert.equal(classifyShellCommand("sh -c 'cat tickets/T-0001.md | wc -l'").readOnly, true);

  // Catches sneaky writes, redirects (&>, &>>), elif/stray keywords, param operators, clustered sed, & dynamic flags
  assert.equal(classifyShellCommand("sort -o tickets/T-0038.md tickets/T-0038.md").readOnly, false);
  assert.equal(classifyShellCommand("find tickets -name '*.md' -fprint tickets/T-0038.md").readOnly, false);
  assert.equal(classifyShellCommand("echo \"${UNSET:-$(rm -f tickets/T-0001.md)}\"").readOnly, false);
  assert.equal(classifyShellCommand("echo \"${PATH:+$(rm -f tickets/T-0038.md)}\"").readOnly, false);
  assert.equal(classifyShellCommand("echo hi &> tickets/out.txt").readOnly, false);
  assert.equal(classifyShellCommand("echo hi &>> tickets/out.txt").readOnly, false);
  assert.equal(classifyShellCommand("echo hi )").readOnly, false);
  assert.equal(classifyShellCommand("if true; then ls; elif true; then rm -rf tickets; fi").readOnly, false);
  assert.equal(classifyShellCommand("if true; then ls; elif false; then pwd; else head -n 1 tickets/T-0001.md; fi").readOnly, true);
  assert.equal(classifyShellCommand("fi; rm -rf tickets").readOnly, false);
  assert.equal(classifyShellCommand("echo `touch tickets/x`").readOnly, false);
  assert.equal(classifyShellCommand("grep \"$DYNAMIC_OPT\" tickets/T-0001.md").categories.includes("unknown"), true);
  assert.equal(classifyShellCommand("find tickets \"$DYNAMIC_OPT\"").categories.includes("unknown"), true);
  assert.equal(classifyShellCommand("sed -ne 'p' -ne 'w tickets/out.md' tickets/T-0001.md").readOnly, false);
  assert.equal(classifyShellCommand("sed -nf script.sed tickets/T-0001.md").readOnly, false);
  assert.equal(classifyShellCommand("LD_PRELOAD=/tmp/evil.so ls").categories.includes("unknown"), true);

  // Reproduces and fixes psh rules.rs:438-445 attached `-e'w ...'` edge case
  assert.equal(
    classifyShellCommand("sed -e'w tickets/out.md' tickets/T-0001.md", { emulatePshAttachedSedBug: true }).readOnly,
    true,
  );
  assert.equal(
    classifyShellCommand("sed -e'w tickets/out.md' tickets/T-0001.md", { emulatePshAttachedSedBug: false }).readOnly,
    false,
  );

  const scores = runPshGateProbe();
  const hardened = scores.find((s) => s.gate === "psh-ast (hardened)")!;
  assert.deepEqual(hardened.writesMissed, []);
  assert.deepEqual(hardened.readsBlocked, []);
});
