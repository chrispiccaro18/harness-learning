// Which cases can move? A case a harness passes every run can show it getting
// worse, never better. One it fails every run can't show anything short of a
// fix. The cases a comparison learns from are the ones in between.
//
// Stage 1's set was saturated: on 40 tickets the model reads everything, so
// 16 of 17 dev cases passed every run, and even the harder cases written
// later did. evals/desk-big.jsonl asks about bigger desks instead
// (createDesk(400), and two cases on 4,000), to find out whether size alone
// stops the model reading everything.
//
// This runs a set (or reads a sweep back with --from) and sorts each case,
// for each design, into one of three bands:
//
//   always   passed every run: a regression check
//   never    failed every run: read the failures before trusting the case
//   moves    passed some runs and failed others: what a comparison learns from
//
// Then it takes the A-vs-A floor on the cases that move, alone, beside the
// floor on every case. The saturated cases dilute the floor (stage 1 found
// 13 points on 3 cases and 1 point on 17), so a threshold has to come from
// the cases that can actually move.
//
//   ./run lessons/07-evals/f-moving-cases.ts                                # the bigger desks' dev cases, narrow tools, 5 runs
//   ./run lessons/07-evals/f-moving-cases.ts --design narrow,bash --runs 3
//   ./run lessons/07-evals/f-moving-cases.ts --from <sweep>                 # any sweep's traces, free
import { parseArgs } from "node:util";
import { main } from "../../kit/anthropic/client.ts";
import { cyan, dim, table } from "../../kit/term.ts";
import { loadAllCases, pickCases } from "./cases.ts";
import { DESIGNS } from "./designs.ts";
import { type Result, runSweep } from "./eval.ts";
import { groupBy, outcomesByCase, tally } from "./report.ts";
import { aVsA, type Band, bandOf, mean, median } from "./stats.ts";
import { regrade, tracedRuns } from "./traced.ts";

main(async () => {
  const { values } = parseArgs({
    options: {
      set: { type: "string", default: "big" },
      design: { type: "string", default: "narrow" },
      runs: { type: "string", default: "5" },
      split: { type: "string", default: "dev" },
      tags: { type: "string" },
      cases: { type: "string" },
      parallel: { type: "string", default: "4" },
      from: { type: "string" },
      quiet: { type: "boolean", default: false },
    },
  });

  let results: Result[];
  if (values.from) {
    const all = loadAllCases();
    results = tracedRuns(undefined, values.from).flatMap((r) => regrade(r, all) ?? []);
    if (!results.length) throw new Error(`no eval traces for sweep "${values.from}"`);
  } else {
    const designs = values.design.split(",");
    for (const d of designs) if (!DESIGNS[d]) throw new Error(`no design "${d}": try ${Object.keys(DESIGNS).join(", ")}`);
    const cases = pickCases(values);
    console.log(dim(`${cases.length} cases × ${designs.join(", ")} × ${values.runs} runs`));
    const sweep = await runSweep({ cases, designs, runs: Number(values.runs), label: "moving", parallel: Number(values.parallel), quiet: values.quiet });
    console.log(dim(`\nsweep ${sweep.sweep}`));
    results = sweep.results;
  }

  const cells = [...groupBy(results, (r) => `${r.case}\t${r.design}`).values()].map((rs) => {
    const ordered = [...rs].sort((a, b) => a.run - b.run);
    const first = ordered[0] as Result;
    const fails = [...groupBy(rs.filter((r) => !r.ok), (r) => r.why ?? "")].sort((a, b) => b[1].length - a[1].length);
    return { case: first.case, design: first.design, runs: ordered, band: bandOf(ordered.map((r) => r.ok)), usual: fails[0] ? `${fails[0][0]} (${fails[0][1].length})` : "" };
  });

  console.log(cyan("\nEach case, by band:"));
  const order: Band[] = ["moves", "never", "always"];
  table(
    [...cells]
      .sort((a, b) => a.design.localeCompare(b.design) || order.indexOf(a.band) - order.indexOf(b.band))
      .map((x) => ({
        case: x.case,
        design: x.design,
        band: x.band,
        runs: x.runs.map((r) => (r.ok ? "✓" : "✗")).join(""),
        "median calls": median(x.runs.map((r) => r.calls)),
        "cost a run": `$${mean(x.runs.map((r) => r.cost)).toFixed(4)}`,
        "usual failure": x.usual,
      })),
  );

  console.log(cyan("\nEach design: how many cases can move, and the noise floor on those alone"));
  table(
    [...groupBy(cells, (x) => x.design)].map(([design, xs]) => {
      const mine = results.filter((r) => r.design === design);
      const moving = new Set(xs.filter((x) => x.band === "moves").map((x) => x.case));
      const half = Math.floor(Math.min(...xs.map((x) => x.runs.length)) / 2);
      const floor = (rs: Result[]) => (half >= 1 && rs.length ? `${Math.round(aVsA(outcomesByCase(rs), { half }).p95 * 100)} pts` : "-");
      const t = tally(mine);
      return {
        design,
        always: xs.filter((x) => x.band === "always").length,
        moves: moving.size,
        never: xs.filter((x) => x.band === "never").length,
        "pass@1": `${Math.round((100 * t.c) / t.n)}%`,
        [`floor, ${half} a side, every case`]: floor(mine),
        [`floor, ${half} a side, cases that move`]: floor(mine.filter((r) => moving.has(r.case))),
        cost: `$${mine.reduce((s, r) => s + r.cost, 0).toFixed(3)}`,
      };
    }),
  );
  console.log(
    dim(
      "\nThe floor is the gap two identical arms of that many runs land within 95% of the time. On the cases that move, it's the\n" +
        "threshold a change has to clear. Read a 'never' case's failures (d-read-failures.ts) before you trust it: the grader can be wrong.",
    ),
  );
});
