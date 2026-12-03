// Lesson 10's coordination and steering primitives, for c-leases-outbox.ts and
// d-steering.ts. Walls step 4b moved 10a's and 10b's mechanisms to their own
// files (checkpoints.ts, durable-run.ts, tool-boundary.ts, interrupt.ts) and
// the shared usage helpers to usage.ts; step 4c splits what's left.
//
// Everything here is built for the first time in Lesson 10, so it lives in
// `lessons/10-durability/` rather than `kit/`. Uses erasable TypeScript only,
// Node 26 built-ins (including `node:sqlite`), and plugs into `kit/anthropic`'s
// `Model` seam so offline scripted models and live Claude runs share one codepath.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import type Anthropic from "@anthropic-ai/sdk";
import type { Desk } from "../../envs/desk/desk.ts";
import { isToolUse, textOf } from "../../kit/anthropic/blocks.ts";
import { MODEL } from "../../kit/anthropic/client.ts";
import type { Model } from "../../kit/anthropic/fakes.ts";
import { addResponseUsage, emptyUsage, type UsageTotals } from "./usage.ts";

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

/**
 * 4) `openwiki` style: code-owned `.run.json` state machine with SHA-256 source
 *    fingerprint drift invalidation + inverted-control lifecycle tools.
 */
export function computeDeskFingerprint(desk: Desk, filterCustomer?: string): string {
  const hash = createHash("sha256");
  const tickets = [...desk.tickets]
    .filter((t) => !filterCustomer || t.customer === filterCustomer)
    .sort((a, b) => a.id.localeCompare(b.id));
  for (const t of tickets) {
    hash.update(`${t.id}|${t.customer}|${t.status}|${t.kind}|${t.area}|${t.opened}|${t.title}|${t.body}\n`);
  }
  return hash.digest("hex");
}

export type RunManifestState = {
  phase: "planning" | "authoring" | "finished";
  sourceFingerprint: string;
  items: string[];
  completed: Record<string, string>;
  driftResets: number;
};

export class CodeOwnedRunStateMachine {
  readonly runFile: string;
  readonly filterCustomer?: string;

  constructor(runFile: string, filterCustomer?: string) {
    this.runFile = runFile;
    this.filterCustomer = filterCustomer;
  }

  beginOrResume(desk: Desk, plannedItems: string[]): {
    state: RunManifestState;
    resumed: boolean;
    driftInvalidated: boolean;
  } {
    const currentFp = computeDeskFingerprint(desk, this.filterCustomer);
    mkdirSync(join(this.runFile, ".."), { recursive: true });

    if (existsSync(this.runFile)) {
      const saved = JSON.parse(readFileSync(this.runFile, "utf8")) as RunManifestState;
      if (saved.sourceFingerprint !== currentFp) {
        // Underlying source data drifted while paused -> reset stale progress!
        const resetState: RunManifestState = {
          phase: "authoring",
          sourceFingerprint: currentFp,
          items: plannedItems,
          completed: {},
          driftResets: saved.driftResets + 1,
        };
        writeFileSync(this.runFile, JSON.stringify(resetState, null, 2));
        return { state: resetState, resumed: true, driftInvalidated: true };
      }
      return { state: saved, resumed: true, driftInvalidated: false };
    }

    const fresh: RunManifestState = {
      phase: "authoring",
      sourceFingerprint: currentFp,
      items: plannedItems,
      completed: {},
      driftResets: 0,
    };
    writeFileSync(this.runFile, JSON.stringify(fresh, null, 2));
    return { state: fresh, resumed: false, driftInvalidated: false };
  }

  readState(): RunManifestState {
    return JSON.parse(readFileSync(this.runFile, "utf8")) as RunManifestState;
  }

  nextItem(): { item: string | null; remaining: number } {
    const state = this.readState();
    const pending = state.items.filter((id) => !Object.hasOwn(state.completed, id));
    return { item: pending[0] ?? null, remaining: pending.length };
  }

