// A re-creation of noodle's file-backed control plane: commands appended to
// `control.ndjson` under a lock, an ack log as the replay cursor, and a PID
// record for adopting a live worker after a restart. What it copies and what it
// leaves out: README.md. Lesson 10d ran it against orca's mailbox.
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * `poteto/noodle` style file-backed control plane:
 * - Exclusive lockfile (`O_EXCL`) around appends to `control.ndjson`
 * - Deterministic SHA-256 command IDs if omitted
 * - `control-ack.ndjson` + `lastAppliedSeq` cursor for crash-idempotent replay
 * - `process.json` PID liveness check + adoption (noting adopted external CLIs
 *   lose stdin pipes and must read `control.ndjson` rather than stdin).
 */
export type NoodleControlCommand = {
  id: string;
  seq: number;
  mode: "steer" | "queue";
  text: string;
};

export class NoodleFileControlPlane {
  readonly dir: string;
  readonly controlFile: string;
  readonly ackFile: string;
  readonly lockFile: string;
  readonly processFile: string;

  constructor(dir: string) {
    mkdirSync(dir, { recursive: true });
    this.dir = dir;
    this.controlFile = join(dir, "control.ndjson");
    this.ackFile = join(dir, "control-ack.ndjson");
    this.lockFile = join(dir, "control.lock");
    this.processFile = join(dir, "process.json");
  }

  private withLock<T>(fn: () => T): T {
    const fd = openSync(this.lockFile, "wx");
    try {
      return fn();
    } finally {
      closeSync(fd);
      unlinkSync(this.lockFile);
    }
  }

  appendCommand(opts: { id?: string; mode: "steer" | "queue"; text: string }): NoodleControlCommand {
    return this.withLock(() => {
      const existing = existsSync(this.controlFile)
        ? readFileSync(this.controlFile, "utf8").split("\n").filter(Boolean)
        : [];
      const seq = existing.length + 1;
      const id =
        opts.id ??
        createHash("sha256").update(`${opts.mode}:${opts.text}`).digest("hex").slice(0, 16);
      const cmd: NoodleControlCommand = { id, seq, mode: opts.mode, text: opts.text };
      appendFileSync(this.controlFile, `${JSON.stringify(cmd)}\n`);
      return cmd;
    });
  }

  drainUnprocessed(): NoodleControlCommand[] {
    if (!existsSync(this.controlFile)) return [];
    const ackedIds = new Set<string>();
    let lastSeq = 0;
    if (existsSync(this.ackFile)) {
      for (const line of readFileSync(this.ackFile, "utf8").split("\n").filter(Boolean)) {
        const ack = JSON.parse(line) as { id: string; seq: number };
        ackedIds.add(ack.id);
        if (ack.seq > lastSeq) lastSeq = ack.seq;
      }
    }

    const fresh: NoodleControlCommand[] = [];
    for (const line of readFileSync(this.controlFile, "utf8").split("\n").filter(Boolean)) {
      const cmd = JSON.parse(line) as NoodleControlCommand;
      if (cmd.seq <= lastSeq) continue;
      if (ackedIds.has(cmd.id)) {
        appendFileSync(this.ackFile, `${JSON.stringify({ id: cmd.id, seq: cmd.seq, deduped: true })}\n`);
        continue;
      }
      ackedIds.add(cmd.id);
      fresh.push(cmd);
      appendFileSync(this.ackFile, `${JSON.stringify({ id: cmd.id, seq: cmd.seq, deduped: false })}\n`);
    }
    return fresh;
  }

  writeProcessRecord(pid: number, hasStdinPipe: boolean): void {
    writeFileSync(this.processFile, JSON.stringify({ pid, hasStdinPipe }, null, 2));
  }

  reconcileProcess(): { alive: boolean; pid: number; adoptedStdinSteerable: boolean } {
    const rec = JSON.parse(readFileSync(this.processFile, "utf8")) as { pid: number };
    let alive = false;
    try {
      process.kill(rec.pid, 0);
      alive = true;
    } catch (err) {
      alive = (err as NodeJS.ErrnoException).code === "EPERM";
    }
    // Adopted subprocesses across orchestrator restarts lose parent->child stdin FD (`NoopController`).
    return { alive, pid: rec.pid, adoptedStdinSteerable: false };
  }
}
