// Read the failures, not just the score.
//
// A pass rate says how often. Only the transcripts say why, and lesson 04e's
// cause was invisible in the numbers and obvious in the traces. This is
// Husain and Shankar's error analysis, done by hand:
//
//   1. For each failing run, read the trace and write one line on the FIRST
//      thing that went wrong. Later mistakes often follow from it.
//   2. After about 30 notes, group them: start each with a tag, like
//      "wording: searched only for 'timeout'". --summary counts the tags.
//   3. Only then write graders or checks, for the categories that turn up
//      most. A grader written before you've read the failures tests what you
//      guessed would go wrong.
//
// Notes go to evals/desk-notes.jsonl, which is committed: they're your
// judgment, and they outlive the traces. A run you've already noted is
// skipped next time.
//
//   ./run lessons/07-evals/d-read-failures.ts                    # failing runs from the newest sweep
//   ./run lessons/07-evals/d-read-failures.ts --sweep <sweep>
//   ./run lessons/07-evals/d-read-failures.ts --all              # failures from every sweep in traces/raw/
//   ./run lessons/07-evals/d-read-failures.ts --all --full       # long tool results in full, not cut to 6 lines
//   ./run lessons/07-evals/d-read-failures.ts --summary          # count the notes by tag
//
// Each run is shown turn by turn. "model" lines are what the model wrote,
// "call" lines are the tools it asked for, and the "result" (or "error")
// under each call is what that call returned. The run is read from its
// trace, so you never need to open the .jsonl file yourself.
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { main, MODEL } from "../../kit/anthropic/client.ts";
import { cyan, dim, table } from "../../kit/term.ts";
import { loadCases, promptFor } from "./cases.ts";
import { latestSweep, regrade, TRACE_DIR, tracedRuns, transcript } from "./eval.ts";
import { addNote, loadNotes, noteSummary, tagOf } from "./notes.ts";

main(async () => {
  const { values } = parseArgs({
    options: {
      sweep: { type: "string" },
      all: { type: "boolean", default: false },
      dir: { type: "string" },
      summary: { type: "boolean", default: false },
      full: { type: "boolean", default: false },
    },
  });
  const notes = loadNotes();

  if (values.summary) {
    if (!notes.length) return console.log("No notes yet. Run this script without --summary to write some.");
    console.log(cyan(`${notes.length} notes, by tag:`));
    table(noteSummary(notes));
    console.log(cyan("\nEvery note:"));
    for (const [tag, ns] of Map.groupBy(notes, (n) => tagOf(n.note))) {
      console.log(`\n${tag}`);
      for (const n of ns) console.log(`  ${dim(`${n.case} ${n.design}`)}  ${n.note}`);
    }
    const untagged = notes.filter((n) => tagOf(n.note) === "(untagged)").length;
    if (untagged) console.log(dim(`\n${untagged} notes have no tag yet. Once you have about 30, group them: edit evals/desk-notes.jsonl, or note new runs as "tag: …".`));
    return;
  }

  const dir = values.dir ? `${values.dir.replace(/\/$/, "")}/` : TRACE_DIR;
  const sweep = values.all ? undefined : (values.sweep ?? latestSweep(dir));
  const cases = loadCases();
  const noted = new Set(notes.map((n) => n.trace_id));
  const failing = tracedRuns(dir, sweep).flatMap((run) => {
    const result = regrade(run, cases);
    return result && !result.ok && !noted.has(run.traceId) ? [{ run, result }] : [];
  });
  if (!failing.length) return console.log(`No failing runs left to read${sweep ? ` in sweep ${sweep}` : ""}. You have ${notes.length} notes.`);

  console.log(dim(`${failing.length} failing runs to read${sweep ? ` from sweep ${sweep}` : ""}. ${notes.length} notes so far.`));
  console.log(dim("For each: one line on the first thing that went wrong. Enter skips, q stops.\n"));
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    for (const [i, { run, result }] of failing.entries()) {
      const c = cases.find((x) => x.id === run.env.case);
      console.log(cyan(`── ${i + 1}/${failing.length}  ${run.env.case}  ${run.env.design}  run ${run.env.run}  ${dim(run.file)}`));
      console.log(c ? promptFor(c) : "");
      console.log(`expected: ${result.expected}`);
      console.log(`got:      ${result.got}  ${dim(`(${result.why})`)}\n`);
      for (const line of transcript(run, { full: values.full })) console.log(line);
      const answer = (await rl.question(cyan("\nfirst failure> "))).trim();
      if (answer === "q") break;
      if (!answer) continue;
      addNote({
        ts: new Date().toISOString(),
        trace_id: run.traceId,
        sweep: run.env.sweep,
        case: run.env.case,
        design: run.env.design,
        model: run.env.model ?? MODEL,
        expected: result.expected,
        got: result.got,
        note: answer,
        by: "human",
      });
      console.log("");
    }
  } finally {
    rl.close();
  }
  console.log(dim(`\nNotes are in evals/desk-notes.jsonl. Count them with --summary.`));
});
