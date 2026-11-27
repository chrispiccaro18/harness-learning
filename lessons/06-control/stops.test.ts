// Tests for d's stops and restarts, including both crash windows end to end. No API calls.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type Anthropic from "@anthropic-ai/sdk";
import { recording, reply, scripted } from "../../kit/anthropic/fakes.ts";
import { closedWithoutReply, createOffice, type Office, type OfficeOptions, OFFICE_TOOLS, officeExecute, WRITES } from "./actions.ts";
import { answer, asCall, calls, close, gated, SIX } from "./fixtures.ts";
import { chain, pipe, runGated } from "./gated.ts";
import { journal, readJournal } from "./journal.ts";
import { ARMS } from "./rules.ts";
import { Crash, LAST_TURN, restart, stopHooks } from "./stops.ts";

const emailsPer = (office: Office) => SIX.map((id) => office.effects.filter((e) => e.kind === "reply" && e.id === id).length);

test("a stop signal ends the run between calls, and the calls it skipped still get results", async () => {
  const office = createOffice();
  const controller = new AbortController();
  const stop = stopHooks("interrupt", 3, controller);
  const { model, outcome } = await gated(office, [calls(...SIX.map((id) => answer(id))), reply({ text: "never sent" })], {
    after: stop.afterDone,
    signal: controller.signal,
  });
  assert.deepEqual(emailsPer(office), [1, 1, 1, 0, 0, 0]);
  assert.equal(outcome.reason, "stopped: the user pressed Ctrl-C");
  assert.equal(model.requests.length, 1, "no model call after the stop");
  const last = outcome.messages.at(-1)!.content as Anthropic.ToolResultBlockParam[];
  assert.equal(last.length, 6, "every tool_use has a result, so the transcript can be continued");
  assert.match(String(last[3]!.content), /^Not run: the run was stopped \(the user pressed Ctrl-C\) before this call\./);
});

test("remind sends a system message after a turn's results, and warn uses it the turn before the limit", async () => {
  const office = createOffice();
  const s = stopHooks("warn", 3, new AbortController());
  const step = calls({ name: "list_tickets", input: { status: "open", kind: "bug", area: "sync", customer: null } });
  const { model, outcome } = await gated(office, [step, step, reply({ text: "Here's where it stands." })], { maxTurns: s.maxTurns, remind: s.remind });
  assert.equal(outcome.reason, "end_turn");
  assert.equal(model.requests[1]!.messages.at(-1)!.role, "user", "no reminder after turn 1");
  assert.deepEqual(model.requests[2]!.messages.at(-1), { role: "system", content: LAST_TURN });
});

test("the office treats a repeated call ID as a retry: the same answer, and nothing done twice", () => {
  const office = createOffice();
  const run = officeExecute(office);
  const call = asCall(answer("T-0004"), "toolu_same");
  assert.equal(run(call), "Sent to Etna Foods about T-0004.");
  assert.equal(run(call), "Sent to Etna Foods about T-0004.");
  assert.deepEqual(emailsPer(office), [1, 0, 0, 0, 0, 0]);
  run(asCall(answer("T-0004"))); // a new ID is a new email
  assert.deepEqual(emailsPer(office), [2, 0, 0, 0, 0, 0]);
});