  submitItem(item: string, summary: string): { accepted: boolean; remaining: number } {
    const state = this.readState();
    if (!state.items.includes(item)) {
      throw new Error(`Item ${item} is not in the active .run.json manifest (${state.items.join(", ")})`);
    }
    state.completed[item] = summary;
    writeFileSync(this.runFile, JSON.stringify(state, null, 2));
    const remaining = state.items.filter((id) => !Object.hasOwn(state.completed, id)).length;
    return { accepted: true, remaining };
  }

  finish(desk: Desk): { ok: boolean; driftDetectedAtFinish: boolean; completed: Record<string, string> } {
    const state = this.readState();
    const missing = state.items.filter((id) => !Object.hasOwn(state.completed, id));
    if (missing.length > 0) {
      throw new Error(`Cannot finish run: unresolved items remain (${missing.join(", ")})`);
    }
    const nowFp = computeDeskFingerprint(desk, this.filterCustomer);
    if (nowFp !== state.sourceFingerprint) {
      state.phase = "planning";
      state.sourceFingerprint = nowFp;
      state.completed = {};
      state.driftResets += 1;
      writeFileSync(this.runFile, JSON.stringify(state, null, 2));
      return { ok: false, driftDetectedAtFinish: true, completed: {} };
    }
    state.phase = "finished";
    writeFileSync(this.runFile, JSON.stringify(state, null, 2));
    return { ok: true, driftDetectedAtFinish: false, completed: state.completed };
  }
}

export const RUN_LIFECYCLE_TOOLS: Anthropic.Tool[] = [
  {
    name: "lifecycle_next",
    description:
      "Fetch the next unfinished ticket ID from the code-owned durable `.run.json` queue, or 'DONE' when all items are submitted.",
    input_schema: { type: "object", properties: {}, required: [], additionalProperties: false },
    strict: true,
  },
  {
    name: "lifecycle_submit",
    description:
      "Persist a verified one-line finding (`<status> | <area> | <title>`) for the current ticket ID into `.run.json`.",
    input_schema: {
      type: "object",
      properties: {
        ticket_id: { type: "string", description: "Ticket ID from lifecycle_next, e.g. T-0001" },
        summary: { type: "string", description: "Concise finding: <status> | <area> | <title>" },
      },
      required: ["ticket_id", "summary"],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: "lifecycle_finish",
    description:
      "Verify all planned items are submitted and source fingerprint has not drifted, then finalize `.run.json`.",
    input_schema: { type: "object", properties: {}, required: [], additionalProperties: false },
    strict: true,
  },
];

// ── 10d: Mid-run steering, protocol validation & durable control planes ─────

export type TranscriptValidation = {
  valid: boolean;
  violations: string[];
  thinkingBlocksPreserved: boolean;
};

/**
 * Verifies Anthropic Messages API transcript invariants:
 * 1. First message is `role: "user"`.
 * 2. Every `assistant` turn containing `tool_use` blocks is immediately followed
 *    by a `role: "user"` turn whose leading blocks are `tool_result`s matching
 *    every `tool_use.id` in call order.
 * 3. No adjacent `role: "user"` turns (`user` -> `user`) and no `role: "system"`
 *    immediately after `assistant`.
 * 4. Signed `thinking` blocks in `assistant` turns remain intact.
 */
export function validateTranscript(messages: Anthropic.MessageParam[]): TranscriptValidation {
  const violations: string[] = [];
  let thinkingBlocksPreserved = true;

  if (messages.length === 0) {
    return { valid: false, violations: ["empty transcript"], thinkingBlocksPreserved };
  }
  if (messages[0]!.role !== "user") {
    violations.push(`messages[0] must be role 'user', got '${messages[0]!.role}'`);
  }

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    const next = messages[i + 1];

    if (i > 0) {
      const prev = messages[i - 1]!;
      if (prev.role === "user" && msg.role === "user") {
        violations.push(`adjacent user messages at indices ${i - 1} and ${i}`);
      }
      if (prev.role === "assistant" && msg.role === "assistant") {
        violations.push(`adjacent assistant messages at indices ${i - 1} and ${i}`);
      }
      if ((msg.role as string) === "system" && prev.role !== "user") {
        violations.push(`mid-conversation system message at index ${i} must follow user, got ${prev.role}`);
      }
    }

    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      for (const b of msg.content) {
        if (b.type === "thinking") {
          const sig = (b as { signature?: unknown }).signature;
          if (typeof sig !== "string" || sig.length === 0) thinkingBlocksPreserved = false;
        }
      }
      const toolUses = msg.content.filter(
        (b): b is Anthropic.ToolUseBlock => b.type === "tool_use",
      );
      if (toolUses.length > 0) {
        if (!next || next.role !== "user") {
          violations.push(
            `assistant tool_use at index ${i} must be followed immediately by user tool_result, got ${next?.role ?? "end"}`,
          );
          continue;
        }
        if (!Array.isArray(next.content)) {
          violations.push(
            `user message at index ${i + 1} after tool_use carries string content instead of tool_result blocks`,
          );
          continue;
        }
        for (let k = 0; k < toolUses.length; k++) {
          const block = next.content[k];
          if (!block || block.type !== "tool_result") {
            violations.push(
              `user message at index ${i + 1} block[${k}] must be tool_result for ${toolUses[k]!.id}, got ${block?.type ?? "missing"}`,
            );
          } else if (block.tool_use_id !== toolUses[k]!.id) {
            violations.push(
              `tool_result order/id mismatch at index ${i + 1} block[${k}]: expected ${toolUses[k]!.id}, got ${block.tool_use_id}`,
            );
          }
        }
      }
    }
  }

  return { valid: violations.length === 0, violations, thinkingBlocksPreserved };
}

