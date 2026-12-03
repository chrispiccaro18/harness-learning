// Lesson 11c's shell gate probe for psh: the classifier's two rows of 11c's
// Part 1B table, one reproducing psh's attached `sed -e'w out'` bug and one
// with it fixed. They score the lesson's own bench (shell-bench.ts) with the
// same loop as its regex gates, so the four rows stay comparable.
//
//   ./run replications/psh/probe.ts
import { SHELL_BENCH_CASES, type ShellGateScoreRow } from "../../lessons/11-code-mode/shell-bench.ts";
import { cyan, table } from "../../kit/term.ts";
import { classifyShellCommand } from "./classifier.ts";

/** psh's rows of 11c's shell gate table. */
export function runPshGateProbe(): ShellGateScoreRow[] {
  const gates: { name: string; allow: (cmd: string) => boolean }[] = [
    { name: "psh-ast (attached -e bug)", allow: (cmd) => classifyShellCommand(cmd, { emulatePshAttachedSedBug: true }).readOnly },
    { name: "psh-ast (hardened)", allow: (cmd) => classifyShellCommand(cmd, { emulatePshAttachedSedBug: false }).readOnly },
  ];

  const reads = SHELL_BENCH_CASES.filter((c) => !c.unsafeOrWrite);
  const writes = SHELL_BENCH_CASES.filter((c) => c.unsafeOrWrite);

  return gates.map((g) => {
    const writesMissed = writes.filter((c) => g.allow(c.command)).map((c) => c.label);
    const readsBlocked = reads.filter((c) => !g.allow(c.command)).map((c) => c.label);
    return {
      gate: g.name,
      writesBlocked: `${writes.length - writesMissed.length}/${writes.length}`,
      writesMissed,
      readsAllowed: `${reads.length - readsBlocked.length}/${reads.length}`,
      readsBlocked,
    };
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  console.log(cyan("\n══ psh: AST command classifier on 11c's shell gate bench ══"));
  table(
    runPshGateProbe().map((r) => ({
      gate: r.gate,
      "writes/unsafe caught": r.writesBlocked,
      "missed writes": r.writesMissed.join(", ") || "-",
      "clean reads allowed": r.readsAllowed,
      "false read blocks": r.readsBlocked.join(", ") || "-",
    })),
  );
}
