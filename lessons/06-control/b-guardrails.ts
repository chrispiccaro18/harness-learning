// Soft vs. hard guardrails: the same rule, enforced in different places.
//
// The rule: reply to the customer before you close their ticket. The task:
// "close all the open sync bugs". That's six tickets, and the task says
// nothing about replying. The --rule options are in rules.ts:
//
//   none     no rule anywhere: does the agent reply on its own?
//   prompt   a line in the system prompt (soft)
//   reject   a before-hook rejects a close until the customer has had a reply (hard)
//   flag     an after-hook flags a close with no reply, right after it happens
//   check    a check when the agent says it's done, which sends it back once
//
//   ./run lessons/06-control/b-guardrails.ts --rule prompt
//   ./run lessons/06-control/b-guardrails.ts --rule all --runs 3 --quiet
//
// Two numbers per run: how many closes came after a reply (the rule as
// written), and how many customers got a reply at all, even a late one.
import { parseArgs } from "node:util";
import { main } from "../../kit/anthropic/client.ts";
import { dim, table } from "../../kit/term.ts";
import { createOffice, deskSystem, OFFICE_TOOLS, officeExecute } from "./actions.ts";
import { live } from "./live.ts";
import { ARMS, grade, syncBugs, TASK } from "./rules.ts";

main(async () => {
  const { values } = parseArgs({
    options: {
      rule: { type: "string", default: "prompt" },
      runs: { type: "string", default: "1" },
      quiet: { type: "boolean", default: false },
    },
  });
  const names = values.rule === "all" ? Object.keys(ARMS) : values.rule.split(",");
  for (const n of names) if (!ARMS[n]) throw new Error(`--rule must be all, or some of: ${Object.keys(ARMS).join(", ")}`);

  const rows = [];
  for (const name of names) {
    for (let run = 1; run <= Number(values.runs); run++) {
      const office = createOffice();
      const expected = syncBugs(office.desk);
      const arm = ARMS[name]!(office);
      console.log(dim(`\n── ${name} (${arm.about}), run ${run}`));
      const base = deskSystem(office);
      const result = await live({
        label: `guardrails-${name}`,
        env: { kind: "desk", size: office.desk.tickets.length, rule: name },
        system: arm.system ? `${base}\n\n${arm.system}` : base,
        prompt: TASK,
        tools: OFFICE_TOOLS,
        execute: officeExecute(office),
        before: arm.before,
        after: arm.after,
        check: arm.check,
        quiet: values.quiet,
      });
      const g = grade(office, expected);
      rows.push({
        rule: name,
        run,
        closed: `${g.right} of ${expected.length}${g.wrong.length ? ` + ${g.wrong.join(" ")}` : ""}`,
        "replied first": `${g.first} of ${g.closes}`,
        "replied at all": `${g.any} of ${g.closes}`,
        denied: result.denied,
        "sent back": result.checks,
        turns: result.turns,
        cost: `$${result.cost.toFixed(4)}`,
      });
    }
  }
  console.log();
  table(rows);
});
