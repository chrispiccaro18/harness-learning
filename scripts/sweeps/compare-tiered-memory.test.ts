import assert from "node:assert/strict";
import test from "node:test";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import { MEMORY_TASKS, runTieredMemorySweep, runTieredMemoryTrial } from "./compare-tiered-memory.ts";

test("tiered-index and grep-only resolve memory tools and emit RIOJA_ROW", async () => {
  const t1 = MEMORY_TASKS[0]!;
  const res = await runTieredMemoryTrial({
    arm: "tiered-index",
    task: t1,
    modelOverride: scripted([
      reply({ calls: [{ name: "read_memory", input: { file: "billing.md" } }] }),
      reply({ text: "Ceiling is $250 and enterprise renewals use ENT-NET45." }),
    ]),
  });
  assert.equal(res.pass, true);
  assert.equal(res.tool_calls, 1);

  const lines: string[] = [];
  const { rows } = await runTieredMemorySweep({
    runs: 1,
    arms: ["grep-only"],
    tasks: [MEMORY_TASKS[1]!],
    modelOverride: scripted([
      reply({ calls: [{ name: "grep_memory", input: { query: "harbor-bridge" } }] }),
      reply({ text: "Corvid Labs uses harbor-bridge for the batch SFTP importer." }),
    ]),
    emit: (l) => lines.push(l),
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.pass, true);
  assert.ok(lines.some((l) => l.startsWith("RIOJA_ROW ")));
  assert.ok(lines.some((l) => l.startsWith("RIOJA_SPENT_USD=")));
});