export type SteeringMode = "naive-push" | "steer" | "queue-racy" | "queue-safe";

export type SteerRunOutcome = {
  mode: SteeringMode;
  reason: string;
  answer: string;
  answers: string[];
  messages: Anthropic.MessageParam[];
  deliveredFollowUps: string[];
  strandedFollowUps: string[];
  validation: TranscriptValidation;
  apiError?: string;
  usage: UsageTotals;
};

/**
 * Runs an async agent loop while follow-up user messages can arrive mid-model
 * or mid-tool execution:
 * - `naive-push`: mutates `messages` in-place on arrival -> breaks `tool_use` -> `tool_result` adjacency!
 * - `steer`: buffers in-flight arrivals and drains them right after `tool_result` blocks settle
 *   (in the same `user` message after all `tool_result`s), plus atomic drain-before-exit on `end_turn`.
 * - `queue-racy`: holds follow-ups until `end_turn`, but snapshots the queue *before* the final
 *   `end_turn` call (`SteerRace.tla` unclosed exit race -> late arrivals during final generation are stranded!).
 * - `queue-safe`: holds follow-ups until `end_turn` and atomically drains the inbox inside the
 *   exit check so messages arriving while `end_turn` was in flight immediately continue the loop.
 */
export function startSteerableRun(opts: {
  mode: SteeringMode;
  model: Model;
  modelId?: string;
  prompt: string;
  system?: string;
  tools: Anthropic.ToolUnion[];
  execute: (call: Anthropic.ToolUseBlock) => Promise<string> | string;
  maxTurns?: number;
  onToolStart?: (call: Anthropic.ToolUseBlock, turn: number) => void | Promise<void>;
  onModelStart?: (turn: number) => void | Promise<void>;
}): {
  pushUserFollowUp: (text: string) => void;
  done: Promise<SteerRunOutcome>;
} {
  const messages: Anthropic.MessageParam[] = [{ role: "user", content: opts.prompt }];
  const inbox: string[] = [];
  const deliveredFollowUps: string[] = [];

  const pushUserFollowUp = (text: string): void => {
    if (opts.mode === "naive-push") {
      messages.push({ role: "user", content: text });
      deliveredFollowUps.push(text);
      return;
    }
    inbox.push(text);
  };

  const drainInbox = (): string[] => {
    if (inbox.length === 0) return [];
    const batch = inbox.splice(0, inbox.length);
    deliveredFollowUps.push(...batch);
    return batch;
  };

  const done = (async (): Promise<SteerRunOutcome> => {
    const usage = emptyUsage();
    const t0 = performance.now();
    const answers: string[] = [];
    let reason = "max_turns";
    let apiError: string | undefined;

    for (let turn = 1; turn <= (opts.maxTurns ?? 16); turn++) {
      // In `queue-racy`, snapshot whether queue had items *before* `model()` runs,
      // missing follow-ups that arrive while the `end_turn` generation is in flight!
      const preCallQueueSnapshot = inbox.length;
      await opts.onModelStart?.(turn);

      let response: Anthropic.Message;
      try {
        response = await opts.model({
          model: opts.modelId ?? MODEL,
          max_tokens: 16000,
          ...(opts.system === undefined ? {} : { system: opts.system }),
          tools: opts.tools,
          messages: structuredClone(messages),
        });
      } catch (err) {
        apiError = (err as Error).message;
        reason = "api_protocol_error";
        break;
      }

      messages.push({ role: "assistant", content: response.content });
      const calls = response.content.filter(isToolUse);

      if (response.stop_reason !== "tool_use" || calls.length === 0) {
        addResponseUsage(usage, response, 0, 0);
        const txt = textOf(response);
        if (txt) answers.push(txt);

        if (opts.mode === "queue-racy") {
          // Bug modeled by SteerRace.tla: only drains if queue was already non-empty
          // before the closing generation started; arrivals during the closing turn get stranded!
          if (preCallQueueSnapshot > 0) {
            const drained = inbox.splice(0, preCallQueueSnapshot);
            deliveredFollowUps.push(...drained);
            messages.push({ role: "user", content: drained.join("\n\n") });
            continue;
          }
          reason = response.stop_reason ?? "end_turn";
          break;
        }

        if (opts.mode === "steer" || opts.mode === "queue-safe") {
          // Atomic drain-before-exit closes SteerRace.tla's loop-exit race window.
          const late = drainInbox();
          if (late.length > 0) {
            messages.push({ role: "user", content: late.join("\n\n") });
            continue;
          }
        }

        reason = response.stop_reason ?? "end_turn";
        break;
      }

      const results: Anthropic.ContentBlockParam[] = [];
      let errors = 0;
      for (const call of calls) {
        await opts.onToolStart?.(call, turn);
        try {
          const out = await opts.execute(call);
          results.push({ type: "tool_result", tool_use_id: call.id, content: out });
        } catch (err) {
          errors += 1;
          results.push({
            type: "tool_result",
            tool_use_id: call.id,
            content: (err as Error).message,
            is_error: true,
          });
        }
      }

      addResponseUsage(usage, response, calls.length, errors);

      if (opts.mode === "steer") {
        // Drain steered user follow-ups right after all tool_result blocks in this user turn.
        const steered = drainInbox();
        for (const text of steered) {
          results.push({ type: "text", text: `[User follow-up]: ${text}` });
        }
      }

      messages.push({ role: "user", content: results });
    }

    usage.ms = Math.round(performance.now() - t0);
    return {
      mode: opts.mode,
      reason,
      answer: answers.at(-1) ?? "",
      answers,
      messages,
      deliveredFollowUps,
      strandedFollowUps: [...inbox],
      validation: validateTranscript(messages),
      ...(apiError ? { apiError } : {}),
      usage,
    };
  })();

  return { pushUserFollowUp, done };
}
