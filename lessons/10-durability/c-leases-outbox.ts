// 10c · Leases, outboxes & inverted control (`node:sqlite` + `.run.json`).
//
// Compares durable coordination mechanisms from outside harnesses:
//   1. Single-writer SQLite transactional intents + `arm-before-admit` alarm
//      (`pi-durable-cloudflare`): a re-creation, so it runs in
//      replications/pi-durable-cloudflare/ (rows 1a and 1b).
//   2. SQL queue + monotonically fenced `lease_epoch` (`absurd`): a zombie
//      worker's late write after its lease expired is rejected with `AB002`
//      (borrowed from `absurd`, whose SQL raises it for a checkpoint from an
//      already-failed run) vs. an unfenced overwrite.
//   3. Checkpointed transactional `outbox` + idempotent webhook `claim_id`
//      (`open-swe` vs. non-transactional dual-write crash + duplicate webhook).
//   4. Code-owned `.run.json` state machine + SHA-256 source-fingerprint drift
//      invalidation + inverted-control lifecycle tools (`openwiki`).
//
// Designs 2–4 are in leases.ts, outbox.ts and run-manifest.ts.
//
//   ./run lessons/10-durability/c-leases-outbox.ts --offline-only
//   ./run lessons/10-durability/c-leases-outbox.ts --runs 2
import { parseArgs } from "node:util";
import { answerLine, findIds } from "../../envs/desk/desk.ts";
import { client, main } from "../../kit/anthropic/client.ts";
import { realModel } from "../../kit/anthropic/fakes.ts";
import { cyan, dim, table } from "../../kit/term.ts";
import { runLiveLeaseOutboxTrial, runLiveLifecycleDriftTrial } from "./leases-live.ts";
import { type CoordinationProbeRow, runOfflineCoordinationMatrix } from "./leases-probes.ts";

export {
  type CoordinationProbeRow,
  runLiveLeaseOutboxTrial,
  runLiveLifecycleDriftTrial,
  runOfflineCoordinationMatrix,
};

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
