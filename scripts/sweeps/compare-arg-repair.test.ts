import assert from "node:assert/strict";
import test from "node:test";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import {
  ARG_REPAIR_TASKS,
  repairInt,
  repairLowerEnum,
  repairStringArray,
  repairTicketId,
  runArgRepairSweep,
  runArgRepairTrial,
} from "./compare-arg-repair.ts";

test("single-reading repair helpers coerce casual inputs and reject ambiguous ones", () => {
  assert.equal(repairTicketId("ticket 12").value, "T-0012");
  assert.equal(repairTicketId("#4").value, "T-0004");
  assert.equal(repairTicketId("not-a-ticket").value, null);
  assert.equal(repairLowerEnum("status", "OPEN", ["open", "closed"]).value, "open");
  assert.equal(repairInt("limit", "5").value, 5);
  assert.deepEqual(repairStringArray("tags", "Billing").value, ["billing"]);
});

test("silent-repair succeeds without retries while strict-error rejects malformed args", async () => {
  const multiNote = ARG_REPAIR_TASKS.find((t) => t.id === "ar-03-multi-note")!;

  const silent = await runArgRepairTrial({
    arm: "silent-repair",
    task: multiNote,
    modelId: "claude-haiku-5-5",
    modelOverride: scripted([
      reply({
        calls: [
          { name: "post_internal_note", input: { ticket_id: "#4", priority: "HIGH", body: "escalated for review" } },
          { name: "post_internal_note", input: { ticket_id: "#5", priority: "HIGH", body: "escalated for review" } },
        ],
      }),
      reply({ text: "Posted both notes." }),
    ]),
  });
  assert.equal(silent.pass, true);
  assert.equal(silent.repaired_calls, 2);
  assert.equal(silent.repeat_malformed, 1);
  assert.equal(silent.errors, 0);

  const strict = await runArgRepairTrial({
    arm: "strict-error",
    task: multiNote,
    modelId: "claude-haiku-5-5",
    modelOverride: scripted([
      reply({
        calls: [
          { name: "post_internal_note", input: { ticket_id: "#4", priority: "HIGH", body: "escalated for review" } },
        ],
      }),
      reply({ text: "Could not post note due to invalid format." }),
    ]),
  });
  assert.equal(strict.pass, false);
  assert.equal(strict.errors, 1);
});

test("arg-repair sweep emits RIOJA_ROW and RIOJA_SPENT_USD", async () => {
  const lines: string[] = [];
  const task = ARG_REPAIR_TASKS[0]!;
  const { rows } = await runArgRepairSweep({
    runs: 1,
    arms: ["repair-with-hint"],
    tasks: [task],
    modelId: "claude-haiku-5-5",
    modelOverride: scripted([
      reply({
        calls: [
          { name: "get_ticket", input: { ticket_id: "1" } },
          { name: "get_ticket", input: { ticket_id: "T-0002" } },
          { name: "get_ticket", input: { ticket_id: "T-0003" } },
        ],
      }),
      reply({ text: "T-0001, T-0002, T-0003" }),
    ]),
    emit: (l) => lines.push(l),
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.pass, true);
  assert.equal(rows[0]?.repaired_calls, 1);
  assert.ok(lines.some((l) => l.startsWith("RIOJA_ROW ")));
  assert.ok(lines.some((l) => l.startsWith("RIOJA_SPENT_USD=")));
});
