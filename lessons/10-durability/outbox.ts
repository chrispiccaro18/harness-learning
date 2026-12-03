// 10c's transactional outbox (c-leases-outbox.ts, design 3), after LangChain's
// open-swe: a run's checkpoint and the notifications it stages commit in one
// SQLite transaction, and webhook events are claimed by claim_id with a TTL so
// a redelivery runs once. Moved out of runtime.ts in walls step 4c; the code is
// unchanged.
import { DatabaseSync } from "node:sqlite";

/**
 * 3) `open-swe` style: checkpointed transactional `outbox` + idempotent webhook
 *    `event_claims` (`claim_id` with TTL).
 */
export class TransactionalOutboxEngine {
  readonly db: DatabaseSync;

  constructor(dbPath: string) {
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS event_claims (
        claim_id TEXT PRIMARY KEY,
        claimed_at_ms INTEGER NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        status TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS run_checkpoints (
        run_id TEXT PRIMARY KEY,
        step INTEGER NOT NULL,
        state_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS outbox (
        outbox_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        topic TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        delivered INTEGER NOT NULL DEFAULT 0
      );
    `);
  }

  /**
   * Atomic `ON CONFLICT` webhook claim (`openswe/event_claims.py`): returns true
   * only for the first live claim (or if an earlier failed/expired claim is past TTL).
   */
  claimWebhookEvent(claimId: string, nowMs: number, ttlMs = 300_000): boolean {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.db
        .prepare("SELECT expires_at_ms, status FROM event_claims WHERE claim_id = ?")
        .get(claimId) as { expires_at_ms: number; status: string } | undefined;

      if (existing && (existing.status === "completed" || existing.expires_at_ms > nowMs)) {
        this.db.exec("COMMIT");
        return false;
      }

      this.db
        .prepare(
          `INSERT INTO event_claims(claim_id, claimed_at_ms, expires_at_ms, status)
           VALUES (?, ?, ?, 'claimed')
           ON CONFLICT(claim_id) DO UPDATE SET
             claimed_at_ms = excluded.claimed_at_ms,
             expires_at_ms = excluded.expires_at_ms,
             status = 'claimed'`,
        )
        .run(claimId, nowMs, nowMs + ttlMs);
      this.db.exec("COMMIT");
      return true;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  markWebhookCompleted(claimId: string): void {
    this.db.prepare("UPDATE event_claims SET status = 'completed' WHERE claim_id = ?").run(claimId);
  }

  /**
   * Saves the run checkpoint AND stages outbound notifications in `outbox`
   * inside one SQLite transaction (`mda/rt/outbox.py`).
   */
  saveCheckpointWithOutbox(opts: {
    runId: string;
    step: number;
    state: unknown;
    outboxEvents: { outboxId: string; topic: string; payload: unknown }[];
  }): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          `INSERT INTO run_checkpoints(run_id, step, state_json)
           VALUES (?, ?, ?)
           ON CONFLICT(run_id) DO UPDATE SET step = excluded.step, state_json = excluded.state_json`,
        )
        .run(opts.runId, opts.step, JSON.stringify(opts.state));

      const insertOutbox = this.db.prepare(
        `INSERT OR IGNORE INTO outbox(outbox_id, run_id, topic, payload_json, delivered)
         VALUES (?, ?, ?, ?, 0)`,
      );
      for (const ev of opts.outboxEvents) {
        insertOutbox.run(ev.outboxId, opts.runId, ev.topic, JSON.stringify(ev.payload));
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  getCheckpoint<T>(runId: string): { step: number; state: T } | null {
    const row = this.db
      .prepare("SELECT step, state_json FROM run_checkpoints WHERE run_id = ?")
      .get(runId) as { step: number; state_json: string } | undefined;
    return row ? { step: row.step, state: JSON.parse(row.state_json) as T } : null;
  }

  drainOutbox(
    deliver: (ev: { outboxId: string; runId: string; topic: string; payload: unknown }) => void,
  ): number {
    const pending = this.db
      .prepare("SELECT outbox_id, run_id, topic, payload_json FROM outbox WHERE delivered = 0 ORDER BY rowid ASC")
      .all() as { outbox_id: string; run_id: string; topic: string; payload_json: string }[];
    let count = 0;
    for (const row of pending) {
      deliver({
        outboxId: row.outbox_id,
        runId: row.run_id,
        topic: row.topic,
        payload: JSON.parse(row.payload_json),
      });
      this.db.prepare("UPDATE outbox SET delivered = 1 WHERE outbox_id = ?").run(row.outbox_id);
      count += 1;
    }
    return count;
  }

  close(): void {
    this.db.close();
  }
}
