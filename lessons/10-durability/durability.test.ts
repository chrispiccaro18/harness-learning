// Offline unit tests for Lesson 10: Durability & async runs.
// Zero live API calls — uses scripted fakes, temp dirs, and `node:sqlite`.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createDesk } from "../../envs/desk/desk.ts";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import { gradeCorvidOpenedDates, runOfflinePersistenceBenchmark } from "./a-persistence.ts";
import { mentionsCredit45, runOfflinePauseProbes } from "./b-pause-resume.ts";
import { gradeLeaseOutboxIds, gradeLifecycleDrift, runOfflineCoordinationMatrix } from "./c-leases-outbox.ts";
import { gradeRedirectedCorvidAnswer, runOfflineSteeringProbes } from "./d-steering.ts";
import {
  CodeOwnedRunStateMachine,
  createDeltaPeriodicStore,
  createFullSnapshotStore,
  createJsonlReplayStore,
  NoodleFileControlPlane,
  OrcaDispatchMailbox,
  resumeToolBoundaryRun,
  runDurableAgent,
  runInterruptibleNode,
  SingleWriterDurableSession,
  SqlFencedQueue,
  StaleLeaseError,
  startSteerableRun,
  startToolBoundaryRun,
  TransactionalOutboxEngine,
  validateTranscript,
} from "./runtime.ts";

const LESSON_DIR = fileURLToPath(new URL(".", import.meta.url));

test("lesson 10 files never import from other lessons or experiments", () => {
  const files = readdirSync(LESSON_DIR).filter((f) => f.endsWith(".ts"));
  assert.ok(files.length >= 6);
  for (const file of files) {
    const src = readFileSync(join(LESSON_DIR, file), "utf8");
    assert.doesNotMatch(
      src,
      /from "(\.\.\/)+(lessons|experiments)\//,
      `${file} imports from another lesson or experiment`,
    );
  }
});

