// Did the change help? A control against one or more arms, case by case,
// each gap measured against the noise floor.
//
// An arm is a design from eval.ts: a control with one thing changed
// (variants.ts). Every arm runs in the same sweep as its control,
// interleaved run by run, so anything that drifts during the sweep hits
// both. Then, for each case:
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
//   ./run lessons/07-evals/e-compare.ts --from <sweep> --control narrow --arms fuzzy               # an old sweep's traces, no API calls
import { parseArgs } from "node:util";
import { main } from "../../kit/anthropic/client.ts";
import { cyan, dim, table } from "../../kit/term.ts";
import { loadCases } from "./cases.ts";
import { DESIGNS, groupBy, regrade, type Result, runSweep, tally, tracedRuns } from "./eval.ts";
import { gapFloor } from "./stats.ts";

main(async () => {
  const { values } = parseArgs({
    options: {
      control: { type: "string" },
      arms: { type: "string" },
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
  const all = loadCases();

  let results: Result[];
  if (values.from) {
    results = tracedRuns(undefined, values.from).flatMap((r) => regrade(r, all) ?? []);
    if (!results.length) fail(`no eval traces for sweep "${values.from}"`);
  } else {
    const tags = values.tags?.split(",");
    const ids = values.cases?.split(",");
    const cases = all.filter(
      (c) => (values.split === "all" || c.split === values.split) && (!tags || c.tags.some((t) => tags.includes(t))) && (!ids || ids.includes(c.id)),
    );
    if (!cases.length) fail("no cases match those filters");
    console.log(dim(`${cases.length} cases × ${[control, ...arms].join(", ")} × ${values.runs} runs, interleaved`));
    for (const d of [control, ...arms]) console.log(dim(`  ${d}: ${DESIGNS[d]?.about}`));
    const sweep = await runSweep({ cases, designs: [control, ...arms], runs: Number(values.runs), label: "compare", parallel: Number(values.parallel), quiet: values.quiet });
    console.log(dim(`\nsweep ${sweep.sweep}`));
    results = sweep.results;
  }

  const byCase = groupBy(results, (r) => r.case);
  const rows: Record<string, string | number>[] = [];
  const summary = new Map(arms.map((a) => [a, { better: 0, broke: 0, cost: 0 }]));
  let controlCost = 0;
  for (const [id, rs] of byCase) {
    const ctl = rs.filter((r) => r.design === control);
    if (!ctl.length) continue;
    controlCost += ctl.reduce((s, r) => s + r.cost, 0);
    const c = tally(ctl);
    const row: Record<string, string | number> = { case: id, [control]: `${c.c}/${c.n}` };
    for (const arm of arms) {
      const mine = rs.filter((r) => r.design === arm);
      if (!mine.length) continue;
      const t = tally(mine);
      const { observed: gap, floor, p } = gapFloor(ctl.map((r) => r.ok), mine.map((r) => r.ok));
      const broke = c.c === c.n && t.n - t.c >= 2;
      const s = summary.get(arm) as { better: number; broke: number; cost: number };
      s.cost += mine.reduce((sum, r) => sum + r.cost, 0);
      if (broke) s.broke++;
      else if (gap > floor) s.better++;
      const verdict = broke ? "BROKE" : gap > floor ? "better" : gap < -floor ? "worse" : gap === 0 ? "" : "noise";
      row[arm] = gap === 0 ? `${t.c}/${t.n}` : `${t.c}/${t.n} ${signed(gap)} (floor ${pts(floor)}, p ${p.toFixed(3)}) ${verdict}`;
    }
    rows.push(row);
  }

  console.log(cyan(`\nEach case: the arm's passes, its gap from ${control}, and whether the gap clears the floor`));
  table(rows);
  console.log(cyan("\nEach arm:"));
  table(
    arms.map((arm) => {
      const s = summary.get(arm) as { better: number; broke: number; cost: number };
      return {
        arm,
        "cases better, past the floor": s.better,
        "cases broken": s.broke,
        cost: `$${s.cost.toFixed(3)}`,
        [`vs ${control}`]: controlCost ? `${(s.cost / controlCost).toFixed(2)}×` : "-",
      };
    }),
  );
  console.log(dim(`\nA gap under the floor is "noise": with this many runs it can't be told from no change. Rows without one didn't move.`));
});

// Function declarations, not consts: with --from nothing is awaited, so main's
// body runs before any const below it would be defined (a-noise.ts hit this too).
function pts(x: number) {
  return `${Math.round(x * 100)} pts`;
}
function signed(x: number) {
  return x === 0 ? "±0" : `${x > 0 ? "+" : "−"}${Math.round(Math.abs(x) * 100)}`;
}
function fail(message: string): never {
  throw new Error(message);
}
