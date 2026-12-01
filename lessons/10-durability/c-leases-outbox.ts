// 10c · Leases, outboxes & inverted control (`node:sqlite` + `.run.json`).
//
// Compares four durable coordination mechanisms from outside harnesses:
//   1. Single-writer SQLite transactional intents + `arm-before-admit` alarm
//      (`pi-durable-cloudflare` vs. `admit-before-arm` crash window).
//   2. SQL queue + monotonically fenced `lease_epoch` (`absurd` `AB002` fencing a
//      late zombie worker after lease expiry vs. unfenced overwrite).
//   3. Checkpointed transactional `outbox` + idempotent webhook `claim_id`
//      (`open-swe` vs. non-transactional dual-write crash + duplicate webhook).
//   4. Code-owned `.run.json` state machine + SHA-256 source-fingerprint drift
//      invalidation + inverted-control lifecycle tools (`openwiki`).
//
//   ./run lessons/10-durability/c-leases-outbox.ts --offline-only
//   ./run lessons/10-durability/c-leases-outbox.ts --runs 2
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type Anthropic from "@anthropic-ai/sdk";
import { answerLine, createDesk, type Desk, findIds } from "../../envs/desk/desk.ts";
import { GET_TICKET, LIST_TICKETS, narrowExecute } from "../../envs/desk/tools.ts";
import { client, main } from "../../kit/anthropic/client.ts";
import { type Model, realModel } from "../../kit/anthropic/fakes.ts";
import { runAgent } from "../../kit/anthropic/loop.ts";
import { promptTokens } from "../../kit/anthropic/measure.ts";
import { cyan, dim, table } from "../../kit/term.ts";
import { cost } from "../../kit/anthropic/usage.ts";
import {
  CodeOwnedRunStateMachine,
  emptyUsage,
  RUN_LIFECYCLE_TOOLS,
  SimulatedCrashError,
  SingleWriterDurableSession,
  SqlFencedQueue,
  StaleLeaseError,
  sumUsage,
  TransactionalOutboxEngine,
  type UsageTotals,
  wrapRecordedModel,
} from "./runtime.ts";

// ── Part 1: Deterministic fault-injection matrix (offline) ──────────────────

export type CoordinationProbeRow = {
  mechanism: string;
  faultInjected: string;
  strandedOrStale: number;
  duplicateSideEffects: number;
  fencedOrDeduped: number;
  outcome: string;
};

