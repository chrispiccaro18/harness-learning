// 10c's fenced SQL queue (c-leases-outbox.ts, design 2), after earendil-works'
// absurd: a worker leases a task, an expired lease is swept by the next worker
// and its lease_epoch goes up, and a late write from the old worker is rejected
// with StaleLeaseError. Its code, AB002, is borrowed from absurd, whose SQL
// raises AB002 when a run that has already failed tries to save a checkpoint.
// Moved out of runtime.ts in walls step 4c; the code is unchanged.
import { DatabaseSync } from "node:sqlite";

// ── 10c: Leases, transactional outbox & code-owned state machines ────────────

/**
 * 2) `absurd` style: SQL queue + monotonically fenced `lease_epoch` (`AB002`).
 *    Expired leases are swept by the next worker, incrementing `lease_epoch`;
 *    any late checkpoint or completion from a zombie worker with an older
 *    `lease_epoch` is deterministically rejected.
 */
export class StaleLeaseError extends Error {
  readonly code = "AB002";
  readonly taskId: string;
  readonly attemptedEpoch: number;
  readonly currentEpoch: number;
  constructor(taskId: string, attemptedEpoch: number, currentEpoch: number) {
    super(`AB002: stale lease on ${taskId} (worker epoch ${attemptedEpoch} < current epoch ${currentEpoch})`);
    this.name = "StaleLeaseError";
    this.taskId = taskId;
    this.attemptedEpoch = attemptedEpoch;
    this.currentEpoch = currentEpoch;
  }
}

export type ClaimedLease = {
  taskId: string;
  payload: string;
  workerId: string;
  leaseEpoch: number;
  expiresAtMs: number;
};

export class SqlFencedQueue {
  readonly db: DatabaseSync;

  constructor(dbPath: string) {
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS queue_tasks (
        task_id TEXT PRIMARY KEY,
        payload TEXT NOT NULL,
        status TEXT NOT NULL,
        lease_epoch INTEGER NOT NULL DEFAULT 0,
        owner_worker TEXT,
        lease_expires_ms INTEGER NOT NULL DEFAULT 0,
        result TEXT
      );
      CREATE TABLE IF NOT EXISTS task_checkpoints (
        task_id TEXT NOT NULL,
        step_name TEXT NOT NULL,
        state_json TEXT NOT NULL,
        written_epoch INTEGER NOT NULL,
        PRIMARY KEY (task_id, step_name)
      );
    `);
  }

  enqueue(taskId: string, payload: string): void {
    this.db
      .prepare(
        "INSERT INTO queue_tasks(task_id, payload, status, lease_epoch, lease_expires_ms) VALUES (?, ?, 'pending', 0, 0)",
      )
      .run(taskId, payload);
  }

  claimTask(workerId: string, nowMs: number, leaseTtlMs: number): ClaimedLease | null {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db
        .prepare(
          `SELECT task_id, payload, lease_epoch
           FROM queue_tasks
           WHERE status = 'pending' OR (status = 'claimed' AND lease_expires_ms <= ?)
           ORDER BY rowid ASC LIMIT 1`,
        )
        .get(nowMs) as { task_id: string; payload: string; lease_epoch: number } | undefined;

      if (!row) {
        this.db.exec("COMMIT");
        return null;
      }

      const nextEpoch = row.lease_epoch + 1;
      const expiresAtMs = nowMs + leaseTtlMs;
      this.db
        .prepare(
          `UPDATE queue_tasks
           SET status = 'claimed', lease_epoch = ?, owner_worker = ?, lease_expires_ms = ?
           WHERE task_id = ?`,
        )
        .run(nextEpoch, workerId, expiresAtMs, row.task_id);
      this.db.exec("COMMIT");
      return {
        taskId: row.task_id,
        payload: row.payload,
        workerId,
        leaseEpoch: nextEpoch,
        expiresAtMs,
      };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  getCheckpoint<T>(taskId: string, stepName: string): T | undefined {
    const row = this.db
      .prepare("SELECT state_json FROM task_checkpoints WHERE task_id = ? AND step_name = ?")
      .get(taskId, stepName) as { state_json: string } | undefined;
    return row ? (JSON.parse(row.state_json) as T) : undefined;
  }

  /** Atomically validates `leaseEpoch`, writes step checkpoint, and extends lease TTL. */
  setCheckpointState(
    taskId: string,
    leaseEpoch: number,
    stepName: string,
    state: unknown,
    nowMs: number,
    extendTtlMs: number,
  ): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const task = this.db
        .prepare("SELECT status, lease_epoch FROM queue_tasks WHERE task_id = ?")
        .get(taskId) as { status: string; lease_epoch: number } | undefined;
      if (!task) throw new Error(`Unknown task ${taskId}`);
      if (task.status === "completed" || task.lease_epoch !== leaseEpoch) {
        throw new StaleLeaseError(taskId, leaseEpoch, task.lease_epoch);
      }
      this.db
        .prepare(
          `INSERT INTO task_checkpoints(task_id, step_name, state_json, written_epoch)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(task_id, step_name) DO UPDATE SET
             state_json = excluded.state_json,
             written_epoch = excluded.written_epoch`,
        )
        .run(taskId, stepName, JSON.stringify(state), leaseEpoch);
      this.db
        .prepare("UPDATE queue_tasks SET lease_expires_ms = ? WHERE task_id = ?")
        .run(nowMs + extendTtlMs, taskId);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  completeRun(taskId: string, leaseEpoch: number, result: string): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const task = this.db
        .prepare("SELECT status, lease_epoch FROM queue_tasks WHERE task_id = ?")
        .get(taskId) as { status: string; lease_epoch: number } | undefined;
      if (!task) throw new Error(`Unknown task ${taskId}`);
      if (task.status === "completed" || task.lease_epoch !== leaseEpoch) {
        throw new StaleLeaseError(taskId, leaseEpoch, task.lease_epoch);
      }
      this.db
        .prepare("UPDATE queue_tasks SET status = 'completed', result = ? WHERE task_id = ?")
        .run(result, taskId);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  getTask(taskId: string): { status: string; leaseEpoch: number; ownerWorker: string | null; result: string | null } {
    const r = this.db
      .prepare("SELECT status, lease_epoch, owner_worker, result FROM queue_tasks WHERE task_id = ?")
      .get(taskId) as {
      status: string;
      lease_epoch: number;
      owner_worker: string | null;
      result: string | null;
    };
    return {
      status: r.status,
      leaseEpoch: r.lease_epoch,
      ownerWorker: r.owner_worker,
      result: r.result,
    };
  }

  close(): void {
    this.db.close();
  }
}
