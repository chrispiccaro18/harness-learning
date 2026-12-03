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
// Reading runs with someone else, one at a time:
//
//   ./run lessons/07-evals/d-read-failures.ts --all --list                  # every failing run, numbered, with its note
//   ./run lessons/07-evals/d-read-failures.ts --all --show 2                # one run, no prompt
//   ./run lessons/07-evals/d-read-failures.ts --all --note 2 "never tried…" # save a note for run 2
//
// The numbers stay the same as you add notes, as long as the same traces are there.
//
// Each run is shown turn by turn. "model" lines are what the model wrote,
// "call" lines are the tools it asked for, and the "result" (or "error")
// under each call is what that call returned. The run is read from its
// trace, so you never need to open the .jsonl file yourself.
import { createHash } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { main, MODEL } from "../../kit/anthropic/client.ts";
import { cyan, dim, table } from "../../kit/term.ts";
import { loadAllCases, promptFor } from "./cases.ts";
import { TRACE_DIR } from "./eval.ts";
import { addNote, loadNotes, noteSummary, tagOf } from "./notes.ts";
import { latestSweep, regrade, tracedRuns, transcript } from "./traced.ts";

main(async () => {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      sweep: { type: "string" },
      all: { type: "boolean", default: false },
      dir: { type: "string" },
      summary: { type: "boolean", default: false },
      full: { type: "boolean", default: false },
      list: { type: "boolean", default: false },
      show: { type: "string" },
      note: { type: "string" },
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
  const cases = loadAllCases();
  const noteFor = new Map(notes.map((n) => [n.trace_id, n]));
  // Every failing run, noted or not, so each keeps its number while you work.
  const failing = tracedRuns(dir, sweep).flatMap((run) => {
    const result = regrade(run, cases);
    return result && !result.ok ? [{ run, result }] : [];
  });
  const from = sweep ? ` from sweep ${sweep}` : "";
  if (!failing.length) return console.log(`No failing runs${from}.`);

  // Which runs were sent exactly the same thing. A run's first request is
  // its whole input (the system prompt, the tools, the question), so two runs
  // with the same first request differ only in what the model chose after.
  const inputOf = failing.map(({ run }) => createHash("sha1").update(JSON.stringify(run.records[0]?.request ?? {})).digest("hex"));
  const letters = new Map<string, string>();
  for (const key of inputOf) if (!letters.has(key)) letters.set(key, String.fromCharCode(65 + letters.size));
  const sameInput = (i: number) => inputOf.flatMap((key, j) => (key === inputOf[i] ? [j + 1] : []));

  const show = (i: number) => {
    const { run, result } = failing[i] as (typeof failing)[number];
    const c = cases.find((x) => x.id === run.env.case);
    const same = sameInput(i);
    console.log(cyan(`── ${i + 1}/${failing.length}  ${run.env.case}  ${run.env.design}  run ${run.env.run} of sweep "${run.env.sweep.replace(/^.*Z-/, "")}"  ${dim(run.file)}`));
    console.log(
      dim(
        `input ${letters.get(inputOf[i] as string)}: ` +
          (same.length > 1
            ? `the exact request runs ${ranges(same)} got. Anything different between them is the model's own choice.`
            : "no other failing run here got this request."),
      ),
    );
    console.log(c ? promptFor(c) : "");
    console.log(`expected: ${result.expected}`);
    console.log(`got:      ${result.got}  ${dim(`(${result.why})`)}\n`);
    for (const line of transcript(run, { full: values.full })) console.log(line);
    const note = noteFor.get(run.traceId);
    if (note) console.log(cyan(`\nnoted: ${note.note}`));
  };
  const save = (i: number, text: string) => {
    const { run, result } = failing[i] as (typeof failing)[number];
    addNote({
      ts: new Date().toISOString(),
      trace_id: run.traceId,
      sweep: run.env.sweep,
      case: run.env.case,
      design: run.env.design,
      model: run.env.model ?? MODEL,
      expected: result.expected,
      got: result.got,
      note: text,
      by: "human",
    });
    noteFor.set(run.traceId, { note: text } as (typeof notes)[number]);
  };
  const pick = (n: string | undefined) => {
    const i = Number(n) - 1;
    if (!Number.isInteger(i) || i < 0 || i >= failing.length) throw new Error(`pick a run from 1 to ${failing.length}`);
    return i;
  };

  // One run at a time, without the prompt: for reading a run with someone else.
  if (values.list) {
    table(
      failing.map(({ run, result }, i) => ({
        n: i + 1,
        input: letters.get(inputOf[i] as string) ?? "",
        sweep: run.env.sweep.replace(/^.*Z-/, ""),
        case: run.env.case,
        design: run.env.design,
        run: run.env.run,
        why: result.why ?? "",
        note: noteFor.get(run.traceId)?.note ?? "",
      })),
    );
    return;
  }
  if (values.show) return show(pick(values.show));
  if (values.note) {
    const i = pick(values.note);
    const text = positionals.join(" ").trim();
    if (!text) throw new Error('give the note after the number: --note 3 "never searched times out"');
    const already = noteFor.get(failing[i]?.run.traceId ?? "");
    if (already) throw new Error(`run ${i + 1} already has a note: "${already.note}". Edit evals/desk-notes.jsonl to change it.`);
    save(i, text);
    return console.log(`Noted run ${i + 1}: ${text}`);
  }

  // The usual way: every run without a note, one after another.
  const pending = failing.flatMap((f, i) => (noteFor.has(f.run.traceId) ? [] : [i]));
  if (!pending.length) return console.log(`Every failing run${from} has a note (${notes.length} in all). Count them with --summary.`);
  console.log(dim(`${pending.length} of ${failing.length} failing runs to read${from}. ${notes.length} notes so far.`));
  console.log(dim("For each: one line on the first thing that went wrong. Enter skips, q stops.\n"));
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    for (const i of pending) {
      show(i);
      const answer = (await rl.question(cyan("\nfirst failure> "))).trim();
      if (answer === "q") break;
      if (answer) save(i, answer);
      console.log("");
    }
  } finally {
    rl.close();
  }
  console.log(dim(`\nNotes are in evals/desk-notes.jsonl. Count them with --summary.`));
});

/** 1, 2, 3, 5, 7, 8 → "1–3, 5, 7–8". */
function ranges(ns: number[]): string {
  const out: string[] = [];
  for (let i = 0; i < ns.length; i++) {
    const start = ns[i] as number;
    while (i + 1 < ns.length && ns[i + 1] === (ns[i] as number) + 1) i++;
    out.push(start === ns[i] ? `${start}` : `${start}–${ns[i]}`);
  }
  return out.join(", ");
}