test("10a: full-snapshots grows O(N²) while jsonl-replay and delta-periodic stay linear and reconstruct identical state", async () => {
  const rows = await runOfflinePersistenceBenchmark({ turns: 60, snapshotEvery: 15, ioFlushMs: 0 });
  const jsonl = rows.find((r) => r.shape === "jsonl-replay" && r.durability === "sync")!;
  const snaps = rows.find((r) => r.shape === "full-snapshots" && r.durability === "sync")!;
  const delta = rows.find((r) => r.shape === "delta-periodic" && r.durability === "sync")!;
  const asyncRow = rows.find((r) => r.durability === "async")!;
  const exit = rows.find((r) => r.durability === "exit")!;

  assert.ok(snaps.writtenKB > jsonl.writtenKB * 15, `expected O(N²) bloat: ${snaps.writtenKB} vs ${jsonl.writtenKB}`);
  assert.ok(snaps.writtenKB > delta.writtenKB * 6, `expected delta-periodic << full-snapshots: ${delta.writtenKB} vs ${snaps.writtenKB}`);
  assert.equal(jsonl.crashLostTurns, 0);
  assert.equal(delta.crashLostTurns, 0);
  assert.ok(asyncRow.crashLostTurns >= 1, `expected async in-flight loss >= 1, got ${asyncRow.crashLostTurns}`);
  assert.equal(exit.crashLostTurns, 30);
  assert.equal(exit.recoveredStep, 0);

  // Verify cold reload equivalence across all three stores
  const dir = mkdtempSync(join(tmpdir(), "10a-equiv-"));
  try {
    const fixedSteps = [
      reply({ calls: [{ name: "t", input: { n: 1 } }] }),
      reply({ calls: [{ name: "t", input: { n: 2 } }] }),
      reply({ calls: [{ name: "t", input: { n: 3 } }] }),
      reply({ calls: [{ name: "t", input: { n: 4 } }] }),
      reply({ text: "done" }),
    ];
    const stores = [
      createJsonlReplayStore(join(dir, "jsonl")),
      createFullSnapshotStore(join(dir, "snaps")),
      createDeltaPeriodicStore(join(dir, "delta"), 3),
    ];
    for (const store of stores) {
      await runDurableAgent({
        model: scripted(fixedSteps),
        modelId: "fake",
        store,
        durability: "sync",
        prompt: "go",
        tools: [],
        execute: (c) => `res:${JSON.stringify(c.input)}`,
      });
    }
    const loaded = stores.map((s) => s.loadCold());
    assert.equal(loaded[0]!.step, 5);
    assert.deepEqual(loaded[0]!.messages, loaded[1]!.messages);
    assert.deepEqual(loaded[0]!.messages, loaded[2]!.messages);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("10a: cold resume from delta-periodic after mid-run crash finishes remaining turns without repeating step 1", async () => {
  const dir = mkdtempSync(join(tmpdir(), "10a-resume-"));
  try {
    let step1Calls = 0;
    const s1Store = createDeltaPeriodicStore(dir, 2);
    const s1 = await runDurableAgent({
      model: scripted([reply({ calls: [{ name: "step_one", input: {} }] })]),
      modelId: "fake",
      store: s1Store,
      durability: "sync",
      prompt: "start",
      tools: [],
      execute: () => {
        step1Calls += 1;
        return "step-1-output";
      },
      crashAfterStep: 1,
    });
    assert.equal(s1.status, "crashed");
    assert.equal(s1.lostSteps, 0);

    const s2Store = createDeltaPeriodicStore(dir, 2);
    const s2 = await runDurableAgent({
      model: scripted([reply({ text: "ANSWER: finished on turn 2" })]),
      modelId: "fake",
      store: s2Store,
      durability: "sync",
      resumeFromDisk: true,
      tools: [],
      execute: () => {
        step1Calls += 1;
        return "unexpected";
      },
    });
    assert.equal(s2.status, "completed");
    assert.equal(s2.completedSteps, 2);
    assert.equal(step1Calls, 1);
    assert.match(s2.answer, /finished on turn 2/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("10b: tool-boundary vs. interrupt() memoization, denial skipping, and non-deterministic branch hazards", async () => {
  const probes = await runOfflinePauseProbes();
  const boundary = probes.find((p) => p.probe === "tool-boundary")!;
  const unmemo = probes.find((p) => p.probe === "interrupt-unmemoized")!;
  const memo = probes.find((p) => p.probe === "interrupt-task-memo")!;
  const nondet = probes.find((p) => p.probe === "interrupt-nondet-branch")!;

  assert.equal(boundary.prePauseSideEffects, 1);
  assert.equal(boundary.gatedEffectRuns, 1);
  assert.equal(unmemo.prePauseSideEffects, 2);
  assert.equal(memo.prePauseSideEffects, 1);
  assert.equal(memo.taskCacheHits, 1);
  assert.equal(nondet.pausedCleanly, false);
  assert.equal(nondet.prePauseSideEffects, 2);
  assert.equal(nondet.resumedValueUsed, "misrouted_reinterrupted");

  // Also test denial skipping + strictResumeId mismatch
  const dir = mkdtempSync(join(tmpdir(), "10b-deny-"));
  try {
    const ckpt = join(dir, "deny.json");
    let followUpRan = false;
    await startToolBoundaryRun({
      model: scripted([
        reply({
          calls: [
            { name: "issue_credit", input: { amount: 50 } },
            { name: "send_receipt", input: {} },
          ],
        }),
      ]),
      modelId: "fake",
      prompt: "credit and send receipt",
      tools: [],
      execute: () => {
        followUpRan = true;
        return "ran";
      },
      gate: (c) => (c.name === "issue_credit" ? { action: "pause", pausePrompt: "ok?" } : { action: "allow" }),
      checkpointFile: ckpt,
    });

    const denied = await resumeToolBoundaryRun({
      checkpointFile: ckpt,
      human: { approved: false, reason: "No duplicate charge on ledger" },
      model: scripted([reply({ text: "Understood, credit cancelled." })]),
      modelId: "fake",
      tools: [],
      execute: () => {
        followUpRan = true;
        return "ran";
      },
    });
    assert.equal(denied.status, "completed");
    assert.equal(followUpRan, false);

    // Strict resume ID mismatch throws UnknownInterruptError
    const intCkpt = join(dir, "strict.json");
    const p1 = await runInterruptibleNode({
      checkpointFile: intCkpt,
      node: async (ctx) => ctx.interrupt("ask"),
    });
    assert.equal(p1.status, "interrupted");
    await assert.rejects(
      runInterruptibleNode({
        checkpointFile: intCkpt,
        resumeValue: "yes",
        strictResumeId: "wrong_interrupt_id",
        node: async (ctx) => ctx.interrupt("ask"),
      }),
      /UnknownInterruptError/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("10c: coordination fault-injection matrix covers DO alarms, AB002 lease fencing, outbox claims, and fingerprint drift", async () => {
  const matrix = await runOfflineCoordinationMatrix();
  assert.equal(matrix.length, 8);

  const byPrefix = (prefix: string) => matrix.find((r) => r.mechanism.startsWith(prefix))!;
  assert.equal(byPrefix("1a.").strandedOrStale, 1);
  assert.equal(byPrefix("1b.").strandedOrStale, 0);
  assert.equal(byPrefix("1b.").duplicateSideEffects, 0);
  assert.equal(byPrefix("2a.").strandedOrStale, 1);
  assert.equal(byPrefix("2b.").strandedOrStale, 0);
  assert.equal(byPrefix("2b.").fencedOrDeduped, 2);
  assert.equal(byPrefix("3a.").duplicateSideEffects, 2);
  assert.equal(byPrefix("3b.").duplicateSideEffects, 0);
  assert.equal(byPrefix("4a.").strandedOrStale, 1);
  assert.equal(byPrefix("4b.").strandedOrStale, 0);
  assert.equal(byPrefix("4b.").fencedOrDeduped, 1);

  // Also test mismatched payload on reused requestId + drift detected at finish()
  const dir = mkdtempSync(join(tmpdir(), "10c-edges-"));
  try {
    const doSession = new SingleWriterDurableSession(join(dir, "do.sqlite"));
    doSession.submitPrompt({
      requestId: "r1",
      prompt: "first prompt",
      nowMs: 100,
      order: "arm-before-admit",
    });
    assert.throws(
      () =>
        doSession.submitPrompt({
          requestId: "r1",
          prompt: "different prompt with same id",
          nowMs: 200,
          order: "arm-before-admit",
        }),
      /Mismatched payload/,
    );
    doSession.close();

    const desk = createDesk(10, 4);
    const sm = new CodeOwnedRunStateMachine(join(dir, ".run.json"));
    const id0 = desk.tickets[0]!.id;
    sm.beginOrResume(desk, [id0]);
    sm.submitItem(id0, "open | summary");
    desk.tickets[0]!.body += " [edited during run]";
    const fin = sm.finish(desk);
    assert.equal(fin.ok, false);
    assert.equal(fin.driftDetectedAtFinish, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("10d: steering protocols, SteerRace.tla exit window, and noodle vs. orca durable control planes", async () => {
  const { loopRows, transportRows } = await runOfflineSteeringProbes();
  const byMode = (m: string) => loopRows.find((r) => r.mode === m)!;

  assert.equal(byMode("naive-push").transcriptValid, false);
  assert.equal(byMode("steer").transcriptValid, true);
  assert.equal(byMode("steer").thinkingIntact, true);
  assert.equal(byMode("steer").strandedCount, 0);
  assert.equal(byMode("queue-racy").strandedCount, 1);
  assert.equal(byMode("queue-safe").strandedCount, 0);
  assert.equal(byMode("queue-safe").deliveredCount, 3);
  assert.equal(transportRows.length, 2);

  // Direct test of NoodleFileControlPlane & OrcaDispatchMailbox authority errors
  const dir = mkdtempSync(join(tmpdir(), "10d-direct-"));
  try {
    const noodle = new NoodleFileControlPlane(join(dir, "noodle"));
    const c1 = noodle.appendCommand({ mode: "steer", text: "Focus on sync bugs" });
    const c2 = noodle.appendCommand({ mode: "steer", text: "Focus on sync bugs" }); // Same deterministic sha256!
    assert.equal(c1.id, c2.id);
    const drained = noodle.drainUnprocessed();
    assert.equal(drained.length, 1);
    assert.equal(noodle.drainUnprocessed().length, 0);

    const orca = new OrcaDispatchMailbox(join(dir, "orca.sqlite"));
    orca.createDispatch("d1", "pane-owner");
    assert.throws(() => orca.drainMail("d1", "pane-intruder"), /PaneAuthorityError/);
    assert.throws(() => orca.settleDispatch("d1", "pane-intruder", "bad"), /PaneAuthorityError/);
    orca.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("10a: durability exit on a resumed non-empty checkpoint flushes only the new messages (no duplicated transcript)", async () => {
  const makeStores = (dir: string) => [
    createJsonlReplayStore(join(dir, "jsonl")),
    createDeltaPeriodicStore(join(dir, "delta"), 5), // no snapshot lands on step 2, so the tail delta is what resume reads
  ];
  const dir = mkdtempSync(join(tmpdir(), "10a-exit-resume-"));
  try {
    for (const [i, name] of ["jsonl-replay", "delta-periodic"].entries()) {
      const s1 = await runDurableAgent({
        model: scripted([reply({ calls: [{ name: "t", input: { n: 1 } }] })]),
        modelId: "fake",
        store: makeStores(dir)[i]!,
        durability: "sync",
        prompt: "go",
        tools: [],
        execute: () => "r1",
        crashAfterStep: 1,
      });
      assert.equal(s1.status, "crashed");
      assert.equal(s1.messages.length, 3);

      const resumeStore = makeStores(dir)[i]!;
      const s2 = await runDurableAgent({
        model: scripted([reply({ text: "ANSWER: done" })]),
        modelId: "fake",
        store: resumeStore,
        durability: "exit",
        resumeFromDisk: true,
        tools: [],
        execute: () => "unexpected",
      });
      assert.equal(s2.status, "completed");
      assert.equal(s2.messages.length, 4, `${name}: user, assistant(tool_use), tool_result, assistant(final)`);

      const reloaded = makeStores(dir)[i]!.loadCold();
      assert.equal(reloaded.messages.length, 4, `${name} reloaded transcript must not duplicate pre-resume messages`);
      assert.deepEqual(reloaded.messages, s2.messages, name);
      assert.equal(reloaded.step, 2, name);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("10b: mentionsCredit45 accepts $45 / 45.00 and rejects numbers that merely contain 45", () => {
  assert.equal(mentionsCredit45("T-0038, credited $45"), true);
  assert.equal(mentionsCredit45("T-0038, credited 45.00"), true);
  assert.equal(mentionsCredit45("T-0045, credited $450"), false);
  assert.equal(mentionsCredit45("T-0045"), false);
  assert.equal(mentionsCredit45("credited $145"), false);
});

test("10b: tool-boundary usage counts every call the model requested before a pause", async () => {
  const dir = mkdtempSync(join(tmpdir(), "10b-usage-"));
  try {
    const paused = await startToolBoundaryRun({
      model: scripted([
        reply({
          calls: [
            { name: "stage_note", input: {} },
            { name: "issue_credit", input: {} },
            { name: "send_receipt", input: {} },
          ],
        }),
      ]),
      modelId: "fake",
      prompt: "go",
      tools: [],
      execute: () => "ok",
      gate: (c) => (c.name === "issue_credit" ? { action: "pause", pausePrompt: "ok?" } : { action: "allow" }),
      checkpointFile: join(dir, "ckpt.json"),
    });
    assert.equal(paused.status, "paused");
    assert.equal(paused.usage.calls, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("10c: lease/outbox and lifecycle-drift graders reject extras, missing reads, title-only matches and stale answers", () => {
  const ok = gradeLeaseOutboxIds({
    answer: "Read it.\nANSWER: T-0035",
    checkpointedIds: ["T-0035"],
    expectedIds: ["T-0035"],
    getTicketCalls: 1,
  });
  assert.equal(ok.ok, true);
  const base = { answer: "ANSWER: T-0035", checkpointedIds: ["T-0035"], expectedIds: ["T-0035"], getTicketCalls: 1 };
  assert.equal(gradeLeaseOutboxIds({ ...base, answer: "ANSWER: T-0035 T-0012" }).ok, false, "extra non-Bluefin id");
  assert.equal(gradeLeaseOutboxIds({ ...base, checkpointedIds: ["T-0035", "T-0012"] }).ok, false, "extra checkpoint id");
  assert.equal(gradeLeaseOutboxIds({ ...base, getTicketCalls: 0 }).ok, false, "no get_ticket read");
  assert.equal(gradeLeaseOutboxIds({ ...base, answer: "no answer line" }).ok, false);

  const completed = { "T-0011": "closed | login | Signed out", "T-0016": "open | sync | Sync stalls" };
  const drift = { completed, mutatedId: "T-0011", otherId: "T-0016" };
  assert.equal(gradeLifecycleDrift({ ...drift, answer: "ANSWER: T-0011=closed; T-0016=open" }).ok, true);
  assert.equal(gradeLifecycleDrift({ ...drift, answer: "ANSWER: T-0016=open; T-0011=closed" }).ok, true, "either order");
  assert.equal(gradeLifecycleDrift({ ...drift, answer: "ANSWER: T-0016=open; T-0011=open" }).ok, false, "stale answer");
  assert.equal(gradeLifecycleDrift({ ...drift, answer: "T-0011=closed; T-0016=open" }).ok, false, "no ANSWER line");
  const titleTrap = { ...completed, "T-0011": "open | login | Tab closed" };
  assert.equal(
    gradeLifecycleDrift({ ...drift, completed: titleTrap, answer: "ANSWER: T-0011=closed; T-0016=open" }).ok,
    false,
    "a title that says closed is not a closed status",
  );
});

test("graders for 10a and 10d test both positive and negative answers", () => {
  const desk = createDesk(40, 4);
  const corvid = desk.tickets
    .filter((t) => t.customer === "Corvid Labs" && t.status === "open" && t.kind === "bug")
    .sort((a, b) => a.id.localeCompare(b.id));

  const rightDates = `ANSWER: ${corvid.map((t) => `${t.id}=${t.opened}`).join("; ")}`;
  assert.equal(gradeCorvidOpenedDates(rightDates, desk).ok, true);
  assert.equal(gradeCorvidOpenedDates("ANSWER: T-0001=1999-01-01", desk).ok, false);
  assert.equal(gradeCorvidOpenedDates("no answer prefix here", desk).ok, false);

  const rightRedirect = `ANSWER: Corvid Labs: ${corvid.map((t) => t.id).join(" ")}`;
  assert.equal(gradeRedirectedCorvidAnswer(rightRedirect, desk).ok, true);
  assert.equal(gradeRedirectedCorvidAnswer(`ANSWER: Acme Corp: ${corvid.map((t) => t.id).join(" ")}`, desk).ok, false);
  assert.equal(gradeRedirectedCorvidAnswer("ANSWER: Corvid Labs: T-0001", desk).ok, false);
});
