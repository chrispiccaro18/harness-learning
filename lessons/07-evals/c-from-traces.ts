// Grade from traces: the trace is the record, and the verdicts are a cache.
//
// b-eval-set.ts writes each run's verdict to state/07-evals/, but everything
// a verdict needs is in the run's trace: the case and design (in `env`), and
// the final reply. So this script rebuilds a whole sweep's results from its
// traces alone, with today's graders, at no cost. Two uses:
//
//   1. Change a grader, then see exactly which past verdicts it flips. Lesson
//      06g fixed its grader twice and re-graded 235 runs this way.
//   2. --replay: run today's harness against the recorded replies (lesson
//      03's replay model). If nothing in the harness changed, every run
//      replays exactly and gets the same verdict, for free. If a prompt, tool
//      description or tool result changed, replay stops at the first request
//      that differs and says where. That's a regression check that costs
//      nothing, and it tells you which recorded runs no longer apply.
//
// It also shows the trace IDs every record now carries (kit/anthropic/trace.ts):
// `trace_id` groups a run's calls, `seq` orders them, and `request_id` is
// Anthropic's ID for the request.
//
//   ./run lessons/07-evals/c-from-traces.ts                       # the newest sweep in traces/raw/
//   ./run lessons/07-evals/c-from-traces.ts --sweep <sweep>
//   ./run lessons/07-evals/c-from-traces.ts --sweep <sweep> --replay
//   ./run lessons/07-evals/c-from-traces.ts --dir traces/golden --replay   # the committed golden runs
import { parseArgs } from "node:util";
import { main } from "../../kit/anthropic/client.ts";
import { replay, ReplayError } from "../../kit/anthropic/fakes.ts";
import { cyan, dim, table } from "../../kit/term.ts";
import { loadAllCases } from "./cases.ts";
import { type Result, runOne, TRACE_DIR } from "./eval.ts";
import { caseRows, designRows } from "./report.ts";
import { latestSweep, readResults, regrade, tracedRuns } from "./traced.ts";

main(async () => {
  const { values } = parseArgs({
    options: {
      sweep: { type: "string" },
      dir: { type: "string" },
      replay: { type: "boolean", default: false },
    },
  });
  const dir = values.dir ? `${values.dir.replace(/\/$/, "")}/` : TRACE_DIR;
  const sweep = values.sweep ?? (values.dir ? undefined : latestSweep(dir));
  const runs = tracedRuns(dir, sweep);
  if (!runs.length) throw new Error(`no eval traces${sweep ? ` for sweep "${sweep}"` : ""} in ${dir}. Run b-eval-set.ts first.`);
  const cases = loadAllCases();
  console.log(dim(`${runs.length} runs${sweep ? ` from sweep ${sweep}` : ""}, read from ${dir.replace(/.*\/(traces\/)/, "$1")}`));

  // ── the trace IDs ───────────────────────────────────────────────────────────
  const first = runs[0] as (typeof runs)[number];
  console.log(cyan("\nOne run's trace, call by call:"));
  table(
    first.records.map((r) => ({
      trace_id: r.trace_id ?? "(none: recorded before 07)",
      seq: r.seq ?? "",
      request_id: r.request_id ?? "",
      stop: r.response?.stop_reason ?? "",
      ms: r.ms,
    })),
  );

  // ── 1. re-grade ─────────────────────────────────────────────────────────────
  const regraded = runs.flatMap((r) => {
    const result = regrade(r, cases);
    if (!result) console.log(dim(`  skipped ${r.file}: its case "${r.env.case}" is no longer in the eval set`));
    return result ? [result] : [];
  });
  console.log(cyan("\nRe-graded from the traces alone, with today's graders:"));
  table(caseRows(regraded));
  table(designRows(regraded));

  // Compare with the verdicts the sweep wrote when it ran, if they're still around.
  let cached: Result[] = [];
  try {
    if (sweep) cached = readResults(sweep);
  } catch {
    cached = [];
  }
  if (cached.length) {
    const before = new Map(cached.map((r) => [r.trace.replace(/.*\//, ""), r]));
    const flips = regraded.filter((r) => {
      const old = before.get(r.trace);
      return old && old.ok !== r.ok;
    });
    console.log(
      flips.length
        ? cyan(`\n${flips.length} verdicts changed since the sweep ran. The graders changed:`)
        : dim(`\nEvery verdict matches the ${cached.length} the sweep recorded when it ran.`),
    );
    if (flips.length) {
      table(flips.map((r) => ({ case: r.case, design: r.design, run: r.run, was: before.get(r.trace)?.ok ? "pass" : "fail", now: r.ok ? "pass" : "fail", why: r.why ?? "", got: r.got })));
    }
  }

  // ── 2. replay through today's harness ─────────────────────────────────────
  if (!values.replay) {
    console.log(dim("\nAdd --replay to run today's harness against these recorded replies."));
    return;
  }
  console.log(cyan("\nReplaying each run through today's harness (no API calls):"));
  let exact = 0;
  const diverged = new Map<string, string[]>();
  for (const r of runs) {
    const c = cases.find((x) => x.id === r.env.case);
    if (!c) continue;
    const model = replay(`${dir}${r.file}`);
    try {
      const result = await runOne({ c, design: r.env.design, run: r.env.run, sweep: r.env.sweep, model, record: false });
      const recorded = regrade(r, cases);
      if (model.used() === model.total && result.ok === recorded?.ok) exact++;
      else diverged.set(`replayed ${model.used()} of ${model.total} calls, verdict ${result.ok ? "pass" : "fail"}`, [r.file]);
    } catch (err) {
      if (!(err instanceof ReplayError)) throw err;
      const where = err.message.split("\n")[0] ?? err.message;
      diverged.set(where, [...(diverged.get(where) ?? []), `${r.env.case} ${r.env.design} r${r.env.run}`]);
    }
  }
  console.log(`${exact} of ${runs.length} runs replayed exactly, with the same verdict.`);
  for (const [where, which] of diverged) {
    console.log(`  ${where}\n${dim(`    ${which.length} runs: ${which.slice(0, 6).join(", ")}${which.length > 6 ? ", …" : ""}`)}`);
  }
  if (diverged.size) console.log(dim("  Something the harness sends changed since these were recorded. Their verdicts say nothing about it now."));
});
