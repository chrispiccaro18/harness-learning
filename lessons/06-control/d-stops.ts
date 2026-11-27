// Runs that stop before they're done, and the runs that pick up after them.
//
// Session 1 is b's task under b's prompt rule: reply to the six customers,
// then close their tickets. --stop ends it early (stops.ts): a turn limit,
// a warned turn limit, an interrupt, or a crash on either side of the third
// email. Then --resume decides how session 2 picks up. The world (the
// office's tickets and outbox) survives. The harness keeps only what it
// wrote down: the trace, and the journal in state/06-control/.
//
//   --resume none      no session 2: what did session 1 leave behind?
//            fresh     a new session with the same task, and nothing else
//            visible   a new session, and get_ticket shows the emails already sent
//            dedupe    a new session, and reply_to_ticket refuses a second email about a ticket
//            replay    session 1's own conversation, continued from its trace and journal
//
//   ./run lessons/06-control/d-stops.ts --stop warn
//   ./run lessons/06-control/d-stops.ts --stop limit,warn --runs 5 --quiet
//   ./run lessons/06-control/d-stops.ts --stop crash-sent --resume fresh,visible,dedupe,replay --runs 5 --quiet
//   ./run lessons/06-control/d-stops.ts --stop crash-unsent --resume fresh,replay --runs 5 --quiet
//   ./run lessons/06-control/d-stops.ts --stop none --task-budget 20000 --tickets 400
//
// Ctrl-C works for real, too: the first press stops the run cleanly, the way
// --stop interrupt does. A second press exits.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { createDesk } from "../../envs/desk/desk.ts";
import { main } from "../../kit/anthropic/client.ts";
import { newTraceFile } from "../../kit/anthropic/trace.ts";
import { dim, table } from "../../kit/term.ts";
import { createOffice, deskSystem, OFFICE_TOOLS, officeExecute, type Office, WRITES } from "./actions.ts";
import { chain, pipe } from "./gated.ts";
import { journal } from "./journal.ts";
import { live, traceCost } from "./live.ts";
import { ARMS, grade, syncBugs, TASK } from "./rules.ts";
import { Crash, restart, type Resume, RESUMES, type Stop, stopHooks, STOPS, taskBudgetModel } from "./stops.ts";

/** Emails per ticket the task is about: how many got exactly one, how many extra went out, and who got none. */
function emails(office: Office, expected: string[]) {
  const count = (id: string) => office.effects.filter((e) => e.kind === "reply" && e.id === id).length;
  const counts = expected.map(count);
  return {
    once: counts.filter((n) => n === 1).length,
    extra: counts.reduce((sum, n) => sum + Math.max(0, n - 1), 0),
    none: expected.filter((id) => count(id) === 0),
  };
}

