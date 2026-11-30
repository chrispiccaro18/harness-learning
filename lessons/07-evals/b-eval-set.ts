// An eval set: cases that outlive the harness, graded by code.
//
// evals/desk.jsonl holds 23 questions about the desk, each with its ANSWER
// format and a grader. They're tagged by kind (count, filter, search, lookup,
// multi-step, and "none": cases whose right answer is that nothing matches),
// and split in two:
//
//   dev        work on the harness against these, as often as you like
//   held-out   check the harness against these at the end, rarely
//
// A harness tuned against every case can score 100% on them and still be
// bad. The held-out cases are the ones it was never tuned on, so they're the
// honest number. Each look at them is counted (state/07-evals/), because a
// look you act on makes them a little less held out.
//
// The "none" cases are there so the set is balanced: an agent that always
// finds something looks fine on a set where something is always there to
// find. Anthropic's evals post: "one-sided evals create one-sided
// optimization".
//
//   ./run lessons/07-evals/b-eval-set.ts                               # the dev cases, narrow tools, 3 runs each
//   ./run lessons/07-evals/b-eval-set.ts --design all --runs 5
//   ./run lessons/07-evals/b-eval-set.ts --tags search,none --runs 5
//   ./run lessons/07-evals/b-eval-set.ts --split held-out --runs 5     # counted as a look
import { parseArgs } from "node:util";
import { main } from "../../kit/anthropic/client.ts";
import { cyan, dim, table } from "../../kit/term.ts";
import { CASES_FILE, loadCases } from "./cases.ts";
import { caseRows, countLook, DESIGNS, designRows, runSweep, STATE_DIR, tagRows } from "./eval.ts";

main(async () => {
  const { values } = parseArgs({
    options: {
      split: { type: "string", default: "dev" },
      design: { type: "string", default: "narrow" },
      runs: { type: "string", default: "3" },
      tags: { type: "string" },
      cases: { type: "string" },
      parallel: { type: "string", default: "4" },
      quiet: { type: "boolean", default: false },
    },
  });
  const designs = values.design === "all" ? Object.keys(DESIGNS) : values.design.split(",");
  for (const d of designs) if (!DESIGNS[d]) throw new Error(`--design must be all or one of: ${Object.keys(DESIGNS).join(", ")}`);
  if (!["dev", "held-out", "all"].includes(values.split)) throw new Error("--split must be dev, held-out or all");

  const tags = values.tags?.split(",");
  const ids = values.cases?.split(",");
  const cases = loadCases().filter(
    (c) =>
      (values.split === "all" || c.split === values.split) &&
      (!tags || c.tags.some((t) => tags.includes(t))) &&
      (!ids || ids.includes(c.id)),
  );
  if (!cases.length) throw new Error("no cases match those filters");
  const runs = Number(values.runs);

  console.log(dim(`${cases.length} cases from ${CASES_FILE.replace(/.*\/evals\//, "evals/")} × ${designs.join(", ")} × ${runs} runs`));
  for (const d of designs) console.log(dim(`  ${d}: ${DESIGNS[d]?.about}`));
  const { sweep, results } = await runSweep({ cases, designs, runs, label: "set", parallel: Number(values.parallel), quiet: values.quiet });
  if (cases.some((c) => c.split === "held-out")) {
    const look = countLook(sweep);
    console.log(cyan(`\nLook #${look} at the held-out cases.`), dim("Every look you change the harness after makes them a little less held out."));
  }

  console.log(cyan("\nBy case:"));
  table(caseRows(results));
  if (new Set(cases.flatMap((c) => c.tags)).size > 1) {
    console.log(cyan("\nBy tag (pass@1, averaged over the cases with that tag):"));
    table(tagRows(results));
  }
  console.log(cyan("\nOverall:"));
  table(designRows(results));
  console.log(
    dim(
      `\nsweep ${sweep}\n  verdicts: ${STATE_DIR.replace(/.*\/state\//, "state/")}${sweep}.jsonl (a cache)\n` +
        `  traces:   traces/raw/, with env.sweep = "${sweep}" (the record)\n` +
        `  re-grade from the traces:  ./run lessons/07-evals/c-from-traces.ts --sweep ${sweep}\n` +
        `  read the failures:         ./run lessons/07-evals/d-read-failures.ts --sweep ${sweep}`,
    ),
  );
});
