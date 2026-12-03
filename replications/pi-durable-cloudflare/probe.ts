// Lesson 10c's crash probe for the session, rows 1a and 1b of its
// fault-injection matrix: admitting work before arming the alarm strands a
// turn when the process dies in between; arming first doesn't, and retried
// requests and intents are deduplicated.
//
//   ./run replications/pi-durable-cloudflare/probe.ts
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cyan, table } from "../../kit/term.ts";
import { SimulatedCrashError, SingleWriterDurableSession } from "./session.ts";

/** One row of 10c's fault-injection matrix. */
export type CoordinationProbeRow = {
  mechanism: string;
  faultInjected: string;
  strandedOrStale: number;
  duplicateSideEffects: number;
  fencedOrDeduped: number;
  outcome: string;
};

export async function runSessionCrashProbe(): Promise<CoordinationProbeRow[]> {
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

    return rows;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  console.log(cyan("\n══ pi-durable-cloudflare session: crash between admitting work and arming the alarm ══"));
  table(
    (await runSessionCrashProbe()).map((r) => ({
      mechanism: r.mechanism,
      fault: r.faultInjected,
      "stranded/stale": r.strandedOrStale,
      "dup effects": r.duplicateSideEffects,
      "fenced/deduped": r.fencedOrDeduped,
      outcome: r.outcome,
    })),
  );
}