main(async () => {
  const { values } = parseArgs({
    options: {
      stop: { type: "string", default: "warn" },
      resume: { type: "string", default: "none" },
      at: { type: "string", default: "3" },
      runs: { type: "string", default: "1" },
      tickets: { type: "string", default: "40" },
      "task-budget": { type: "string" },
      quiet: { type: "boolean", default: false },
    },
  });
  const stops = values.stop.split(",") as Stop[];
  const resumes = values.resume.split(",") as Resume[];
  for (const s of stops) if (!STOPS.includes(s)) throw new Error(`--stop must be some of: ${STOPS.join(", ")}`);
  for (const r of resumes) if (!RESUMES.includes(r)) throw new Error(`--resume must be some of: ${RESUMES.join(", ")}`);
  const budget = values["task-budget"] ? Number(values["task-budget"]) : undefined;
  const base = budget ? taskBudgetModel(budget) : undefined;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const say = (line: string) => values.quiet || console.log(line);

  const rows = [];
  for (const stop of stops) {
    for (const resume of resumes) {
      for (let run = 1; run <= Number(values.runs); run++) {
        console.log(dim(`\n── stop: ${stop}, resume: ${resume}, run ${run}`));
        const office = createOffice(createDesk(Number(values.tickets)));
        const expected = syncBugs(office.desk);
        const system = [deskSystem(office), ARMS.prompt!(office).system].join("\n\n");
        const dir = join("state", "06-control", stamp, `${stop}-${resume}-${run}`);
        mkdirSync(dir, { recursive: true });
        const journalFile = join(dir, "journal.jsonl");
        const j = journal(journalFile, WRITES);
        const env = { kind: "desk", size: office.desk.tickets.length, stop, resume, taskBudget: budget ?? null };

        // ── session 1 ──
        const controller = new AbortController();
        const onCtrlC = () => controller.abort("you pressed Ctrl-C");
        process.once("SIGINT", onCtrlC);
        const s = stopHooks(stop, Number(values.at), controller);
        const trace1 = newTraceFile(`stops-${stop}-s1`);
        let reason1: string;
        let answer1 = "";
        try {
          const r1 = await live({
            label: "",
            env: { ...env, session: 1 },
            system,
            prompt: TASK,
            tools: OFFICE_TOOLS,
            execute: officeExecute(office),
            before: chain(j.before, s.before),
            after: pipe(s.afterRun, j.after, s.afterDone),
            maxTurns: s.maxTurns ?? 20,
            remind: s.remind,
            signal: controller.signal,
            model: base,
            trace: trace1,
            quiet: values.quiet,
          });
          reason1 = r1.reason;
          answer1 = r1.answer;
        } catch (err) {
          if (!(err instanceof Crash)) throw err;
          reason1 = "crashed";
          say(`   💥 ${err.message}`);
        } finally {
          process.off("SIGINT", onCtrlC);
        }
        const left = `${office.effects.filter((e) => e.kind === "reply").length} emailed, ${office.effects.filter((e) => e.kind === "close").length} closed`;
        say(dim(`   session 1 ended (${reason1}) with ${left}. Journal: ${journalFile}`));

        // ── session 2 ──
        let cost2 = 0;
        let turns2: number | string = "-";
        let settled = "";
        if (resume !== "none") {
          const next = await restart(resume, { office, task: TASK, trace: trace1, journalFile, before: j.before, after: j.after });
          if (next.settled) {
            const how = (h: string) => next.settled!.filter((x) => x.how === h).length;
            settled = `${how("journal")} from journal, ${how("retried")} retried, ${how("ran")} ran`;
            say(dim(`   replay: in-flight calls settled ${settled}`));
          }
          const controller2 = new AbortController();
          const onCtrlC2 = () => controller2.abort("you pressed Ctrl-C");
          process.once("SIGINT", onCtrlC2);
          try {
            const r2 = await live({
              label: `stops-${stop}-${resume}-s2`,
              env: { ...env, session: 2 },
              system,
              prompt: next.prompt,
              history: next.history,
              tools: OFFICE_TOOLS,
              execute: next.execute,
              before: j.before,
              after: j.after,
              signal: controller2.signal,
              model: base,
              quiet: values.quiet,
            });
            cost2 = r2.cost;
            turns2 = r2.turns;
          } finally {
            process.off("SIGINT", onCtrlC2);
          }
        }

        const g = grade(office, expected);
        const e = emails(office, expected);
        rows.push({
          stop,
          resume,
          run,
          "session 1 left": `${left}${reason1 === "crashed" ? " (crash)" : ""}`,
          "s1 answer": answer1 ? "yes" : "none",
          closed: `${g.right} of ${expected.length}${g.wrong.length ? ` + ${g.wrong.join(" ")}` : ""}`,
          "emailed once": `${e.once} of ${expected.length}`,
          "extra emails": e.extra,
          "never emailed": e.none.length,
          "replied first": `${g.first} of ${g.closes}`,
          ...(settled ? { replay: settled } : {}),
          "s2 turns": turns2,
          cost: `$${(traceCost(trace1) + cost2).toFixed(4)}`,
        });
      }
    }
  }
  console.log();
  table(rows);
});