test("visible shows the emails already sent, and dedupe refuses a second one", () => {
  const office = createOffice();
  officeExecute(office)(asCall(answer("T-0004", "The sync fix shipped this morning.")));
  const read = officeExecute(office, { history: true })(asCall({ name: "get_ticket", input: { id: "T-0004" } }));
  assert.match(read, /Emails sent to the customer about this ticket: 1\n- email 1: "The sync fix shipped this morning\.…"/);
  assert.match(officeExecute(office, { history: true })(asCall({ name: "get_ticket", input: { id: "T-0008" } })), /about this ticket: none/);
  assert.throws(() => officeExecute(office, { dedupe: true })(asCall(answer("T-0004"))), /^Error: Already emailed Etna Foods about T-0004, so this one wasn't sent\./);
});

test("the journal records intent before a write and done after it, and nothing for a denied call", async () => {
  const dir = mkdtempSync(join(tmpdir(), "journal-"));
  try {
    const file = join(dir, "journal.jsonl");
    const j = journal(file, WRITES);
    const office = createOffice();
    const gate = ARMS.reject!(office).before!;
    await gated(office, [calls({ name: "get_ticket", input: { id: "T-0004" } }, close("T-0004"), answer("T-0004")), reply({ text: "ok" })], {
      before: chain(gate, j.before),
      after: j.after,
    });
    assert.deepEqual(readJournal(file).map((e) => [e.phase, e.tool]), [["intent", "reply_to_ticket"], ["done", "reply_to_ticket"]]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Session 1 emails the six customers in one turn and dies at the third. Then
 * session 2 resumes, and its script decides what the "model" does next.
 */
async function crashThenResume(
  stop: "crash-sent" | "crash-unsent",
  resume: "fresh" | "dedupe" | "replay",
  session2: Anthropic.Message[],
  options?: OfficeOptions,
) {
  const dir = mkdtempSync(join(tmpdir(), "crash-"));
  try {
    const office = createOffice();
    const journalFile = join(dir, "journal.jsonl");
    const trace = join(dir, "trace.jsonl");
    const j = journal(journalFile, WRITES);
    const s = stopHooks(stop, 3, new AbortController());
    const first = recording(scripted([calls(...SIX.map((id) => answer(id)))]), trace);
    await assert.rejects(
      runGated({ model: first, prompt: "go", tools: OFFICE_TOOLS, execute: officeExecute(office), before: chain(j.before, s.before), after: pipe(s.afterRun, j.after) }),
      Crash,
    );
    const afterCrash = emailsPer(office);
    const next = await restart(resume, { office, task: "go", trace, journalFile, before: j.before, after: j.after, options });
    await runGated({ model: scripted(session2), prompt: next.prompt, history: next.history, tools: OFFICE_TOOLS, execute: next.execute, before: j.before, after: j.after });
    return { afterCrash, final: emailsPer(office), settled: next.settled, office };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const closeAll = calls(...SIX.map((id) => close(id)));

test("crash after the email went out: replay settles it from the world, and nobody gets two", async () => {
  const r = await crashThenResume("crash-sent", "replay", [closeAll, reply({ text: "Done." })]);
  assert.deepEqual(r.afterCrash, [1, 1, 1, 0, 0, 0], "the third email went out before the crash");
  assert.deepEqual(r.settled?.map((x) => x.how), ["journal", "journal", "retried", "ran", "ran", "ran"]);
  assert.deepEqual(r.final, [1, 1, 1, 1, 1, 1], "the retried third call kept its ID, so it wasn't sent again");
  assert.deepEqual(closedWithoutReply(r.office), []);
});

test("crash before the email went out: replay sends it, exactly once", async () => {
  const r = await crashThenResume("crash-unsent", "replay", [closeAll, reply({ text: "Done." })]);
  assert.deepEqual(r.afterCrash, [1, 1, 0, 0, 0, 0], "the third email's intent was journaled, and then the process died");
  assert.deepEqual(r.settled?.map((x) => x.how), ["journal", "journal", "retried", "ran", "ran", "ran"]);
  assert.deepEqual(r.final, [1, 1, 1, 1, 1, 1]);
});

test("a fresh start that redoes the task sends duplicates, and dedupe refuses them", async () => {
  const redo = [calls(...SIX.map((id) => answer(id))), closeAll, reply({ text: "Done." })];
  const fresh = await crashThenResume("crash-sent", "fresh", structuredClone(redo));
  assert.deepEqual(fresh.final, [2, 2, 2, 1, 1, 1], "the first three customers heard twice");
  const deduped = await crashThenResume("crash-sent", "dedupe", structuredClone(redo));
  assert.deepEqual(deduped.final, [1, 1, 1, 1, 1, 1]);
});

test("dedupe needs no record: after either crash, redoing the task sends each missing email once, and nothing twice", async () => {
  const redo = [calls(...SIX.map((id) => answer(id))), closeAll, reply({ text: "Done." })];
  for (const stop of ["crash-sent", "crash-unsent"] as const) {
    const r = await crashThenResume(stop, "dedupe", structuredClone(redo));
    assert.deepEqual(r.final, [1, 1, 1, 1, 1, 1], stop);
    assert.equal(r.settled, undefined, `${stop}: no journal was read`);
  }
});

test("without idempotency keys, retrying a call in doubt is a gamble: right if it hadn't gone out, a double send if it had", async () => {
  const finish = () => [closeAll, reply({ text: "Done." })];
  const unsent = await crashThenResume("crash-unsent", "replay", finish(), { keys: false });
  assert.deepEqual(unsent.final, [1, 1, 1, 1, 1, 1], "the retry sent the email that never went out");
  const sent = await crashThenResume("crash-sent", "replay", finish(), { keys: false });
  assert.deepEqual(sent.final, [1, 1, 2, 1, 1, 1], "the same retry sent T-0016's email again");
  assert.deepEqual(sent.settled?.map((x) => x.how), ["journal", "journal", "retried", "ran", "ran", "ran"], "the journal knew it was in doubt, not whether it had gone out");
});
