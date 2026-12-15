import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createDesk } from "../../envs/desk/desk.ts";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import { acmeDuplicateChargeTicket } from "../../lessons/10-durability/b-pause-resume.ts";
import { expectedOpenBugIds } from "../../lessons/10-durability/d-steering.ts";
import { parseSweepLog } from "../rioja/report.ts";
import { runDurabilitySweep } from "./compare-durability.ts";

describe("DC-12 durability sweep (10b pause/resume + 10d steering)", () => {
  it("runs 10b and 10d offline via fake model and flags duplicate pre-interrupt audits", async () => {
    const desk = createDesk(40, 4);
    const target = acmeDuplicateChargeTicket(desk);
    const corvidIds = expectedOpenBugIds(desk, "Corvid Labs").join(" ");

    const pauseCalls = [
      reply({ calls: [{ name: "get_ticket", input: { id: target.id } }] }),
      reply({ calls: [{ name: "issue_credit", input: { ticket_id: target.id, amount_usd: 45, reason: "duplicate charge" } }] }),
      reply({ text: `ANSWER: ${target.id}, credited $45` }),
    ];

    const steerCalls = [
      reply({ calls: [{ name: "list_tickets", input: { status: "open", kind: "bug", area: null, customer: "Acme Corp" } }] }),
      reply({ text: `ANSWER: Corvid Labs: ${corvidIds}` }),
    ];

    const lines: string[] = [];
    const { rows } = await runDurabilitySweep({
      runs: 1,
      arms: ["baseline-unprotected", "tool-boundary-and-steer"],
      model: scripted([
        // 10b: baseline-unprotected (interrupt-unmemoized -> 2x compliance audit -> fail)
        ...pauseCalls,
        // 10b: tool-boundary-and-steer (tool-boundary -> 0 audits, 1 credit -> pass)
        ...pauseCalls,
        // 10d: baseline-unprotected (no-steer -> stays on Acme, doesn't pivot)
        reply({ calls: [{ name: "list_tickets", input: { status: "open", kind: "bug", area: null, customer: "Acme Corp" } }] }),
        reply({ text: "ANSWER: Acme Corp: T-0001" }),
        // 10d: tool-boundary-and-steer (steer -> pivots to Corvid Labs -> pass)
        ...steerCalls,
      ]),
      record: false,
      emit: (l) => lines.push(l),
    });

    assert.equal(rows.length, 4);
    assert.equal(rows[0]!.pass, false);
    assert.match(rows[0]!.reason ?? "", /duplicate pre-interrupt audit/);
    assert.equal(rows[1]!.pass, true);
    assert.equal(rows[2]!.pass, false);
    assert.equal(rows[3]!.pass, true);

    const parsed = parseSweepLog(lines.join("\n"), "spain");
    assert.ok(parsed.header.leadModel);
    assert.equal(parsed.rows.length, 4);
  });
});
