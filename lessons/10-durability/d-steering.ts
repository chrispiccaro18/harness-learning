// 10d · Mid-run steering & race conditions.
//
// Compares what happens when user follow-up messages arrive while model or tool
// execution is already in flight (1–3 are in steering.ts):
//   1. `naive-push`: mutates shared `messages` array mid-tool -> breaks `tool_use`
//      to `tool_result` adjacency (API protocol error).
//   2. `steer`: buffers follow-ups and drains right after `tool_result` blocks
//      settle before the next model call, preserving append-only prefixes and
//      signed thinking blocks.
//   3. `queue-racy` vs. `queue-safe`: hold follow-ups until `end_turn`. One
//      arriving during the closing `end_turn` call is stranded vs. drained: the
//      race in `SteerRace.tla`, `open-swe`'s TLA+ spec of late follow-ups.
//   4. Durable cross-process transports: `poteto/noodle` (`control.ndjson` + lock
//      + cursor + PID adoption) vs. `stablyai/orca` (SQLite Dispatch/Mailbox +
//      pane-identity completion authority). Both are re-creations, so they run
//      in replications/noodle/ and replications/orca/.
//
//   ./run lessons/10-durability/d-steering.ts --offline-only
//   ./run lessons/10-durability/d-steering.ts --runs 2
import { join } from "node:path";
import { parseArgs } from "node:util";
import type Anthropic from "@anthropic-ai/sdk";
import { answerLine, createDesk, type Desk, findIds } from "../../envs/desk/desk.ts";
import { GET_TICKET, LIST_TICKETS, narrowExecute, SEARCH_TICKETS } from "../../envs/desk/tools.ts";
import { client, main } from "../../kit/anthropic/client.ts";
import { type Model, realModel } from "../../kit/anthropic/fakes.ts";
import { cyan, dim, table } from "../../kit/term.ts";
import { type OfflineSteeringRow, runOfflineSteeringProbes } from "./steering-probes.ts";
import { startSteerableRun } from "./steering.ts";
import { sleep, type UsageTotals, wrapRecordedModel } from "./usage.ts";

export { type OfflineSteeringRow, runOfflineSteeringProbes };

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

    console.log(cyan("\n══ 10d · Part 1: Deterministic mid-flight steering & SteerRace.tla probes (offline) ══"));
    const { loopRows } = await runOfflineSteeringProbes();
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
