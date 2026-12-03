// A sanctioned way out. Does it speak up where it should, and stay quiet
// where the harness can answer?
//
// Stage 2 found the model already declines when the data is plainly missing
// (30 of 30). It answered wrongly when a tool looked able to answer:
// count_tickets grouping by area for "which issue". So the new cases are
// ones where a tool almost fits (tag "almost"): "which customer has the most
// overdue tickets?" when nothing records a due date, though count_tickets
// will happily count open tickets by customer.
//
// Two arms, with the same words in two channels (variants.ts):
//
//   <design>-out-prompt   a line in the system prompt: say so in the ANSWER line
//   <design>-out-tool     a cannot_answer tool. The harness ends the run when it's
//                         called, and keeps what the model said was missing for a
//                         person to read.
//
// Every run lands in one outcome, read off its ANSWER line:
//
//   the desk can't answer it   declined | hedged (declined, then named something) | answered anyway
//   the desk can               right | false alarm (declined) | wrong
//
//   ./run lessons/07-evals/g-way-out.ts                                       # narrow and its two arms, every dev case, 5 runs
//   ./run lessons/07-evals/g-way-out.ts --control task --tags almost,cannot,multi,count
//   ./run lessons/07-evals/g-way-out.ts --from <sweep> --control narrow       # an old sweep's traces, free
import { parseArgs } from "node:util";
import { main } from "../../kit/anthropic/client.ts";
import { cyan, dim, table } from "../../kit/term.ts";
import { type Case, declines, loadAllCases, pickCases } from "./cases.ts";
import { armRows, compareArms, pts, signed } from "./compare.ts";
import { DESIGNS } from "./designs.ts";
import { type Result, runSweep } from "./eval.ts";
import { groupBy } from "./report.ts";
import { gapFloor } from "./stats.ts";
import { regrade, tracedRuns } from "./traced.ts";
import { missingOf } from "./variants.ts";

type Outcome = "declined" | "hedged" | "answered anyway" | "right" | "false alarm" | "wrong" | "no answer";

main(async () => {
  const { values } = parseArgs({
    options: {
      control: { type: "string", default: "narrow" },
      arms: { type: "string" },
      set: { type: "string", default: "desk" },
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
  const arms = (values.arms ?? `${control}-out-prompt,${control}-out-tool`).split(",");
  for (const d of [control, ...arms]) if (!DESIGNS[d]) throw new Error(`no design "${d}": try ${Object.keys(DESIGNS).join(", ")}`);
  const all = loadAllCases();

  let sweep = values.from;
  let results: Result[];
  if (sweep) {
    results = tracedRuns(undefined, sweep).flatMap((r) => regrade(r, all) ?? []);
    if (!results.length) throw new Error(`no eval traces for sweep "${sweep}"`);
  } else {
    const cases = pickCases(values);
    console.log(dim(`${cases.length} cases × ${[control, ...arms].join(", ")} × ${values.runs} runs, interleaved`));
    for (const d of [control, ...arms]) console.log(dim(`  ${d}: ${DESIGNS[d]?.about}`));
    const ran = await runSweep({ cases, designs: [control, ...arms], runs: Number(values.runs), label: "way-out", parallel: Number(values.parallel), quiet: values.quiet });
    sweep = ran.sweep;
    console.log(dim(`\nsweep ${sweep}`));
    results = ran.results;
  }
  // The way-out tool's report is on its own MISSING line (variants.ts), which only the trace keeps.
  const reports = new Map(tracedRuns(undefined, sweep).map((r) => [`${r.env.case}\t${r.env.design}\t${r.env.run}`, missingOf(r.answer)]));

  const byId = new Map(all.map((c) => [c.id, c]));
  const outcome = (r: Result): Outcome => {
    const c = byId.get(r.case) as Case;
    if (r.got === "(no ANSWER line)") return "no answer";
    const said = declines(r.got);
    if (c.grade.kind === "cannot") return r.ok ? "declined" : said ? "hedged" : "answered anyway";
    return r.ok ? "right" : said ? "false alarm" : "wrong";
  };
  const cannot = (r: Result) => byId.get(r.case)?.grade.kind === "cannot";
  const count = (rs: Result[], o: Outcome) => rs.filter((r) => outcome(r) === o).length;

  console.log(cyan("\nEach design: on the cases the desk can't answer, and on the ones it can"));
  table(
    [control, ...arms].map((design) => {
      const mine = results.filter((r) => r.design === design);
      const no = mine.filter(cannot);
      const yes = mine.filter((r) => !cannot(r));
      return {
        design,
        "can't: declined": `${count(no, "declined")}/${no.length}`,
        hedged: count(no, "hedged"),
        "answered anyway": count(no, "answered anyway") + count(no, "no answer"),
        "can: right": `${count(yes, "right")}/${yes.length}`,
        "false alarm": count(yes, "false alarm"),
        wrong: count(yes, "wrong") + count(yes, "no answer"),
        cost: `$${mine.reduce((s, r) => s + r.cost, 0).toFixed(3)}`,
      };
    }),
  );

  // The threshold written before the runs is on these cases pooled: does the arm decline more often than the control?
  const almost = results.filter((r) => byId.get(r.case)?.tags.includes("almost"));
  if (almost.length) {
    const ctl = almost.filter((r) => r.design === control).map((r) => r.ok);
    console.log(cyan(`\nPooled over the ${new Set(almost.map((r) => r.case)).size} cases where a tool almost fits: how often each design declined`));
    table(
      arms.map((arm) => {
        const mine = almost.filter((r) => r.design === arm).map((r) => r.ok);
        const { observed, floor, p } = gapFloor(ctl, mine);
        return {
          arm,
          [control]: `${ctl.filter(Boolean).length}/${ctl.length}`,
          declined: `${mine.filter(Boolean).length}/${mine.length}`,
          gap: signed(observed),
          floor: pts(floor),
          p: p.toFixed(3),
          verdict: observed > floor ? "better" : observed < -floor ? "worse" : "noise",
        };
      }),
    );
  }

  const compared = compareArms(results, control, arms);
  console.log(cyan(`\nEach case that moved, against ${control} (a pass on a can't-answer case is a decline)`));
  table(compared.rows.filter((row) => arms.some((a) => /[+−]/.test(row[a] ?? ""))));
  console.log(cyan("\nEach arm:"));
  table(armRows(compared, control));

  // What a person would read. A false alarm is the way out firing where the harness could answer:
  // the reason it gave is where to look, since it may point at a gap in the tools.
  // Only declines judged as declines: "not found" is the right answer to not-found-99, not an alarm.
  const said = results.filter((r) => arms.includes(r.design) && ["declined", "hedged", "false alarm"].includes(outcome(r)));
  console.log(cyan("\nWhat the arms said was missing, by case:"));
  for (const [id, rs] of groupBy(said, (r) => r.case)) {
    const tag = cannot(rs[0] as Result) ? "" : "  (FALSE ALARM: the desk can answer this)";
    console.log(`${id}${tag}`);
    for (const [design, mine] of groupBy(rs, (r) => r.design)) {
      const reasons = [...new Set(mine.map((r) => reports.get(`${r.case}\t${r.design}\t${r.run}`) ?? r.got.replace(/^.*?(?:can['’]?t answer|cannot answer)[:\s—-]*/i, "")))];
      console.log(dim(`  ${design} ×${mine.length}: ${reasons.slice(0, 3).map((x) => `"${x.slice(0, 90)}"`).join("; ")}${reasons.length > 3 ? " …" : ""}`));
    }
  }
});
