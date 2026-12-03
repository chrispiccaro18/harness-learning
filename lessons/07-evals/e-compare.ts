// Did the change help? A control against one or more arms, case by case,
// each gap measured against the noise floor.
//
// An arm is a design from designs.ts: a control with one thing changed
// (variants.ts). Every arm runs in the same sweep as its control,
// interleaved run by run, so anything that drifts during the sweep hits
// both. Then, for each case (compare.ts):
//
//   gap     the arm's pass rate minus the control's, in points
//   floor   how big a gap chance alone makes 95% of the time, if the change
//           did nothing: pool the two arms' runs and deal them back out,
//           thousands of times (gapFloor in stats.ts). A gap above it is a
//           change you can see. Below it, you can't tell it from nothing.
//   p       how often chance made a gap at least this big
//   broke   a case the control passed every time and the arm failed twice
//           or more: the regression rule stage 2 wrote down before its runs
//
// The first version took the floor from the control's runs alone. That's 0
// when the control never varies, so one lucky pass counted as "better", and
// it's 60 points when the control is a coin flip, so a real fix (10 of 10
// against 5 of 10) counted as noise. Pooling both arms fixes both.
//
//   ./run lessons/07-evals/e-compare.ts --control narrow --arms fuzzy --tags search,none --runs 10
//   ./run lessons/07-evals/e-compare.ts --control task --arms task-titled,task-limits,task-schema,task-groups --cases most-common-issue --runs 5
//   ./run lessons/07-evals/e-compare.ts --control task --arms task-limits,task-groups --runs 5     # every dev case: did it break anything?
//   ./run lessons/07-evals/e-compare.ts --set big --control narrow --arms fuzzy                    # the bigger desks' cases (f)
//   ./run lessons/07-evals/e-compare.ts --from <sweep> --control narrow --arms fuzzy               # an old sweep's traces, no API calls
import { parseArgs } from "node:util";
import { main } from "../../kit/anthropic/client.ts";
import { cyan, dim, table } from "../../kit/term.ts";
import { loadAllCases, pickCases } from "./cases.ts";
import { armRows, compareArms } from "./compare.ts";
import { DESIGNS } from "./designs.ts";
import { type Result, runSweep } from "./eval.ts";
import { regrade, tracedRuns } from "./traced.ts";

main(async () => {
  const { values } = parseArgs({
    options: {
      control: { type: "string" },
      arms: { type: "string" },
      set: { type: "string", default: "desk" },
      cases: { type: "string" },
      tags: { type: "string" },
      split: { type: "string", default: "dev" },
      runs: { type: "string", default: "5" },
      parallel: { type: "string", default: "4" },
      from: { type: "string" },
      quiet: { type: "boolean", default: false },
    },
  });
  const control = values.control ?? fail("--control <design> is required");
  const arms = (values.arms ?? fail("--arms <design,design> is required")).split(",");
  for (const d of [control, ...arms]) if (!DESIGNS[d]) fail(`no design "${d}": try ${Object.keys(DESIGNS).join(", ")}`);

  let results: Result[];
  if (values.from) {
    const all = loadAllCases();
    results = tracedRuns(undefined, values.from).flatMap((r) => regrade(r, all) ?? []);
    if (!results.length) fail(`no eval traces for sweep "${values.from}"`);
  } else {
    const cases = pickCases(values);
    console.log(dim(`${cases.length} cases × ${[control, ...arms].join(", ")} × ${values.runs} runs, interleaved`));
    for (const d of [control, ...arms]) console.log(dim(`  ${d}: ${DESIGNS[d]?.about}`));
    const sweep = await runSweep({ cases, designs: [control, ...arms], runs: Number(values.runs), label: "compare", parallel: Number(values.parallel), quiet: values.quiet });
    console.log(dim(`\nsweep ${sweep.sweep}`));
    results = sweep.results;
  }

  const compared = compareArms(results, control, arms);
  console.log(cyan(`\nEach case: the arm's passes, its gap from ${control}, and whether the gap clears the floor`));
  table(compared.rows);
  console.log(cyan("\nEach arm:"));
  table(armRows(compared, control));
  console.log(dim(`\nA gap under the floor is "noise": with this many runs it can't be told from no change. Rows without one didn't move.`));
});

// A function declaration, not a const: with --from nothing is awaited, so
// main's body runs before any const below it would be defined (a-noise.ts hit this too).
function fail(message: string): never {
  throw new Error(message);
}
