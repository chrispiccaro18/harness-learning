// A re-creation of orca's SQLite Dispatch / Mailbox: messages deduplicated by
// `msg_id`, and only the pane that owns a dispatch may drain or settle it.
// What it copies and what it leaves out: README.md. Lesson 10d ran it against
// noodle's control plane.
import { DatabaseSync } from "node:sqlite";

/**
 * `stablyai/orca` style SQLite Dispatch / Mailbox coordinator:
 * - Atomic `msg_id` deduplication in `mailbox`
 * - Strict pane-identity completion authority (`settleDispatch` rejects completion
 *   from any `paneId` other than the active dispatch's owning pane).
 */
export class OrcaDispatchMailbox {
  readonly db: DatabaseSync;

  constructor(dbPath: string) {
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS dispatches (
        dispatch_id TEXT PRIMARY KEY,
        pane_id TEXT NOT NULL,
        status TEXT NOT NULL,
        result TEXT
      );
      CREATE TABLE IF NOT EXISTS mailbox (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        dispatch_id TEXT NOT NULL,
        msg_id TEXT NOT NULL UNIQUE,
        mode TEXT NOT NULL,
        text TEXT NOT NULL,
        delivered INTEGER NOT NULL DEFAULT 0
      );
    `);
  }

  createDispatch(dispatchId: string, paneId: string): void {
    this.db
      .prepare("INSERT INTO dispatches(dispatch_id, pane_id, status) VALUES (?, ?, 'active')")
      .run(dispatchId, paneId);
  }

  sendMail(opts: {
    dispatchId: string;
    msgId: string;
    mode: "steer" | "queue";
    text: string;
  }): { inserted: boolean } {
    const res = this.db
      .prepare(
        "INSERT OR IGNORE INTO mailbox(dispatch_id, msg_id, mode, text, delivered) VALUES (?, ?, ?, ?, 0)",
      )
      .run(opts.dispatchId, opts.msgId, opts.mode, opts.text);
    return { inserted: Number(res.changes) > 0 };
  }

  drainMail(dispatchId: string, paneId: string): { msgId: string; mode: string; text: string }[] {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const d = this.db
        .prepare("SELECT pane_id, status FROM dispatches WHERE dispatch_id = ?")
        .get(dispatchId) as { pane_id: string; status: string } | undefined;
      if (!d || d.pane_id !== paneId || d.status !== "active") {
        throw new Error(`PaneAuthorityError: pane ${paneId} does not own active dispatch ${dispatchId}`);
      }
      const rows = this.db
        .prepare(
          "SELECT seq, msg_id, mode, text FROM mailbox WHERE dispatch_id = ? AND delivered = 0 ORDER BY seq ASC",
        )
        .all(dispatchId) as { seq: number; msg_id: string; mode: string; text: string }[];
      const mark = this.db.prepare("UPDATE mailbox SET delivered = 1 WHERE seq = ?");
      for (const r of rows) mark.run(r.seq);
      this.db.exec("COMMIT");
      return rows.map((r) => ({ msgId: r.msg_id, mode: r.mode, text: r.text }));
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  settleDispatch(dispatchId: string, callerPaneId: string, result: string): void {
    const d = this.db
      .prepare("SELECT pane_id, status FROM dispatches WHERE dispatch_id = ?")
      .get(dispatchId) as { pane_id: string; status: string } | undefined;
    if (!d) throw new Error(`Unknown dispatch ${dispatchId}`);
    if (d.pane_id !== callerPaneId) {
      throw new Error(
        `PaneAuthorityError: caller pane '${callerPaneId}' cannot settle dispatch '${dispatchId}' owned by '${d.pane_id}'`,
      );
    }
    if (d.status !== "active") {
      throw new Error(`Dispatch ${dispatchId} is already ${d.status}`);
    }
    this.db
      .prepare("UPDATE dispatches SET status = 'settled', result = ? WHERE dispatch_id = ?")
      .run(result, dispatchId);
  }

  close(): void {
    this.db.close();
  }
}
