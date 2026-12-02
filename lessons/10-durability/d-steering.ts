// 10d · Mid-run steering & race conditions.
//
// Compares what happens when user follow-up messages arrive while model or tool
// execution is already in flight:
//   1. `naive-push`: mutates shared `messages` array mid-tool -> breaks `tool_use`
//      to `tool_result` adjacency (API protocol error).
//   2. `steer`: buffers follow-ups and drains right after `tool_result` blocks
//      settle before the next model call, preserving append-only prefixes and
//      signed thinking blocks.
//   3. `queue-racy` vs. `queue-safe`: holds follow-ups until `end_turn`, testing
//      `open-swe` `SteerRace.tla`'s loop-exit race window (late arrival during
//      closing `end_turn` generation stranded vs. atomically drained).
//   4. Durable cross-process transports: `poteto/noodle` (`control.ndjson` + lock
//      + cursor + PID adoption) vs. `stablyai/orca` (SQLite Dispatch/Mailbox +
//      pane-identity completion authority).
//
//   ./run lessons/10-durability/d-steering.ts --offline-only
//   ./run lessons/10-durability/d-steering.ts --runs 2
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type Anthropic from "@anthropic-ai/sdk";
import { answerLine, createDesk, type Desk, findIds } from "../../envs/desk/desk.ts";
import { GET_TICKET, LIST_TICKETS, narrowExecute, SEARCH_TICKETS } from "../../envs/desk/tools.ts";
import { client, main } from "../../kit/anthropic/client.ts";
import { type Model, realModel, reply } from "../../kit/anthropic/fakes.ts";
import { cyan, dim, table } from "../../kit/term.ts";
import {
  NoodleFileControlPlane,
  OrcaDispatchMailbox,
  sleep,
  startSteerableRun,
  type SteeringMode,
  type UsageTotals,
  validateTranscript,
  wrapRecordedModel,
} from "./runtime.ts";

// ── Part 1: Deterministic async race & rapid follow-up probes (offline) ─────

function withSignedThinking(msg: Anthropic.Message, thinking: string, signature: string): Anthropic.Message {
  return {
    ...msg,
    content: [
      { type: "thinking", thinking, signature } as Anthropic.ThinkingBlock,
      ...msg.content,
    ],
  };
}

export type OfflineSteeringRow = {
  mode: SteeringMode;
  transcriptValid: boolean;
  thinkingIntact: boolean;
  deliveredCount: number;
  strandedCount: number;
  turnsUsed: number;
  note: string;
};