export async function runOfflineCoordinationMatrix(): Promise<CoordinationProbeRow[]> {
  const root = mkdtempSync(join(tmpdir(), "10c-matrix-"));
  const rows: CoordinationProbeRow[] = [];

  try {
    // 1a) `admit-before-arm`: crash between commit and alarm leaves turn `'placed'` with no alarm!
    {
      const dbPath = join(root, "do-admit-first.sqlite");
      const s1 = new SingleWriterDurableSession(dbPath);
      try {
        s1.submitPrompt({
          requestId: "req-1",
          prompt: "Check T-0001",
          nowMs: 1_000,
          order: "admit-before-arm",
          crashBetweenCommitAndArm: true,
        });
      } catch (err) {
        if (!(err instanceof SimulatedCrashError)) throw err;
      }
      s1.close();

      const s2 = new SingleWriterDurableSession(dbPath);
      const wake = await s2.runAlarm(async () => "recovered");
      const stranded = s2.pendingPlacedTurns().length;
      s2.close();
      rows.push({
        mechanism: "1a. SQLite DO (admit-before-arm)",
        faultInjected: "crash after commit before alarm",
        strandedOrStale: stranded,
        duplicateSideEffects: 0,
        fencedOrDeduped: wake.recoveredTurns,
        outcome: "turn stranded (no alarm armed)",
      });
    }

    // 1b) `arm-before-admit` + transactional intent + `requestId` dedupe (`pi-durable-cloudflare`)
    {
      const dbPath = join(root, "do-arm-first.sqlite");
      const s1 = new SingleWriterDurableSession(dbPath);
      // Crash after arm before commit -> benign early alarm, 0 half-committed turns; client safely retries `req-1`
      try {
        s1.submitPrompt({
          requestId: "req-1",
          prompt: "Check T-0001",
          nowMs: 1_000,
          order: "arm-before-admit",
          crashBetweenCommitAndArm: true,
        });
      } catch (err) {
        if (!(err instanceof SimulatedCrashError)) throw err;
      }
      // Client reconnects & replays `req-1` twice + commits transactional schedule intent twice
      const first = s1.submitPrompt({
        requestId: "req-1",
        prompt: "Check T-0001",
        nowMs: 1_100,
        order: "arm-before-admit",
      });
      const dup = s1.submitPrompt({
        requestId: "req-1",
        prompt: "Check T-0001",
        nowMs: 1_200,
        order: "arm-before-admit",
      });
      const intent1 = s1.commitTransactionalIntent("task_1", "schedule_followup");
      const intent2 = s1.commitTransactionalIntent("task_1", "schedule_followup");
      const wake = await s1.runAlarm(async (p) => `Answered: ${p}`);
      const stranded = s1.pendingPlacedTurns().length;
      s1.close();

      rows.push({
        mechanism: "1b. SQLite DO (arm-before-admit)",
        faultInjected: "crash + client retry + intent replay",
        strandedOrStale: stranded,
        duplicateSideEffects: (intent1.ranEffect ? 1 : 0) + (intent2.ranEffect ? 1 : 0) - 1,
        fencedOrDeduped: (dup.deduplicated && !first.deduplicated ? 1 : 0) + (!intent2.ranEffect ? 1 : 0),
        outcome: `alarm recovered ${wake.recoveredTurns} turn, 0 stranded`,
      });
    }

    // 2a vs 2b) Unfenced worker retry vs. `SqlFencedQueue` monotonic `lease_epoch` (`absurd`)
    {
      // Unfenced baseline: Worker A stalls, Worker B finishes, late Worker A overwrites result
      let stateResult = "pending";
      const workerBFinish = () => {
        stateResult = "worker-B-fresh-result";
      };
      const zombieWorkerALateWrite = () => {
        stateResult = "worker-A-stale-overwrite";
      };
      workerBFinish();
      zombieWorkerALateWrite();
      rows.push({
        mechanism: "2a. SQL queue (unfenced lease)",
        faultInjected: "worker A stalls past TTL; wakes late",
        strandedOrStale: stateResult === "worker-A-stale-overwrite" ? 1 : 0,
        duplicateSideEffects: 1,
        fencedOrDeduped: 0,
        outcome: "zombie worker A overwrote worker B",
      });

      // Fenced `SqlFencedQueue` (`AB002`)
      const q = new SqlFencedQueue(join(root, "fenced-queue.sqlite"));
      q.enqueue("triage-42", "Triage Bluefin bugs");
      const leaseA = q.claimTask("worker-A", 1_000, 500)!;
      q.setCheckpointState("triage-42", leaseA.leaseEpoch, "step-1", { tickets: ["T-0003"] }, 1_100, 500);

      // Worker A stalls past `1_600`; Worker B claims at `2_000` (`leaseEpoch = 2`), reuses `step-1` checkpoint, completes
      const leaseB = q.claimTask("worker-B", 2_000, 500)!;
      const reusedStep1 = q.getCheckpoint<{ tickets: string[] }>("triage-42", "step-1");
      q.completeRun("triage-42", leaseB.leaseEpoch, `B finished (${reusedStep1?.tickets.join(",")})`);

      // Zombie Worker A wakes at `2_200` and attempts checkpoint + complete with stale `leaseEpoch = 1`
      let fencedCount = 0;
      for (const op of [
        () => q.setCheckpointState("triage-42", leaseA.leaseEpoch, "step-2", { bad: true }, 2_200, 500),
        () => q.completeRun("triage-42", leaseA.leaseEpoch, "zombie A overwrite"),
      ]) {
        try {
          op();
        } catch (err) {
          if (err instanceof StaleLeaseError && err.code === "AB002") fencedCount += 1;
        }
      }
      const finalTask = q.getTask("triage-42");
      q.close();

      rows.push({
        mechanism: "2b. SQL queue (lease_epoch fencing)",
        faultInjected: "worker A stalls past TTL; wakes late",
        strandedOrStale: finalTask.result?.startsWith("B finished") ? 0 : 1,
        duplicateSideEffects: 0,
        fencedOrDeduped: fencedCount,
        outcome: `AB002 fenced ${fencedCount} late writes; kept B`,
      });
    }

    // 3a vs 3b) Unatomic dual-write vs. `TransactionalOutboxEngine` + `claim_id` (`open-swe`)
    {
      // Unatomic dual-write: webhook delivered twice + crash after Slack send before DB checkpoint save
      let sentNotifications = 0;
      const handleUnatomicWebhook = (crashAfterSend: boolean) => {
        sentNotifications += 1; // Sent to external webhook/Slack BEFORE saving checkpoint!
        if (crashAfterSend) return; // Crashed before checkpoint -> retried!
      };
      handleUnatomicWebhook(true); // Attempt 1 crashes after send
      handleUnatomicWebhook(false); // Retry sends again
      handleUnatomicWebhook(false); // Duplicate webhook delivery sends a 3rd time!
      rows.push({
        mechanism: "3a. Dual-write (no outbox/claim_id)",
        faultInjected: "crash after send + duplicate webhook",
        strandedOrStale: 0,
        duplicateSideEffects: sentNotifications - 1,
        fencedOrDeduped: 0,
        outcome: `sent ${sentNotifications} notifications (2 duplicates)`,
      });

      // `TransactionalOutboxEngine`: `claimWebhookEvent` + atomic `saveCheckpointWithOutbox` + `drainOutbox`
      const eng = new TransactionalOutboxEngine(join(root, "outbox.sqlite"));
      const delivered: string[] = [];
      let dedupedWebhooks = 0;

      for (const attempt of [1, 2]) {
        const claimed = eng.claimWebhookEvent("gh_delivery_99", 10_000 + attempt, 300_000);
        if (!claimed) {
          dedupedWebhooks += 1;
          continue;
        }
        eng.saveCheckpointWithOutbox({
          runId: "run_99",
          step: 1,
          state: { status: "triaged" },
          outboxEvents: [{ outboxId: "out_99_1", topic: "slack.reply", payload: { text: "Done" } }],
        });
        eng.markWebhookCompleted("gh_delivery_99");
      }
      // Even if process crashed right after `saveCheckpointWithOutbox`, restarting drains `outbox` once:
      eng.drainOutbox((ev) => delivered.push(ev.outboxId));
      eng.drainOutbox((ev) => delivered.push(ev.outboxId)); // Second drain is a no-op
      eng.close();

      rows.push({
        mechanism: "3b. Transactional outbox + claim_id",
        faultInjected: "crash before drain + duplicate webhook",
        strandedOrStale: 0,
        duplicateSideEffects: delivered.length - 1,
        fencedOrDeduped: dedupedWebhooks,
        outcome: `delivered ${delivered.length} notification, deduped ${dedupedWebhooks}`,
      });
    }

    // 4a vs 4b) `.run.json` resume without vs. with SHA-256 source-fingerprint drift invalidation (`openwiki`)
    {
      const desk1 = createDesk(20, 4);
      const tFirst = desk1.tickets[0]!;
      // Without fingerprint: saves `{ [tFirst.id]: "open" }`, ticket closes while paused, resume keeps stale `"open"`!
      const staleSaved: Record<string, string> = { [tFirst.id]: `${tFirst.status} | ${tFirst.title}` };
      tFirst.status = tFirst.status === "open" ? "closed" : "open";
      const staleMismatch = !staleSaved[tFirst.id]!.startsWith(tFirst.status) ? 1 : 0;
      rows.push({
        mechanism: "4a. Checkpoint without fingerprint",
        faultInjected: "ticket status mutates during pause",
        strandedOrStale: staleMismatch,
        duplicateSideEffects: 0,
        fencedOrDeduped: 0,
        outcome: "resumed with stale pre-mutation status",
      });

      // With `CodeOwnedRunStateMachine`: SHA-256 source fingerprint detects mutation and invalidates stale progress
      const desk2 = createDesk(20, 4);
      const targetA = desk2.tickets[0]!;
      const targetB = desk2.tickets[1]!;
      const runFile = join(root, "openwiki", ".run.json");
      const sm1 = new CodeOwnedRunStateMachine(runFile);
      sm1.beginOrResume(desk2, [targetA.id, targetB.id]);
      sm1.submitItem(targetA.id, `${targetA.status} | ${targetA.title}`);

      // Mutate `targetA` while paused!
      targetA.status = targetA.status === "open" ? "closed" : "open";

      const sm2 = new CodeOwnedRunStateMachine(runFile);
      const resumed = sm2.beginOrResume(desk2, [targetA.id, targetB.id]);
      // Re-process fresh items after drift reset
      for (const t of [targetA, targetB]) {
        sm2.submitItem(t.id, `${t.status} | ${t.title}`);
      }
      const fin = sm2.finish(desk2);
      const freshMatch = fin.completed[targetA.id]?.startsWith(targetA.status) ? 0 : 1;

      rows.push({
        mechanism: "4b. .run.json + SHA-256 fingerprint",
        faultInjected: "ticket status mutates during pause",
        strandedOrStale: freshMatch,
        duplicateSideEffects: 0,
        fencedOrDeduped: resumed.driftInvalidated ? 1 : 0,
        outcome: "detected drift, invalidated stale item & refreshed",
      });
    }

    return rows;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ── Part 2: Bounded live `claude-haiku-5-5` runs (`--runs 2`) ───────────────

export type IdGrade = { ok: boolean; detail: string };

/**
 * Worker 2's checkpointed IDs and ANSWER line must both be exactly the expected
 * Bluefin open bugs (no extras), and `get_ticket` must really have been called
 * for each (the prompt embeds the IDs, so an answer alone proves nothing).
 */
export function gradeLeaseOutboxIds(opts: {
  answer: string;
  checkpointedIds: string[];
  expectedIds: string[];
  getTicketCalls: number;
}): IdGrade {
  const expected = new Set(opts.expectedIds);
  const sameSet = (ids: Iterable<string>) => {
    const got = new Set(ids);
    return got.size === expected.size && [...expected].every((id) => got.has(id));
  };
  const line = answerLine(opts.answer);
  const problems: string[] = [];
  if (!sameSet(opts.checkpointedIds)) problems.push(`checkpoint ids [${opts.checkpointedIds.join(",")}]`);
  if (!line) problems.push("no ANSWER line");
  else if (!sameSet(findIds(line))) problems.push(`answer ids [${findIds(line).join(",")}]`);
  if (opts.getTicketCalls < opts.expectedIds.length) problems.push(`get_ticket calls ${opts.getTicketCalls}`);
  return { ok: problems.length === 0, detail: problems.join("; ") || "exact" };
}

/** `<status> | <area> | <title>` -> its leading status token, lowercased. A title that says "closed" doesn't count. */
export const summaryStatus = (summary: string | undefined): string => (summary ?? "").split("|")[0]?.trim().toLowerCase() ?? "";

/** `T-0011=closed; T-0016=open`, in either order. */
export function parseStatusAnswer(answer: string): Map<string, string> {
  const line = answerLine(answer) ?? "";
  const map = new Map<string, string>();
  for (const m of line.matchAll(/(T-\d{4})\s*=\s*(open|closed)/gi)) map.set(m[1]!, m[2]!.toLowerCase());
  return map;
}

/**
 * Fresh-state check after a mid-pause ticket change: both the saved `.run.json`
 * summaries (by leading status token) and the final ANSWER line must show the
 * mutated ticket as closed and the untouched one as open.
 */
export function gradeLifecycleDrift(opts: {
  completed: Record<string, string>;
  answer: string;
  mutatedId: string;
  otherId: string;
}): IdGrade {
  const answered = parseStatusAnswer(opts.answer);
  const problems: string[] = [];
  if (summaryStatus(opts.completed[opts.mutatedId]) !== "closed") problems.push(`${opts.mutatedId} saved status not closed`);
  if (summaryStatus(opts.completed[opts.otherId]) !== "open") problems.push(`${opts.otherId} saved status not open`);
  if (answered.get(opts.mutatedId) !== "closed") problems.push(`${opts.mutatedId} answered ${answered.get(opts.mutatedId) ?? "missing"}`);
  if (answered.get(opts.otherId) !== "open") problems.push(`${opts.otherId} answered ${answered.get(opts.otherId) ?? "missing"}`);
  return { ok: problems.length === 0, detail: problems.join("; ") || "exact" };
}

function runAgentMeasured(opts: {
  model: Model;
  prompt: string;
  system?: string;
  tools: Anthropic.ToolUnion[];
  execute: (call: Anthropic.ToolUseBlock) => string;
  maxTurns?: number;
}): Promise<{ answer: string; reason: string; usage: UsageTotals }> {
  const usage = emptyUsage();
  const t0 = Date.now();
  return runAgent({
    model: opts.model,
    prompt: opts.prompt,
    system: opts.system,
    tools: opts.tools,
    execute: opts.execute,
    maxTurns: opts.maxTurns ?? 12,
    onTurn: ({ response, results }) => {
      const u = response.usage;
      const p = promptTokens(u);
      if (usage.turns === 0) usage.firstInput = p;
      usage.turns += 1;
      usage.calls += response.content.filter((b) => b.type === "tool_use").length;
      usage.errors += results.filter((r) => r.is_error).length;
      usage.input += p;
      usage.cacheWrite += u.cache_creation_input_tokens ?? 0;
      usage.cacheRead += u.cache_read_input_tokens ?? 0;
      usage.output += u.output_tokens;
      usage.cost += cost(u, response.model) ?? 0;
    },
  }).then((outcome) => {
    usage.ms = Date.now() - t0;
    const lastAssistant = outcome.messages.findLast((m) => m.role === "assistant");
    let answer = "";
    if (lastAssistant && Array.isArray(lastAssistant.content)) {
      answer = lastAssistant.content
        .flatMap((b) => (b.type === "text" ? [b.text] : []))
        .join(" ")
        .trim();
    }
    return { answer, reason: outcome.reason, usage };
  });
}

export async function runLiveLeaseOutboxTrial(opts: {
  runIndex: number;
  baseModel: Model;
  record?: boolean;
}) {
  const { runIndex, baseModel, record = true } = opts;
  const dir = mkdtempSync(join(tmpdir(), `10c-live-lease-r${runIndex}-`));
  const desk = createDesk(40, 4);
  const expectedBluefin = desk.tickets
    .filter((t) => t.customer === "Bluefin" && t.status === "open" && t.kind === "bug")
    .map((t) => t.id)
    .sort();

  const queue = new SqlFencedQueue(join(dir, "queue.sqlite"));
  const outbox = new TransactionalOutboxEngine(join(dir, "outbox.sqlite"));

  try {
    // Webhook arrives twice (`wh_bluefin_1`); `claimWebhookEvent` admits only the first!
    const claim1 = outbox.claimWebhookEvent("wh_bluefin_1", 1_000, 300_000);
    const claim2 = outbox.claimWebhookEvent("wh_bluefin_1", 1_005, 300_000);
    if (claim1) queue.enqueue("task_bluefin", "Audit Bluefin open bugs");

    // Worker 1 claims `epoch = 1`, runs step 1 (lists Bluefin open bugs via Haiku), checkpoints, then stalls!
    const lease1 = queue.claimTask("worker-1", 1_010, 500)!;
    const rec1 = wrapRecordedModel(
      baseModel,
      `10c-lease-outbox-r${runIndex}-w1`,
      { kind: "10c-leases-outbox", arm: "sql-lease-outbox", run: runIndex, worker: 1 },
      record,
    );
    const step1 = await runAgentMeasured({
      model: rec1.model,
      prompt:
        "List all open bug tickets for customer Bluefin using list_tickets, and return ONLY one line: ANSWER: <space-separated IDs>",
      tools: [LIST_TICKETS],
      execute: narrowExecute(desk),
      maxTurns: 4,
    });
    const foundIds = (answerLine(step1.answer) ?? "").match(/T-\d{4}/g) ?? [];
    queue.setCheckpointState("task_bluefin", lease1.leaseEpoch, "listed_ids", foundIds, 1_100, 500);

    // Lease expires at `1_600`. Worker 2 claims at `2_000` (`epoch = 2`), reuses `listed_ids` from SQLite,
    // reads full tickets with `get_ticket`, stages notification in transactional `outbox`, and completes!
    const lease2 = queue.claimTask("worker-2", 2_000, 5_000)!;
    const checkpointedIds = queue.getCheckpoint<string[]>("task_bluefin", "listed_ids") ?? [];
    const rec2 = wrapRecordedModel(
      baseModel,
      `10c-lease-outbox-r${runIndex}-w2`,
      { kind: "10c-leases-outbox", arm: "sql-lease-outbox", run: runIndex, worker: 2 },
      record,
    );
    const step2 = await runAgentMeasured({
      model: rec2.model,
      prompt:
        `Using get_ticket, inspect these Bluefin open bug IDs from the step-1 checkpoint: ${checkpointedIds.join(", ")}. ` +
        `Report their areas and end with: ANSWER: ${checkpointedIds.join(" ")}`,
      tools: [GET_TICKET],
      execute: narrowExecute(desk),
      maxTurns: 6,
    });

    // Worker 2 finishes first. Then zombie Worker 1 wakes up late and attempts to
    // overwrite the completed run with its stale `leaseEpoch` -> fenced with `AB002`!
    queue.completeRun("task_bluefin", lease2.leaseEpoch, step2.answer);
    let zombieFenced = false;
    try {
      queue.completeRun("task_bluefin", lease1.leaseEpoch, "stale-worker-1-result");
    } catch (err) {
      if (err instanceof StaleLeaseError && err.code === "AB002") zombieFenced = true;
    }
    outbox.saveCheckpointWithOutbox({
      runId: "task_bluefin",
      step: 2,
      state: { ids: checkpointedIds, answer: step2.answer },
      outboxEvents: [{ outboxId: "out_bluefin_digest", topic: "ops.digest", payload: { ids: checkpointedIds } }],
    });
    outbox.markWebhookCompleted("wh_bluefin_1");

    const delivered: string[] = [];
    outbox.drainOutbox((ev) => delivered.push(ev.outboxId));
    outbox.drainOutbox((ev) => delivered.push(ev.outboxId));

    const idGrade = gradeLeaseOutboxIds({
      answer: step2.answer,
      checkpointedIds,
      expectedIds: expectedBluefin,
      getTicketCalls: step2.usage.calls,
    });

    return {
      ok: idGrade.ok && zombieFenced && !claim2 && delivered.length === 1,
      zombieFenced,
      webhookDeduped: !claim2,
      outboxDelivered: delivered.length,
      usage: sumUsage([step1.usage, step2.usage]),
    };
  } finally {
    queue.close();
    outbox.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function runLiveLifecycleDriftTrial(opts: {
  checkFingerprint: boolean;
  runIndex: number;
  baseModel: Model;
  record?: boolean;
}) {
  const { checkFingerprint, runIndex, baseModel, record = true } = opts;
  const label = checkFingerprint ? "openwiki-fingerprint" : "no-fingerprint-stale";
  const dir = mkdtempSync(join(tmpdir(), `10c-live-${label}-r${runIndex}-`));
  const desk = createDesk(40, 4);
  const corvidBugs = desk.tickets
    .filter((t) => t.customer === "Corvid Labs" && t.status === "open" && t.kind === "bug")
    .sort((a, b) => a.id.localeCompare(b.id))
    .slice(0, 2);
  const targetIds = corvidBugs.map((t) => t.id);

  try {
    const runFile = join(dir, ".run.json");
    const sm1 = new CodeOwnedRunStateMachine(runFile, "Corvid Labs");
    sm1.beginOrResume(desk, targetIds);

    // Session 1 processes ONLY the first item via lifecycle tools, then stops mid-run!
    const readExec1 = narrowExecute(desk);
    let submittedInS1 = 0;
    const rec1 = wrapRecordedModel(
      baseModel,
      `10c-${label}-r${runIndex}-s1`,
      { kind: "10c-lifecycle", arm: label, run: runIndex, session: 1 },
      record,
    );
    const s1 = await runAgentMeasured({
      model: rec1.model,
      system:
        "Drive the durable queue: call lifecycle_next to get one ticket ID, call get_ticket to read it, then call lifecycle_submit with `<status> | <area> | <title>`. Stop after submitting ONE ticket.",
      prompt: "Process exactly the first pending ticket in the queue, then stop and say PAUSED.",
      tools: [GET_TICKET, ...RUN_LIFECYCLE_TOOLS],
      execute: (call) => {
        if (call.name === "lifecycle_next") {
          if (submittedInS1 >= 1) return "PAUSE_NOW: first ticket saved to .run.json";
          const n = sm1.nextItem();
          return n.item ? `NEXT: ${n.item} (${n.remaining} remaining)` : "DONE";
        }
        if (call.name === "lifecycle_submit") {
          const inp = call.input as { ticket_id: string; summary: string };
          const res = sm1.submitItem(inp.ticket_id, inp.summary);
          submittedInS1 += 1;
          return `Saved ${inp.ticket_id} (${res.remaining} remaining). Stop here for session 1.`;
        }
        if (call.name === "lifecycle_finish") return "Not ready in session 1.";
        return readExec1(call);
      },
      maxTurns: 6,
    });

    // While paused between Session 1 and Session 2, ticket #1 is resolved & closed on the desk!
    const mutatedTicket = corvidBugs[0]!;
    mutatedTicket.status = "closed";

    // Session 2 resumes!
    // - `checkFingerprint = true`: `beginOrResume` sees SHA-256 mismatch -> invalidates stale item 1!
    // - `checkFingerprint = false`: skips `beginOrResume` fingerprint check -> keeps stale `"open"` item 1!
    const sm2 = new CodeOwnedRunStateMachine(runFile, "Corvid Labs");
    const resumeMeta = checkFingerprint
      ? sm2.beginOrResume(desk, targetIds)
      : { state: sm2.readState(), resumed: true, driftInvalidated: false };

    const readExec2 = narrowExecute(desk);
    const rec2 = wrapRecordedModel(
      baseModel,
      `10c-${label}-r${runIndex}-s2`,
      {
        kind: "10c-lifecycle",
        arm: label,
        run: runIndex,
        session: 2,
        driftInvalidated: resumeMeta.driftInvalidated,
      },
      record,
    );
    const s2 = await runAgentMeasured({
      model: rec2.model,
      system:
        "Resume the durable `.run.json` queue: repeat lifecycle_next -> get_ticket -> lifecycle_submit until lifecycle_next returns DONE, then call lifecycle_finish and report all completed items.",
      prompt:
        "Drain all remaining items in `.run.json`, call lifecycle_finish, and end with ANSWER: <ticket1>=<status>; <ticket2>=<status>",
      tools: [GET_TICKET, ...RUN_LIFECYCLE_TOOLS],
      execute: (call) => {
        if (call.name === "lifecycle_next") {
          const n = sm2.nextItem();
          return n.item ? `NEXT: ${n.item} (${n.remaining} remaining)` : "DONE";
        }
        if (call.name === "lifecycle_submit") {
          const inp = call.input as { ticket_id: string; summary: string };
          const res = sm2.submitItem(inp.ticket_id, inp.summary);
          return `Saved ${inp.ticket_id} (${res.remaining} remaining).`;
        }
        if (call.name === "lifecycle_finish") {
          if (!checkFingerprint) {
            const st = sm2.readState();
            return `Finished without fingerprint check: ${JSON.stringify(st.completed)}`;
          }
          const fin = sm2.finish(desk);
          return `Finished with fingerprint check (ok=${fin.ok}): ${JSON.stringify(fin.completed)}`;
        }
        return readExec2(call);
      },
      maxTurns: 10,
    });

    const finalState = sm2.readState();
    const drift = gradeLifecycleDrift({
      completed: finalState.completed,
      answer: s2.answer,
      mutatedId: mutatedTicket.id,
      otherId: corvidBugs[1]!.id,
    });
    const freshTruthMatch = drift.ok;

    return {
      arm: label,
      freshTruthMatch,
      driftInvalidated: resumeMeta.driftInvalidated,
      completedCount: Object.keys(finalState.completed).length,
      usage: sumUsage([s1.usage, s2.usage]),
      finalCompleted: finalState.completed,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main(async () => {
    const { values } = parseArgs({
      options: {
        runs: { type: "string", default: "2" },
        "offline-only": { type: "boolean", default: false },
      },
    });
    const runs = Number(values.runs);

    console.log(cyan("\n══ 10c · Part 1: Deterministic fault-injection matrix (node:sqlite + .run.json) ══"));
    const matrix = await runOfflineCoordinationMatrix();
    table(
      matrix.map((r) => ({
        mechanism: r.mechanism,
        fault: r.faultInjected,
        "stranded/stale": r.strandedOrStale,
        "dup effects": r.duplicateSideEffects,
        "fenced/deduped": r.fencedOrDeduped,
        outcome: r.outcome,
      })),
    );

    if (values["offline-only"]) return;

    const baseModel = realModel(client);
    console.log(
      cyan(`\n══ 10c · Part 2A: Live SQL lease fencing + transactional outbox + webhook claim (n = ${runs}) ══`),
    );
    const leaseRuns = [];
    for (let r = 1; r <= runs; r++) {
      console.log(dim(`   running sql-lease-outbox trial ${r}/${runs}...`));
      leaseRuns.push(await runLiveLeaseOutboxTrial({ runIndex: r, baseModel, record: true }));
    }
    table([
      {
        arm: "sql-lease-outbox",
        passed: `${leaseRuns.filter((x) => x.ok).length}/${runs}`,
        "zombie fenced (AB002)": `${leaseRuns.filter((x) => x.zombieFenced).length}/${runs}`,
        "webhook deduped": `${leaseRuns.filter((x) => x.webhookDeduped).length}/${runs}`,
        "outbox deliveries": (
          leaseRuns.reduce((s, x) => s + x.outboxDelivered, 0) / leaseRuns.length
        ).toFixed(1),
        "model calls": (
          leaseRuns.reduce((s, x) => s + x.usage.turns, 0) / leaseRuns.length
        ).toFixed(1),
        "avg $": `$${(leaseRuns.reduce((s, x) => s + x.usage.cost, 0) / leaseRuns.length).toFixed(5)}`,
        "avg ms": Math.round(leaseRuns.reduce((s, x) => s + x.usage.ms, 0) / leaseRuns.length),
      },
    ]);

    console.log(
      cyan(`\n══ 10c · Part 2B: Live inverted-control .run.json with mid-pause ticket drift (n = ${runs}/arm) ══`),
    );
    const driftRows: Record<string, string | number>[] = [];
    for (const checkFp of [false, true]) {
      const batch = [];
      for (let r = 1; r <= runs; r++) {
        const name = checkFp ? "openwiki-fingerprint" : "no-fingerprint-stale";
        console.log(dim(`   running ${name} trial ${r}/${runs}...`));
        batch.push(
          await runLiveLifecycleDriftTrial({
            checkFingerprint: checkFp,
            runIndex: r,
            baseModel,
            record: true,
          }),
        );
      }
      driftRows.push({
        arm: batch[0]!.arm,
        "fresh-state accuracy": `${batch.filter((x) => x.freshTruthMatch).length}/${runs}`,
        "drift invalidated": `${batch.filter((x) => x.driftInvalidated).length}/${runs}`,
        "model calls": (batch.reduce((s, x) => s + x.usage.turns, 0) / batch.length).toFixed(1),
        "avg $": `$${(batch.reduce((s, x) => s + x.usage.cost, 0) / batch.length).toFixed(5)}`,
        "avg ms": Math.round(batch.reduce((s, x) => s + x.usage.ms, 0) / batch.length),
      });
    }
    console.log();
    table(driftRows);
  });
}
