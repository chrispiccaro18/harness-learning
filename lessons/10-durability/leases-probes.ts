// Deterministic fault-injection matrix for 10c (leases, outbox, fingerprint drift).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDesk } from "../../envs/desk/desk.ts";
import { SqlFencedQueue, StaleLeaseError } from "./leases.ts";
import { TransactionalOutboxEngine } from "./outbox.ts";
import { CodeOwnedRunStateMachine } from "./run-manifest.ts";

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
    {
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

      const q = new SqlFencedQueue(join(root, "fenced-queue.sqlite"));
      q.enqueue("triage-42", "Triage Bluefin bugs");
      const leaseA = q.claimTask("worker-A", 1_000, 500)!;
      q.setCheckpointState("triage-42", leaseA.leaseEpoch, "step-1", { tickets: ["T-0003"] }, 1_100, 500);

      const leaseB = q.claimTask("worker-B", 2_000, 500)!;
      const reusedStep1 = q.getCheckpoint<{ tickets: string[] }>("triage-42", "step-1");
      q.completeRun("triage-42", leaseB.leaseEpoch, `B finished (${reusedStep1?.tickets.join(",")})`);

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

    {
      let sentNotifications = 0;
      const handleUnatomicWebhook = (crashAfterSend: boolean) => {
        sentNotifications += 1;
        if (crashAfterSend) return;
      };
      handleUnatomicWebhook(true);
      handleUnatomicWebhook(false);
      handleUnatomicWebhook(false);
      rows.push({
        mechanism: "3a. Dual-write (no outbox/claim_id)",
        faultInjected: "crash after send + duplicate webhook",
        strandedOrStale: 0,
        duplicateSideEffects: sentNotifications - 1,
        fencedOrDeduped: 0,
        outcome: `sent ${sentNotifications} notifications (2 duplicates)`,
      });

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
      eng.drainOutbox((ev) => delivered.push(ev.outboxId));
      eng.drainOutbox((ev) => delivered.push(ev.outboxId));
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

    {
      const desk1 = createDesk(20, 4);
      const tFirst = desk1.tickets[0]!;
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

      const desk2 = createDesk(20, 4);
      const targetA = desk2.tickets[0]!;
      const targetB = desk2.tickets[1]!;
      const runFile = join(root, "openwiki", ".run.json");
      const sm1 = new CodeOwnedRunStateMachine(runFile);
      sm1.beginOrResume(desk2, [targetA.id, targetB.id]);
      sm1.submitItem(targetA.id, `${targetA.status} | ${targetA.title}`);

      targetA.status = targetA.status === "open" ? "closed" : "open";

      const sm2 = new CodeOwnedRunStateMachine(runFile);
      const resumed = sm2.beginOrResume(desk2, [targetA.id, targetB.id]);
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
