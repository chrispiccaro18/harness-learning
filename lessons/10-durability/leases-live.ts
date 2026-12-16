// Live lease/outbox and `.run.json` lifecycle drift trials for 10c.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { answerLine, createDesk } from "../../envs/desk/desk.ts";
import { GET_TICKET, LIST_TICKETS, narrowExecute } from "../../envs/desk/tools.ts";
import type { Model } from "../../kit/anthropic/fakes.ts";
import { runAgent } from "../../kit/anthropic/loop.ts";
import { promptTokens } from "../../kit/anthropic/measure.ts";
import { cost } from "../../kit/anthropic/usage.ts";
import { gradeLeaseOutboxIds, gradeLifecycleDrift } from "./c-leases-outbox.ts";
import { SqlFencedQueue, StaleLeaseError } from "./leases.ts";
import { TransactionalOutboxEngine } from "./outbox.ts";
import { CodeOwnedRunStateMachine, RUN_LIFECYCLE_TOOLS } from "./run-manifest.ts";
import { emptyUsage, sumUsage, type UsageTotals, wrapRecordedModel } from "./usage.ts";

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
    const claim1 = outbox.claimWebhookEvent("wh_bluefin_1", 1_000, 300_000);
    const claim2 = outbox.claimWebhookEvent("wh_bluefin_1", 1_005, 300_000);
    if (claim1) queue.enqueue("task_bluefin", "Audit Bluefin open bugs");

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

    const mutatedTicket = corvidBugs[0]!;
    mutatedTicket.status = "closed";

    const sm2 = new CodeOwnedRunStateMachine(runFile, "Corvid Labs");
    const resumeMeta = checkFingerprint
      ? sm2.beginOrResume(desk, targetIds)
      : { state: sm2.readState(), resumed: true, driftInvalidated: false };

    const readExec2 = narrowExecute(desk);
    const rec2 = wrapRecordedModel(
      baseModel,
      `10c-${label}-r${runIndex}-s2`,
      { kind: "10c-lifecycle", arm: label, run: runIndex, session: 2, driftInvalidated: resumeMeta.driftInvalidated },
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

    return {
      arm: label,
      freshTruthMatch: drift.ok,
      driftInvalidated: resumeMeta.driftInvalidated,
      completedCount: Object.keys(finalState.completed).length,
      usage: sumUsage([s1.usage, s2.usage]),
      finalCompleted: finalState.completed,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