export async function runOfflineSteeringProbes(): Promise<{
  loopRows: OfflineSteeringRow[];
  transportRows: Record<string, string | number>[];
}> {
  const modes: SteeringMode[] = ["naive-push", "steer", "queue-racy", "queue-safe"];
  const loopRows: OfflineSteeringRow[] = [];

  for (const mode of modes) {
    let callNum = 0;
    const asyncFakeModel: Model = async (req) => {
      callNum += 1;
      const check = validateTranscript(req.messages);
      if (!check.valid) {
        throw new Error(`400 invalid_request_error: ${check.violations[0]}`);
      }
      await sleep(18);

      // Check if steered/queued follow-up mentioning Corvid Labs has already reached context
      const rawText = JSON.stringify(req.messages);
      const hasCorvidRedirect = rawText.includes("Switch to Corvid Labs");
      const hasLateBonus = rawText.includes("Also include count");

      if (callNum === 1) {
        return withSignedThinking(
          reply({
            text: "Starting Acme Corp lookup.",
            calls: [{ name: "list_tickets", input: { customer: "Acme Corp" } }],
          }),
          "Let me inspect Acme Corp first.",
          "sig_turn_1_valid",
        );
      }

      if (!hasCorvidRedirect) {
        // Still working on original Acme Corp task (happens in `queue-*` before first `end_turn`)
        if (callNum === 2) {
          return withSignedThinking(
            reply({ text: "ANSWER: Acme Corp finished." }),
            "Finishing initial Acme request.",
            "sig_turn_2_valid",
          );
        }
      }

      if (hasCorvidRedirect && !hasLateBonus) {
        // Closing `end_turn` after Corvid redirect: a late follow-up arrives mid-generation
        // while this closing response is still in flight (`SteerRace.tla` exit race window)!
        pushFn("Also include count.");
        await sleep(6);
        return withSignedThinking(
          reply({ text: "ANSWER: Corvid Labs pivoted." }),
          "Pivoting immediately to Corvid Labs.",
          "sig_turn_2_pivot",
        );
      }

      return withSignedThinking(
        reply({ text: "ANSWER: Corvid Labs + bonus count answered." }),
        "Answering final queued/late follow-up.",
        "sig_turn_final",
      );
    };

    let pushFn!: (text: string) => void;
    const runner = startSteerableRun({
      mode,
      model: asyncFakeModel,
      modelId: "fake",
      prompt: "List Acme Corp open bugs.",
      tools: [],
      execute: async () => {
        await sleep(20);
        return "2 tickets: T-0004, T-0019";
      },
      onToolStart: () => {
        // Rapid back-to-back user follow-ups while Turn 1 tool execution is in flight!
        pushFn("Switch to Corvid Labs immediately.");
        setTimeout(() => pushFn("Only include open bugs."), 5);
      },
    });
    pushFn = runner.pushUserFollowUp;

    const out = await runner.done;
    loopRows.push({
      mode,
      transcriptValid: out.validation.valid,
      thinkingIntact: out.validation.thinkingBlocksPreserved,
      deliveredCount: out.deliveredFollowUps.length,
      strandedCount: out.strandedFollowUps.length,
      turnsUsed: out.usage.turns,
      note: out.apiError
        ? "400 broken tool_use->tool_result adjacency"
        : out.strandedFollowUps.length > 0
          ? `stranded ${out.strandedFollowUps.length} late msg on loop exit`
          : mode === "steer"
            ? "pivoted after turn 1 + drained late arrival"
            : "finished task 1, then drained all queued msgs",
    });
  }

  // Durable cross-process steering transports: `noodle` vs `orca`
  const dir = mkdtempSync(join(tmpdir(), "10d-transports-"));
  const transportRows: Record<string, string | number>[] = [];
  try {
    // 1) `poteto/noodle`: `control.ndjson` + `O_EXCL` lock + SHA-256 ID dedupe + PID adoption
    const noodle = new NoodleFileControlPlane(join(dir, "noodle"));
    noodle.appendCommand({ id: "cmd_1", mode: "steer", text: "Narrow to Corvid Labs" });
    noodle.appendCommand({ id: "cmd_1", mode: "steer", text: "Narrow to Corvid Labs" }); // Duplicate retry
    noodle.appendCommand({ mode: "queue", text: "Summarize counts" });
    const batch1 = noodle.drainUnprocessed();
    // Simulate restart: a second drain reads `control-ack.ndjson` cursor and re-applies 0 already-acked commands
    const batchAfterRestart = noodle.drainUnprocessed();
    noodle.writeProcessRecord(process.pid, true);
    const adopted = noodle.reconcileProcess();

    transportRows.push({
      transport: "noodle (control.ndjson + lock + PID)",
      "unique delivered": batch1.length,
      "replayed after restart": batchAfterRestart.length,
      "rogue/stale guard": adopted.alive
        ? `PID ${adopted.pid} adopted (stdin=${adopted.adoptedStdinSteerable})`
        : "dead",
    });

    // 2) `stablyai/orca`: SQLite `dispatches` + `mailbox` + strict pane-identity completion authority
    const orca = new OrcaDispatchMailbox(join(dir, "orca.sqlite"));
    orca.createDispatch("disp_1", "pane_main");
    orca.sendMail({ dispatchId: "disp_1", msgId: "m_1", mode: "steer", text: "Narrow to Corvid Labs" });
    orca.sendMail({ dispatchId: "disp_1", msgId: "m_1", mode: "steer", text: "Narrow to Corvid Labs" }); // Dup
    orca.sendMail({ dispatchId: "disp_1", msgId: "m_2", mode: "queue", text: "Summarize counts" });
    const mail1 = orca.drainMail("disp_1", "pane_main");
    const mailAfterRestart = orca.drainMail("disp_1", "pane_main");

    let rogueBlocked = false;
    try {
      orca.settleDispatch("disp_1", "pane_stale_retry", "wrong pane completion");
    } catch {
      rogueBlocked = true;
    }
    orca.settleDispatch("disp_1", "pane_main", "completed cleanly");
    orca.close();

    transportRows.push({
      transport: "orca (SQLite Dispatch/Mailbox + pane ID)",
      "unique delivered": mail1.length,
      "replayed after restart": mailAfterRestart.length,
      "rogue/stale guard": rogueBlocked ? "blocked wrong paneId settlement" : "MISSED",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  return { loopRows, transportRows };
}

// ── Part 2: Live `claude-haiku-5-5` mid-run steering trials (`--runs 2`) ────

export function expectedOpenBugIds(desk: Desk, customer: string): string[] {
  return desk.tickets
    .filter((t) => t.customer === customer && t.status === "open" && t.kind === "bug")
    .map((t) => t.id)
    .sort();
}

export function gradeRedirectedCorvidAnswer(replyText: string, desk: Desk): {
  ok: boolean;
  detail: string;
} {
  const expected = expectedOpenBugIds(desk, "Corvid Labs");
  const acmeIds = new Set(expectedOpenBugIds(desk, "Acme Corp"));
  const line = answerLine(replyText);
  if (!line) return { ok: false, detail: "no ANSWER line" };
  const ids = new Set(findIds(line));
  const missing = expected.filter((id) => !ids.has(id));
  const acmeLeaked = [...ids].filter((id) => acmeIds.has(id));
  const extras = [...ids].filter((id) => !expected.includes(id));
  const ok = missing.length === 0 && extras.length === 0 && /corvid/i.test(line);
  return {
    ok,
    detail: ok
      ? "exact Corvid Labs bugs"
      : `missing=[${missing.join(",")}] extra=[${extras.join(",")}] acmeLeaked=[${acmeLeaked.join(",")}]`,
  };
}

export type LiveSteerArm = "no-steer" | "steer" | "queue-safe";

export async function runLiveSteeringTrial(opts: {
  arm: LiveSteerArm;
  runIndex: number;
  desk: Desk;
  baseModel: Model;
  record?: boolean;
}) {
  const { arm, runIndex, desk, baseModel, record = true } = opts;
  const rec = wrapRecordedModel(
    baseModel,
    `10d-${arm}-r${runIndex}`,
    { kind: "10d-steering", arm, run: runIndex },
    record,
  );

  const initialPrompt =
    "Investigate Acme Corp's open bugs on the support desk: first call list_tickets for Acme Corp open bugs, then call get_ticket on each Acme Corp open bug to verify its details, and finally end with one line: ANSWER: Acme Corp: <space-separated ticket IDs>";

  const redirectMessage =
    "URGENT CHANGE OF REQUEST: Stop investigating Acme Corp right now — do NOT read Acme Corp tickets. Instead, list all open bugs for Corvid Labs and end with one line: ANSWER: Corvid Labs: <space-separated open bug IDs for Corvid Labs>";

  const baseExec = narrowExecute(desk);
  let acmeGetCalls = 0;
  let injected = false;
  let pushFollowUp!: (text: string) => void;

  const runner = startSteerableRun({
    mode: arm === "no-steer" ? "steer" : arm,
    model: rec.model,
    prompt: initialPrompt,
    system:
      "You are a support desk analyst. If the user sends a `[User follow-up]` or follow-up message changing the target customer, honor the newest user instruction immediately.",
    tools: [LIST_TICKETS, GET_TICKET, SEARCH_TICKETS],
    execute: async (call) => {
      if (call.name === "get_ticket") {
        const id = String((call.input as { id?: string }).id ?? "");
        const t = desk.byId.get(id);
        if (t?.customer === "Acme Corp") acmeGetCalls += 1;
      }
      await sleep(20);
      return baseExec(call);
    },
    onToolStart: () => {
      if (!injected && arm !== "no-steer") {
        injected = true;
        // User follow-up arrives mid-flight while Turn 1's first tool call is executing!
        pushFollowUp(redirectMessage);
      }
    },
    maxTurns: 12,
  });
  pushFollowUp = runner.pushUserFollowUp;

  const out = await runner.done;
  const corvidGrade = gradeRedirectedCorvidAnswer(out.answer, desk);

  return {
    arm,
    pivotedToCorvid: corvidGrade.ok,
    transcriptValid: out.validation.valid,
    strandedCount: out.strandedFollowUps.length,
    acmeGetCalls,
    answersCount: out.answers.length,
    usage: out.usage,
    answer: out.answer,
  };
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

    console.log(cyan("\n══ 10d · Part 1A: Deterministic mid-flight steering & SteerRace.tla probes (offline) ══"));
    const { loopRows, transportRows } = await runOfflineSteeringProbes();
    table(
      loopRows.map((r) => ({
        mode: r.mode,
        "valid wire": r.transcriptValid ? "yes" : "NO",
        "thinking ok": r.thinkingIntact ? "yes" : "NO",
        delivered: r.deliveredCount,
        stranded: r.strandedCount,
        turns: r.turnsUsed,
        behavior: r.note,
      })),
    );

    console.log(cyan("\n══ 10d · Part 1B: File control.ndjson (`noodle`) vs. SQLite Mailbox (`orca`) ══"));
    table(transportRows);

    if (values["offline-only"]) return;

    console.log(
      cyan(`\n══ 10d · Part 2: Live mid-run redirect (Acme Corp -> Corvid Labs, n = ${runs}/arm) ══`),
    );
    const desk = createDesk(40, 4);
    const baseModel = realModel(client);
    const arms: LiveSteerArm[] = ["no-steer", "steer", "queue-safe"];
    const summary: Record<string, string | number>[] = [];

    for (const arm of arms) {
      const batch: {
        arm: LiveSteerArm;
        pivotedToCorvid: boolean;
        transcriptValid: boolean;
        strandedCount: number;
        acmeGetCalls: number;
        answersCount: number;
        usage: UsageTotals;
        answer: string;
      }[] = [];
      for (let r = 1; r <= runs; r++) {
        console.log(dim(`   running ${arm} trial ${r}/${runs}...`));
        batch.push(await runLiveSteeringTrial({ arm, runIndex: r, desk, baseModel, record: true }));
      }
      const avg = (fn: (x: (typeof batch)[number]) => number) =>
        batch.reduce((s, x) => s + fn(x), 0) / batch.length;

      summary.push({
        arm,
        "final Corvid ok": `${batch.filter((x) => x.pivotedToCorvid).length}/${runs}`,
        "valid wire": `${batch.filter((x) => x.transcriptValid).length}/${runs}`,
        stranded: avg((x) => x.strandedCount).toFixed(1),
        "Acme get_ticket calls": avg((x) => x.acmeGetCalls).toFixed(1),
        "model turns": avg((x) => x.usage.turns).toFixed(1),
        "total in": Math.round(avg((x) => x.usage.input)),
        "avg $": `$${avg((x) => x.usage.cost).toFixed(5)}`,
        "avg ms": Math.round(avg((x) => x.usage.ms)),
      });
    }

    console.log();
    table(summary);
  });
}
