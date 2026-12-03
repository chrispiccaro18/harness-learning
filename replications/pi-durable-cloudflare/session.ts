// A re-creation of pi-durable-cloudflare's single-writer session: one SQLite
// database per session, a single alarm armed before work is admitted,
// `requestId` receipts, and task-scoped intents committed in one transaction.
// What it copies and what it leaves out: README.md. Lesson 10c ran it, as rows
// 1a and 1b of its fault-injection matrix.
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

/** Thrown where the process would die, so a probe can reopen the database like a restarted instance. */
export class SimulatedCrashError extends Error {
  readonly completedSteps: number;
  constructor(completedSteps: number) {
    super(`Simulated process crash right after step ${completedSteps}`);
    this.name = "SimulatedCrashError";
    this.completedSteps = completedSteps;
  }
}

/**
 * `pi-durable-cloudflare` style: single-writer SQLite actor with
 *    `arm-before-admit` multiplexed alarm + transactional `requestId` receipts
 *    and task-scoped `ScheduleIntent` dedupe inside one SQLite transaction.
 */
export class SingleWriterDurableSession {
  readonly db: DatabaseSync;

  constructor(dbPath: string) {
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS alarm_slot (
        slot INTEGER PRIMARY KEY CHECK (slot = 1),
        wake_at_ms INTEGER NOT NULL,
        reason TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS command_receipts (
        request_id TEXT PRIMARY KEY,
        payload_hash TEXT NOT NULL,
        turn_id TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS turns (
        turn_id TEXT PRIMARY KEY,
        prompt TEXT NOT NULL,
        status TEXT NOT NULL,
        answer TEXT
      );
      CREATE TABLE IF NOT EXISTS schedule_intents (
        task_id TEXT PRIMARY KEY,
        action TEXT NOT NULL,
        executed_count INTEGER NOT NULL
      );
    `);
  }

  submitPrompt(opts: {
    requestId: string;
    prompt: string;
    nowMs: number;
    heartbeatMs?: number;
    order: "arm-before-admit" | "admit-before-arm";
    crashBetweenCommitAndArm?: boolean;
  }): { turnId: string; deduplicated: boolean } {
    const payloadHash = createHash("sha256").update(opts.prompt).digest("hex").slice(0, 16);
    const existing = this.db
      .prepare("SELECT payload_hash, turn_id FROM command_receipts WHERE request_id = ?")
      .get(opts.requestId) as { payload_hash: string; turn_id: string } | undefined;

    if (existing) {
      if (existing.payload_hash !== payloadHash) {
        throw new Error(`Mismatched payload for reused requestId ${opts.requestId}`);
      }
      return { turnId: existing.turn_id, deduplicated: true };
    }

    const turnId = `turn_${opts.requestId}`;
    const wakeAt = opts.nowMs + (opts.heartbeatMs ?? 60_000);

    const armAlarm = () => {
      this.db
        .prepare(
          "INSERT INTO alarm_slot(slot, wake_at_ms, reason) VALUES (1, ?, 'heartbeat') ON CONFLICT(slot) DO UPDATE SET wake_at_ms = excluded.wake_at_ms, reason = excluded.reason",
        )
        .run(wakeAt);
    };

    const commitTurn = () => {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.db
          .prepare("INSERT INTO turns(turn_id, prompt, status) VALUES (?, ?, 'placed')")
          .run(turnId, opts.prompt);
        this.db
          .prepare("INSERT INTO command_receipts(request_id, payload_hash, turn_id) VALUES (?, ?, ?)")
          .run(opts.requestId, payloadHash, turnId);
        this.db.exec("COMMIT");
      } catch (err) {
        this.db.exec("ROLLBACK");
        throw err;
      }
    };

    if (opts.order === "arm-before-admit") {
      armAlarm();
      if (opts.crashBetweenCommitAndArm) {
        throw new SimulatedCrashError(0);
      }
      commitTurn();
    } else {
      commitTurn();
      if (opts.crashBetweenCommitAndArm) {
        throw new SimulatedCrashError(0);
      }
      armAlarm();
    }

    return { turnId, deduplicated: false };
  }

  /**
   * Commit a task-scoped internal intent + effect atomically inside the DO's
   * SQLite transaction (0 internal intent-vs-effect crash window).
   */
  commitTransactionalIntent(taskId: string, action: string): { ranEffect: boolean; totalRuns: number } {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db
        .prepare("SELECT executed_count FROM schedule_intents WHERE task_id = ?")
        .get(taskId) as { executed_count: number } | undefined;
      if (row) {
        this.db.exec("COMMIT");
        return { ranEffect: false, totalRuns: row.executed_count };
      }
      this.db
        .prepare("INSERT INTO schedule_intents(task_id, action, executed_count) VALUES (?, ?, 1)")
        .run(taskId, action);
      this.db.exec("COMMIT");
      return { ranEffect: true, totalRuns: 1 };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  hasArmedAlarm(): boolean {
    const row = this.db.prepare("SELECT wake_at_ms FROM alarm_slot WHERE slot = 1").get();
    return row !== undefined;
  }

  pendingPlacedTurns(): { turn_id: string; prompt: string }[] {
    return this.db
      .prepare("SELECT turn_id, prompt FROM turns WHERE status = 'placed' ORDER BY rowid ASC")
      .all() as { turn_id: string; prompt: string }[];
  }

  /** Wakes via the armed alarm, executes any stranded `'placed'` turns, and clears idle alarm. */
  async runAlarm(runner: (prompt: string, turnId: string) => Promise<string>): Promise<{ recoveredTurns: number }> {
    if (!this.hasArmedAlarm()) return { recoveredTurns: 0 };
    const pending = this.pendingPlacedTurns();
    let recovered = 0;
    for (const t of pending) {
      const answer = await runner(t.prompt, t.turn_id);
      this.db.prepare("UPDATE turns SET status = 'done', answer = ? WHERE turn_id = ?").run(answer, t.turn_id);
      recovered += 1;
    }
    this.db.prepare("DELETE FROM alarm_slot WHERE slot = 1").run();
    return { recoveredTurns: recovered };
  }

  close(): void {
    this.db.close();
  }
}
