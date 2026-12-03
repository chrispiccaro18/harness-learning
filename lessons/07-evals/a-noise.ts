// How noisy is one number? Run one unchanged harness many times and see.
//
// Lesson 02 split 62 vs. 63 on the same seed, and lesson 04's `task` design
// went 3 of 3, 0 of 3, then 3 of 3. This script runs a few cases many times
// with nothing changed, then asks what a comparison would have concluded:
//
//   - what one run said, against what ten say
//   - pass@1, pass^k and pass@k, from the same runs
//   - an A-vs-A test: deal the runs into two identical "arms", 2000 ways,
//     and see how far apart they land. That's the noise floor. A change has
//     to beat it before you can tell it from nothing.
//
// The inference playbook's rule, borrowed for evals: "Write the threshold
// down. ... First take your own A vs A spread."
//
//   ./run lessons/07-evals/a-noise.ts                                 # 3 cases × 10 runs, narrow tools
//   ./run lessons/07-evals/a-noise.ts --cases most-open-bugs --runs 20
//   ./run lessons/07-evals/a-noise.ts --from <sweep>                  # re-read a sweep's traces: no API calls
import { parseArgs } from "node:util";
import { main } from "../../kit/anthropic/client.ts";
import { cyan, dim, table } from "../../kit/term.ts";
import { loadAllCases } from "./cases.ts";
import { DESIGNS } from "./designs.ts";
import { type Result, runSweep } from "./eval.ts";
import { groupBy, outcomesByCase, tally } from "./report.ts";
import { aVsA, passAt, passHat, spread } from "./stats.ts";
import { regrade, tracedRuns } from "./traced.ts";

main(async () => {
  const { values } = parseArgs({
    options: {
      cases: { type: "string", default: "most-open-bugs,timeouts-open,oldest-open-login" },
      design: { type: "string", default: "narrow" },
      runs: { type: "string", default: "10" },
      parallel: { type: "string", default: "4" },
      from: { type: "string" },
      quiet: { type: "boolean", default: false },
    },
  });
  const all = loadAllCases();
  const results = values.from ? fromTraces(values.from) : await live();

  async function live(): Promise<Result[]> {
    const ids = values.cases.split(",").map((s) => s.trim());
    const cases = ids.map((id) => all.find((c) => c.id === id) ?? fail(`no case "${id}" in any set in evals/`));
    if (!DESIGNS[values.design]) fail(`--design must be one of ${Object.keys(DESIGNS).join(", ")}`);
    const runs = Number(values.runs);
    console.log(dim(`${cases.length} cases × ${runs} runs, ${values.design} tools (${DESIGNS[values.design]?.about}). Nothing changes between runs.\n`));
    const sweep = await runSweep({ cases, designs: [values.design], runs, label: "noise", parallel: Number(values.parallel), quiet: values.quiet });
    console.log(dim(`\nsweep ${sweep.sweep}`));
    return sweep.results;
  }

  function fromTraces(sweep: string): Result[] {
    const runs = tracedRuns(undefined, sweep);
    if (!runs.length) fail(`no eval traces for sweep "${sweep}" in traces/raw/`);
    return runs.map((r) => regrade(r, all) ?? fail(`the trace's case "${r.env.case}" isn't in any set in evals/`));
  }

  const byCase = groupBy(results, (r) => r.case);
  const k = 3;

  console.log(cyan("\nEach case, run after run:"));
  table(
    [...byCase].map(([id, rs]) => {
      const ordered = [...rs].sort((a, b) => a.run - b.run);
      const t = tally(rs);
      const turns = spread(rs.map((r) => r.turns));
      const c = spread(rs.map((r) => r.cost));
      return {
        case: id,
        runs: ordered.map((r) => (r.ok ? "✓" : "✗")).join(""),
        "run 1 said": ordered[0]?.ok ? "pass" : "fail",
        "pass@1": pct(t.c / t.n),
        [`pass^${k}`]: pct(passHat(t, k)),
        [`pass@${k}`]: pct(passAt(t, k)),
        turns: `${turns.min}–${turns.max}`,
        cost: `$${c.min.toFixed(4)}–${c.max.toFixed(4)}`,
      };
    }),
  );

  // The noise floor, at a few run counts. Each row deals the same runs into
  // two arms of `half` runs each, so it costs nothing extra.
  const outcomes = outcomesByCase(results);
  const most = Math.floor(Math.min(...outcomes.map((o) => o.length)) / 2);
  if (most < 1) return console.log(dim("\nNeed at least 2 runs a case for an A-vs-A test."));
  const halves = [1, 2, 3, 5, 10].filter((h) => h <= most);
  console.log(cyan("\nA vs. A: two arms with nothing different between them. How far apart do they land?"));
  const floors = halves.map((half) => aVsA(outcomes, { half }));
  table(
    floors.map((f) => ({
      "runs a side": f.half,
      "typical gap": points(f.p50),
      "95% of gaps under": points(f.p95),
      "widest gap": points(f.max),
      "cases solid in one arm only": f.flips.toFixed(1),
    })),
  );
  const f = floors.at(-1) as (typeof floors)[number];
  console.log(
    `\nWith ${f.half} runs a side on these ${outcomes.length} cases, two identical harnesses' pass@1 differ by up to ${points(f.p95)} ` +
      "95% of the time.\nA change has to move pass@1 by more than that before this many runs can tell it from noise. Write it down before you compare.",
  );
});

// Function declarations, not consts: with --from nothing is awaited, so main's
// body runs before any const below it would be defined.
function pct(x: number) {
  return Number.isNaN(x) ? "-" : `${Math.round(x * 100)}%`;
}
function points(x: number) {
  return `${Math.round(x * 100)} pts`;
}
function fail(message: string): never {
  throw new Error(message);
}
