// Ablate the harness: take out one part at a time, keep the model fixed, and
// see which parts earn their place.
//
// Every part of the narrow harness was added for a reason, most of them a
// failure lesson 04 saw. Marmelab's survey says to give each rule a note
// naming the incident it's for, and to "remove each part in turn to see which
// ones were pulling their weight". Anthropic reports parts that helped an
// older model becoming dead weight on a newer one. This is that check, on
// Haiku 5.5. The arms (designs.ts, variants.ts):
//
//   narrow-no-system     no system prompt ("a support desk with 40 tickets, using your tools")
//   narrow-bare          no tool descriptions (stage 2's arm, run again here beside the others)
//   narrow-no-count      lists without their first line, "18 tickets matching …" (lesson 04d)
//   narrow-bare-errors   errors that say what went wrong, not what to try (lesson 04b)
//   narrow-unstrict      strict off on every tool (lesson 04e)
//   narrow-no-thinking   thinking turned off
//
// A part earns its place if taking it out makes a case worse or breaks one.
// A part whose removal changes nothing is a candidate to delete, but only a
// candidate: the cases have to be ones where it could have mattered.
//
//   ./run lessons/07-evals/i-ablate.ts                                      # the answerable dev cases on every desk, 5 runs
//   ./run lessons/07-evals/i-ablate.ts --arms narrow-no-count --cases big-most-open-bugs,big-open-billing --runs 10
//   ./run lessons/07-evals/i-ablate.ts --from <sweep>                       # an old sweep's traces, free
import { parseArgs } from "node:util";
import { main } from "../../kit/anthropic/client.ts";
import { cyan, dim, table } from "../../kit/term.ts";
import { loadAllCases, pickCases } from "./cases.ts";
import { armRows, compareArms } from "./compare.ts";
import { DESIGNS } from "./designs.ts";
import { type Result, runSweep } from "./eval.ts";
import { mean } from "./stats.ts";
import { regrade, tracedRuns } from "./traced.ts";

const ARMS = "narrow-no-system,narrow-bare,narrow-no-count,narrow-bare-errors,narrow-unstrict,narrow-no-thinking";

/** Cases that read hundreds of tickets a run (f): $0.02–0.06 each, too dear to run 35 times. Name them with --cases to include them. */
const HEAVY = ["big-november-open", "big-oldest-open", "huge-most-open-bugs"];

main(async () => {
  const { values } = parseArgs({
    options: {
      control: { type: "string", default: "narrow" },
      arms: { type: "string", default: ARMS },
      set: { type: "string", default: "all" },
      split: { type: "string", default: "dev" },
      tags: { type: "string" },
      cases: { type: "string" },
      runs: { type: "string", default: "5" },
      parallel: { type: "string", default: "4" },
      from: { type: "string" },
      quiet: { type: "boolean", default: false },
    },
  });
  const control = values.control;
  const arms = values.arms.split(",");
  for (const d of [control, ...arms]) if (!DESIGNS[d]) throw new Error(`no design "${d}": try ${Object.keys(DESIGNS).join(", ")}`);

  let results: Result[];
  if (values.from) {
    const all = loadAllCases();
    results = tracedRuns(undefined, values.from).flatMap((r) => regrade(r, all) ?? []);
    if (!results.length) throw new Error(`no eval traces for sweep "${values.from}"`);
  } else {
    // The harness's job is answering, so the cases are the ones with an answer. g measured declining.
    const cases = pickCases(values).filter((c) => c.grade.kind !== "cannot" && (values.cases || !HEAVY.includes(c.id)));
    console.log(dim(`${cases.length} cases × ${[control, ...arms].join(", ")} × ${values.runs} runs, interleaved`));
    for (const d of [control, ...arms]) console.log(dim(`  ${d}: ${DESIGNS[d]?.about}`));
    const sweep = await runSweep({ cases, designs: [control, ...arms], runs: Number(values.runs), label: "ablate", parallel: Number(values.parallel), quiet: values.quiet });
    console.log(dim(`\nsweep ${sweep.sweep}`));
    results = sweep.results;
  }

  const compared = compareArms(results, control, arms);
  const costs = armRows(compared, control);
  const turns = (design: string) => mean(results.filter((r) => r.design === design).map((r) => r.turns));

  console.log(cyan("\nEach part, taken out on its own:"));
  table(
    arms.map((arm) => {
      const s = compared.summary.get(arm);
      const rs = results.filter((r) => r.design === arm);
      const harm = (s?.worse ?? 0) + (s?.broke ?? 0);
      return {
        "taken out": arm.replace(/^narrow-/, ""),
        passed: `${rs.filter((r) => r.ok).length}/${rs.length}`,
        "cases worse or broken": harm,
        "cases better": s?.better ?? 0,
        "turns a run": turns(arm).toFixed(1),
        cost: costs.find((c) => c.arm === arm)?.[`vs ${control}`] ?? "-",
        verdict: harm ? "earns its place" : s?.better ? "better without it" : "candidate to delete",
      };
    }),
  );
  const ctl = results.filter((r) => r.design === control);
  console.log(dim(`  ${control} itself: ${ctl.filter((r) => r.ok).length}/${ctl.length} passed, ${turns(control).toFixed(1)} turns a run.`));

  const moved = compared.rows.filter((row) => arms.some((a) => /[+−]/.test(row[a] ?? "")));
  console.log(cyan(`\nEach case that moved, against ${control}`));
  if (moved.length) table(moved);
  else console.log(dim("  none"));
  console.log(
    dim(
      "\nA candidate to delete isn't deleted on this alone. It's a part that made no difference on these cases, with this model.\n" +
        "Check that the cases include ones where it could have mattered, and write down what would make you test it again.",
    ),
  );
});
