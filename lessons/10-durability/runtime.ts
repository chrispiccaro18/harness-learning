// Shared durability & async-run primitives for Lesson 10.
//
// Everything here is built for the first time in Lesson 10, so it lives in
// `lessons/10-durability/` rather than `kit/`. Uses erasable TypeScript only,
// Node 26 built-ins (including `node:sqlite`), and plugs into `kit/anthropic`'s
// `Model` seam so offline scripted models and live Claude runs share one codepath.
import { createHash } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import type Anthropic from "@anthropic-ai/sdk";
import type { Desk } from "../../envs/desk/desk.ts";
import { isToolUse, textOf } from "../../kit/anthropic/blocks.ts";
import { MODEL } from "../../kit/anthropic/client.ts";
import { type Model, recording } from "../../kit/anthropic/fakes.ts";
import type { ExecuteBlocks } from "../../kit/anthropic/loop.ts";
import { promptTokens } from "../../kit/anthropic/measure.ts";
import { newTraceFile, type TraceEnv } from "../../kit/anthropic/trace.ts";
import { cost } from "../../kit/anthropic/usage.ts";

// ── Shared usage & trace helpers ────────────────────────────────────────────

export type UsageTotals = {
  turns: number;
  calls: number;
  errors: number;
  firstInput: number;
  input: number;
  cacheWrite: number;
  cacheRead: number;
  output: number;
  cost: number;
  ms: number;
};

export function emptyUsage(): UsageTotals {
  return {
    turns: 0,
    calls: 0,
    errors: 0,
    firstInput: 0,
    input: 0,
    cacheWrite: 0,
    cacheRead: 0,
    output: 0,
    cost: 0,
    ms: 0,
  };
}

export function addResponseUsage(
  stats: UsageTotals,
  response: Anthropic.Message,
  callCount: number,
  errorCount: number,
): void {
  const u = response.usage;
  const p = promptTokens(u);
  if (stats.turns === 0) stats.firstInput = p;
  stats.turns += 1;
  stats.calls += callCount;
  stats.errors += errorCount;
  stats.input += p;
  stats.cacheWrite += u.cache_creation_input_tokens ?? 0;
  stats.cacheRead += u.cache_read_input_tokens ?? 0;
  stats.output += u.output_tokens;
  stats.cost += cost(u, response.model) ?? 0;
}

export function sumUsage(items: UsageTotals[]): UsageTotals {
  const out = emptyUsage();
  for (const s of items) {
    if (out.firstInput === 0 && s.firstInput > 0) out.firstInput = s.firstInput;
    out.turns += s.turns;
    out.calls += s.calls;
    out.errors += s.errors;
    out.input += s.input;
    out.cacheWrite += s.cacheWrite;
    out.cacheRead += s.cacheRead;
    out.output += s.output;
    out.cost += s.cost;
    out.ms += s.ms;
  }
  return out;
}

export function wrapRecordedModel(
  base: Model,
  label: string,
  env: TraceEnv,
  record = true,
): { model: Model; trace: string } {
  if (!record) return { model: base, trace: "" };
  const trace = newTraceFile(label);
  return { model: recording(base, trace, { env }), trace };
}

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// ── 10a: Persistence shapes & tunable durability ────────────────────────────

export type PersistenceShape = "jsonl-replay" | "full-snapshots" | "delta-periodic";
export type DurabilityMode = "sync" | "async" | "exit";

export type LoadedCheckpoint = {
  step: number;
  messages: Anthropic.MessageParam[];
  coldResumeMs: number;
};

export type CheckpointStore = {
  readonly shape: PersistenceShape;
  writeStep: (
    step: number,
    allMessages: Anthropic.MessageParam[],
    deltaMessages: Anthropic.MessageParam[],
  ) => void;
  loadCold: () => LoadedCheckpoint;
  cumulativeBytesWritten: () => number;
  retainedBytesOnDisk: () => number;
  writeOps: () => number;
};

function dirBytes(dir: string): number {
  if (!existsSync(dir)) return 0;
  let total = 0;
  for (const name of readdirSync(dir)) {
    const st = statSync(join(dir, name));
    if (st.isFile()) total += st.size;
  }
  return total;
}

/**
 * 01-resume style append-only JSONL log: each step appends only the new
 * messages added on that turn. Storage grows O(N); cold resume parses every
 * line from step 0..N.
 */
export function createJsonlReplayStore(dir: string): CheckpointStore {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "replay.jsonl");
  let bytesWritten = 0;
  let ops = 0;

  return {
    shape: "jsonl-replay",
    writeStep(step, _allMessages, deltaMessages) {
      let chunk = "";
      for (const message of deltaMessages) {
        chunk += `${JSON.stringify({ step, message })}\n`;
      }
      const buf = Buffer.from(chunk, "utf8");
      appendFileSync(file, buf);
      bytesWritten += buf.byteLength;
      ops += 1;
    },
    loadCold() {
      const t0 = performance.now();
      if (!existsSync(file)) return { step: 0, messages: [], coldResumeMs: performance.now() - t0 };
      const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
      const messages: Anthropic.MessageParam[] = [];
      let step = 0;
      for (const line of lines) {
        const parsed = JSON.parse(line) as { step: number; message: Anthropic.MessageParam };
        if (parsed.step > step) step = parsed.step;
        messages.push(parsed.message);
      }
      return { step, messages, coldResumeMs: performance.now() - t0 };
    },
    cumulativeBytesWritten: () => bytesWritten,
    retainedBytesOnDisk: () => dirBytes(dir),
    writeOps: () => ops,
  };
}

/**
 * Full per-step state snapshots (standard checkpointer without DeltaChannel):
 * writes the entire `messages` array at step `s` to `step-<s>.json` + pointer
 * `latest.json`. Cumulative bytes written and retained history grow O(N²);
 * cold resume reads only the single latest snapshot file.
 */
export function createFullSnapshotStore(dir: string): CheckpointStore {
  mkdirSync(dir, { recursive: true });
  const pointerFile = join(dir, "latest.json");
  let bytesWritten = 0;
  let ops = 0;

  return {
    shape: "full-snapshots",
    writeStep(step, allMessages) {
      const snapName = `step-${String(step).padStart(4, "0")}.json`;
      const snapBuf = Buffer.from(JSON.stringify({ step, messages: allMessages }), "utf8");
      writeFileSync(join(dir, snapName), snapBuf);
      const ptrBuf = Buffer.from(JSON.stringify({ step, file: snapName }), "utf8");
      writeFileSync(pointerFile, ptrBuf);
      bytesWritten += snapBuf.byteLength + ptrBuf.byteLength;
      ops += 1;
    },
    loadCold() {
      const t0 = performance.now();
      if (!existsSync(pointerFile)) return { step: 0, messages: [], coldResumeMs: performance.now() - t0 };
      const ptr = JSON.parse(readFileSync(pointerFile, "utf8")) as { step: number; file: string };
      const snap = JSON.parse(readFileSync(join(dir, ptr.file), "utf8")) as {
        step: number;
        messages: Anthropic.MessageParam[];
      };
      return { step: snap.step, messages: snap.messages, coldResumeMs: performance.now() - t0 };
    },
    cumulativeBytesWritten: () => bytesWritten,
    retainedBytesOnDisk: () => dirBytes(dir),
    writeOps: () => ops,
  };
}

/**
 * LangGraph `DeltaChannel`-inspired hybrid: appends per-step message deltas to
 * `deltas.jsonl` (recording byte offsets) and writes a compacted snapshot every
 * `snapshotEvery` steps. Storage avoids O(N²) per-turn snapshot bloat while
 * bounding cold-resume delta replay to `< snapshotEvery` steps via byte-offset seek.
 */
export function createDeltaPeriodicStore(dir: string, snapshotEvery = 20): CheckpointStore {
  mkdirSync(dir, { recursive: true });
  const deltaFile = join(dir, "deltas.jsonl");
  const snapPtrFile = join(dir, "latest-snapshot.json");
  let bytesWritten = 0;
  let deltaBytesOffset = existsSync(deltaFile) ? statSync(deltaFile).size : 0;
  let ops = 0;

  return {
    shape: "delta-periodic",
    writeStep(step, allMessages, deltaMessages) {
      const deltaLine = `${JSON.stringify({ step, delta: deltaMessages })}\n`;
      const deltaBuf = Buffer.from(deltaLine, "utf8");
      appendFileSync(deltaFile, deltaBuf);
      deltaBytesOffset += deltaBuf.byteLength;
      bytesWritten += deltaBuf.byteLength;
      ops += 1;

      if (step % snapshotEvery === 0) {
        const snapName = `snapshot-${String(step).padStart(4, "0")}.json`;
        const snapBuf = Buffer.from(JSON.stringify({ step, messages: allMessages }), "utf8");
        writeFileSync(join(dir, snapName), snapBuf);
        const ptrBuf = Buffer.from(
          JSON.stringify({ step, file: snapName, deltaOffset: deltaBytesOffset }),
          "utf8",
        );
        writeFileSync(snapPtrFile, ptrBuf);
        bytesWritten += snapBuf.byteLength + ptrBuf.byteLength;
      }
    },
    loadCold() {
      const t0 = performance.now();
      let baseStep = 0;
      let messages: Anthropic.MessageParam[] = [];
      let deltaOffset = 0;

      if (existsSync(snapPtrFile)) {
        const ptr = JSON.parse(readFileSync(snapPtrFile, "utf8")) as {
          step: number;
          file: string;
          deltaOffset: number;
        };
        const snap = JSON.parse(readFileSync(join(dir, ptr.file), "utf8")) as {
          step: number;
          messages: Anthropic.MessageParam[];
        };
        baseStep = snap.step;
        messages = snap.messages;
        deltaOffset = ptr.deltaOffset;
      }

      let maxStep = baseStep;
      if (existsSync(deltaFile)) {
        const raw = readFileSync(deltaFile);
        if (deltaOffset < raw.byteLength) {
          const tail = raw.subarray(deltaOffset).toString("utf8");
          for (const line of tail.split("\n").filter(Boolean)) {
            const entry = JSON.parse(line) as { step: number; delta: Anthropic.MessageParam[] };
            if (entry.step > baseStep) {
              messages.push(...entry.delta);
              if (entry.step > maxStep) maxStep = entry.step;
            }
          }
        }
      }
      return { step: maxStep, messages, coldResumeMs: performance.now() - t0 };
    },
    cumulativeBytesWritten: () => bytesWritten,
    retainedBytesOnDisk: () => dirBytes(dir),
    writeOps: () => ops,
  };
}

export class SimulatedCrashError extends Error {
  readonly completedSteps: number;
  constructor(completedSteps: number) {
    super(`Simulated process crash right after step ${completedSteps}`);
    this.name = "SimulatedCrashError";
    this.completedSteps = completedSteps;
  }
}

export type DurableRunResult = {
  status: "completed" | "crashed";
  reason: string;
  completedSteps: number;
  persistedSteps: number;
  lostSteps: number;
  answer: string;
  messages: Anthropic.MessageParam[];
  usage: UsageTotals;
  foregroundPersistMs: number;
};

/**
 * Agent loop parameterized by `CheckpointStore` and `durability`:
 * - `"sync"`: flushes every step before starting step N+1 (0 completed steps lost on crash).
 * - `"async"`: queues step persistence on a background timer while step N+1 runs immediately
 *   (hides I/O latency, leaves in-flight steps vulnerable to a hard crash).
 * - `"exit"`: buffers in memory and flushes once on clean exit (0 step I/O overhead,
 *   loses all uncommitted work since start/resume on a mid-run crash).
 */
export async function runDurableAgent(opts: {
  model: Model;
  modelId?: string;
  store: CheckpointStore;
  durability: DurabilityMode;
  prompt?: string;
  resumeFromDisk?: boolean;
  system?: string;
  tools: Anthropic.ToolUnion[];
  execute: ExecuteBlocks;
  maxTurns?: number;
  ioFlushMs?: number;
  crashAfterStep?: number;
}): Promise<DurableRunResult> {
  const {
    model,
    modelId = MODEL,
    store,
    durability,
    system,
    tools,
    execute,
    maxTurns = 250,
    ioFlushMs = 0,
    crashAfterStep,
  } = opts;

  const usage = emptyUsage();
  const runStart = performance.now();
  let foregroundPersistMs = 0;

  let startStep = 0;
  let messages: Anthropic.MessageParam[];
  const initialDeltas: Anthropic.MessageParam[] = [];
  // How many leading messages are already on disk (loaded by `loadCold`). Under
  // `durability: "exit"` only messages after this index are new work to flush.
  let persistedMessageCount = 0;

  if (opts.resumeFromDisk) {
    const loaded = store.loadCold();
    startStep = loaded.step;
    messages = [...loaded.messages];
    persistedMessageCount = messages.length;
    if (messages.length === 0 && opts.prompt) {
      const firstMsg: Anthropic.MessageParam = { role: "user", content: opts.prompt };
      messages.push(firstMsg);
      initialDeltas.push(firstMsg);
    }
  } else {
    if (!opts.prompt) throw new Error("prompt is required when starting a fresh run");
    const firstMsg: Anthropic.MessageParam = { role: "user", content: opts.prompt };
    messages = [firstMsg];
    initialDeltas.push(firstMsg);
  }

  let completedSteps = startStep;
  let persistedSteps = startStep;
  let crashed = false;
  const pendingTimers: ReturnType<typeof setTimeout>[] = [];
  const pendingPromises: Promise<void>[] = [];

  const persistStep = async (
    step: number,
    snapshot: Anthropic.MessageParam[],
    delta: Anthropic.MessageParam[],
  ): Promise<void> => {
    if (durability === "exit") return;
    if (durability === "sync") {
      const p0 = performance.now();
      if (ioFlushMs > 0) await sleep(ioFlushMs);
      store.writeStep(step, snapshot, delta);
      persistedSteps = step;
      foregroundPersistMs += performance.now() - p0;
      return;
    }
    // durability === "async": schedule write in background without blocking step N+1.
    const p = new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        if (!crashed) {
          store.writeStep(step, snapshot, delta);
          if (step > persistedSteps) persistedSteps = step;
        }
        resolve();
      }, Math.max(1, ioFlushMs));
      pendingTimers.push(timer);
    });
    pendingPromises.push(p);
  };

  let answer = "";
  let stopReason = "max_turns";

  for (let turn = startStep + 1; turn <= maxTurns; turn++) {
    const response = await model({
      model: modelId,
      max_tokens: 16000,
      ...(system === undefined ? {} : { system }),
      tools,
      messages: [...messages],
    });

    const assistantMsg: Anthropic.MessageParam = { role: "assistant", content: response.content };
    messages.push(assistantMsg);
    const stepDelta: Anthropic.MessageParam[] = [
      ...(turn === startStep + 1 ? initialDeltas : []),
      assistantMsg,
    ];

    const calls = response.content.filter(isToolUse);
    let errors = 0;

    if (response.stop_reason === "tool_use" && calls.length > 0) {
      const results = calls.map((call): Anthropic.ToolResultBlockParam => {
        try {
          return { type: "tool_result", tool_use_id: call.id, content: execute(call) };
        } catch (err) {
          errors += 1;
          return { type: "tool_result", tool_use_id: call.id, content: (err as Error).message, is_error: true };
        }
      });
      const userResultMsg: Anthropic.MessageParam = { role: "user", content: results };
      messages.push(userResultMsg);
      stepDelta.push(userResultMsg);
    } else {
      answer = textOf(response);
    }

    addResponseUsage(usage, response, calls.length, errors);
    completedSteps = turn;

    await persistStep(turn, structuredClone(messages), structuredClone(stepDelta));

    if (crashAfterStep !== undefined && turn === crashAfterStep) {
      crashed = true;
      for (const t of pendingTimers) clearTimeout(t);
      usage.ms = Math.round(performance.now() - runStart);
      return {
        status: "crashed",
        reason: "simulated_crash",
        completedSteps,
        persistedSteps,
        lostSteps: completedSteps - persistedSteps,
        answer: "",
        messages,
        usage,
        foregroundPersistMs,
      };
    }

    if (response.stop_reason !== "tool_use") {
      stopReason = response.stop_reason ?? "end_turn";
      break;
    }
  }

  if (durability === "async" && pendingPromises.length > 0) {
    const p0 = performance.now();
    await Promise.all(pendingPromises);
    foregroundPersistMs += performance.now() - p0;
  } else if (durability === "exit" && completedSteps > startStep) {
    const p0 = performance.now();
    if (ioFlushMs > 0) await sleep(ioFlushMs);
    const deltaSinceStart = messages.slice(persistedMessageCount);
    store.writeStep(completedSteps, structuredClone(messages), structuredClone(deltaSinceStart));
    persistedSteps = completedSteps;
    foregroundPersistMs += performance.now() - p0;
  }

  usage.ms = Math.round(performance.now() - runStart);
  return {
    status: "completed",
    reason: stopReason,
    completedSteps,
    persistedSteps,
    lostSteps: 0,
    answer,
    messages,
    usage,
    foregroundPersistMs,
  };
}

// ── 10b: Pausing & resuming mid-run (tool-boundary vs. mid-node interrupt) ──

export type ToolGateDecision =
  | { action: "allow" }
  | { action: "pause"; pausePrompt: string; metadata?: Record<string, unknown> };

export type ToolBoundaryCheckpoint = {
  turn: number;
  system?: string;
  messages: Anthropic.MessageParam[];
  completedResults: Anthropic.ToolResultBlockParam[];
  pendingCall: Anthropic.ToolUseBlock;
  remainingCalls: Anthropic.ToolUseBlock[];
  pausePrompt: string;
  metadata?: Record<string, unknown>;
};

export type HumanResumeInput =
  | { approved: true; note?: string; overrideInput?: Record<string, unknown> }
  | { approved: false; reason: string };

export type ToolBoundaryOutcome =
  | {
      status: "paused";
      checkpointFile: string;
      pausePrompt: string;
      pendingCall: Anthropic.ToolUseBlock;
      usage: UsageTotals;
    }
  | {
      status: "completed";
      reason: string;
      answer: string;
      messages: Anthropic.MessageParam[];
      usage: UsageTotals;
    };

/**
 * Explicit tool-boundary pause hook: inspects each `tool_use` before running it.
 * On `pause`, writes a self-contained checkpoint to disk and returns cleanly
 * without throwing or re-executing earlier work when resumed later.
 */
export async function startToolBoundaryRun(opts: {
  model: Model;
  modelId?: string;
  prompt: string;
  system?: string;
  tools: Anthropic.ToolUnion[];
  execute: ExecuteBlocks;
  gate: (call: Anthropic.ToolUseBlock) => ToolGateDecision;
  checkpointFile: string;
  maxTurns?: number;
}): Promise<ToolBoundaryOutcome> {
  const messages: Anthropic.MessageParam[] = [{ role: "user", content: opts.prompt }];
  return continueToolBoundaryLoop({
    model: opts.model,
    modelId: opts.modelId ?? MODEL,
    system: opts.system,
    tools: opts.tools,
    execute: opts.execute,
    gate: opts.gate,
    checkpointFile: opts.checkpointFile,
    messages,
    startTurn: 1,
    maxTurns: opts.maxTurns ?? 15,
  });
}

export async function resumeToolBoundaryRun(opts: {
  checkpointFile: string;
  human: HumanResumeInput;
  model: Model;
  modelId?: string;
  tools: Anthropic.ToolUnion[];
  execute: ExecuteBlocks;
  gate?: (call: Anthropic.ToolUseBlock) => ToolGateDecision;
  maxTurns?: number;
}): Promise<ToolBoundaryOutcome> {
  const ckpt = JSON.parse(readFileSync(opts.checkpointFile, "utf8")) as ToolBoundaryCheckpoint;
  const messages = [...ckpt.messages];
  const results = [...ckpt.completedResults];

  if (opts.human.approved) {
    const callToRun: Anthropic.ToolUseBlock = opts.human.overrideInput
      ? { ...ckpt.pendingCall, input: opts.human.overrideInput }
      : ckpt.pendingCall;
    try {
      const out = opts.execute(callToRun);
      const suffix = opts.human.note ? `\n[Approved note: ${opts.human.note}]` : "";
      results.push({
        type: "tool_result",
        tool_use_id: ckpt.pendingCall.id,
        content: typeof out === "string" ? `${out}${suffix}` : out,
      });
    } catch (err) {
      results.push({
        type: "tool_result",
        tool_use_id: ckpt.pendingCall.id,
        content: (err as Error).message,
        is_error: true,
      });
    }
    for (const rem of ckpt.remainingCalls) {
      const dec = opts.gate ? opts.gate(rem) : { action: "allow" as const };
      if (dec.action === "pause") {
        const nextCkpt: ToolBoundaryCheckpoint = {
          turn: ckpt.turn,
          system: ckpt.system,
          messages,
          completedResults: results,
          pendingCall: rem,
          remainingCalls: ckpt.remainingCalls.slice(ckpt.remainingCalls.indexOf(rem) + 1),
          pausePrompt: dec.pausePrompt,
          metadata: dec.metadata,
        };
        mkdirSync(join(opts.checkpointFile, ".."), { recursive: true });
        writeFileSync(opts.checkpointFile, JSON.stringify(nextCkpt, null, 2));
        return {
          status: "paused",
          checkpointFile: opts.checkpointFile,
          pausePrompt: dec.pausePrompt,
          pendingCall: rem,
          usage: emptyUsage(),
        };
      }
      try {
        results.push({ type: "tool_result", tool_use_id: rem.id, content: opts.execute(rem) });
      } catch (err) {
        results.push({
          type: "tool_result",
          tool_use_id: rem.id,
          content: (err as Error).message,
          is_error: true,
        });
      }
    }
  } else {
    results.push({
      type: "tool_result",
      tool_use_id: ckpt.pendingCall.id,
      content: `Action denied by reviewer: ${opts.human.reason}`,
      is_error: true,
    });
    for (const rem of ckpt.remainingCalls) {
      results.push({
        type: "tool_result",
        tool_use_id: rem.id,
        content: `Skipped because earlier tool ${ckpt.pendingCall.name} was denied.`,
        is_error: true,
      });
    }
  }

  messages.push({ role: "user", content: results });

  return continueToolBoundaryLoop({
    model: opts.model,
    modelId: opts.modelId ?? MODEL,
    system: ckpt.system,
    tools: opts.tools,
    execute: opts.execute,
    gate: opts.gate ?? (() => ({ action: "allow" })),
    checkpointFile: opts.checkpointFile,
    messages,
    startTurn: ckpt.turn + 1,
    maxTurns: opts.maxTurns ?? 15,
  });
}

async function continueToolBoundaryLoop(opts: {
  model: Model;
  modelId: string;
  system?: string;
  tools: Anthropic.ToolUnion[];
  execute: ExecuteBlocks;
  gate: (call: Anthropic.ToolUseBlock) => ToolGateDecision;
  checkpointFile: string;
  messages: Anthropic.MessageParam[];
  startTurn: number;
  maxTurns: number;
}): Promise<ToolBoundaryOutcome> {
  const usage = emptyUsage();
  const t0 = performance.now();
  const messages = opts.messages;

  for (let turn = opts.startTurn; turn <= opts.maxTurns; turn++) {
    const response = await opts.model({
      model: opts.modelId,
      max_tokens: 16000,
      ...(opts.system === undefined ? {} : { system: opts.system }),
      tools: opts.tools,
      messages: [...messages],
    });
    messages.push({ role: "assistant", content: response.content });
    const calls = response.content.filter(isToolUse);

    if (response.stop_reason !== "tool_use" || calls.length === 0) {
      addResponseUsage(usage, response, 0, 0);
      usage.ms = Math.round(performance.now() - t0);
      return {
        status: "completed",
        reason: response.stop_reason ?? "end_turn",
        answer: textOf(response),
        messages,
        usage,
      };
    }

    const completedResults: Anthropic.ToolResultBlockParam[] = [];
    let errors = 0;

    for (let i = 0; i < calls.length; i++) {
      const call = calls[i]!;
      const decision = opts.gate(call);
      if (decision.action === "pause") {
        // `calls` counts every tool call the model requested this turn, including
        // the pending one and any after it that resumeToolBoundaryRun will settle.
        addResponseUsage(usage, response, calls.length, errors);
        usage.ms = Math.round(performance.now() - t0);
        const ckpt: ToolBoundaryCheckpoint = {
          turn,
          system: opts.system,
          messages,
          completedResults,
          pendingCall: call,
          remainingCalls: calls.slice(i + 1),
          pausePrompt: decision.pausePrompt,
          metadata: decision.metadata,
        };
        mkdirSync(join(opts.checkpointFile, ".."), { recursive: true });
        writeFileSync(opts.checkpointFile, JSON.stringify(ckpt, null, 2));
        return {
          status: "paused",
          checkpointFile: opts.checkpointFile,
          pausePrompt: decision.pausePrompt,
          pendingCall: call,
          usage,
        };
      }
      try {
        completedResults.push({
          type: "tool_result",
          tool_use_id: call.id,
          content: opts.execute(call),
        });
      } catch (err) {
        errors += 1;
        completedResults.push({
          type: "tool_result",
          tool_use_id: call.id,
          content: (err as Error).message,
          is_error: true,
        });
      }
    }

    addResponseUsage(usage, response, calls.length, errors);
    messages.push({ role: "user", content: completedResults });
  }

  usage.ms = Math.round(performance.now() - t0);
  return { status: "completed", reason: "max_turns", answer: "", messages, usage };
}

/**
 * LangGraph-style exception-driven `interrupt()` + `@task` memoization
 * (`libs/langgraph/langgraph/types.py:983-1128`, `pregel/_algo.py:836-844`).
 *
 * Calling `ctx.interrupt(payload)` throws `GraphInterruptSignal` when no resume
 * value exists at `interruptCounter`. Resuming re-executes the node function
 * from line 1:
 *   - Side effects outside `ctx.task(name, fn)` execute again on resume!
 *   - `ctx.task(name, fn)` memoizes its return value in `pendingWrites` keyed by
 *     `${name}#${callCounter}` (mirroring `(ns, step, name, PUSH, call_counter)`).
 *   - Non-deterministic branching before `interrupt()` shifts `callCounter` or
 *     `interruptCounter`, breaking cache hits or misrouting resume payloads.
 */
export class GraphInterruptSignal extends Error {
  readonly interruptId: string;
  readonly index: number;
  readonly payload: unknown;
  constructor(interruptId: string, index: number, payload: unknown) {
    super(`GraphInterrupt(${interruptId}) at index ${index}`);
    this.name = "GraphInterruptSignal";
    this.interruptId = interruptId;
    this.index = index;
    this.payload = payload;
  }
}

export type InterruptCheckpointState = {
  namespace: string;
  pendingTaskWrites: Record<string, unknown>;
  resumeValues: unknown[];
  pendingInterrupt?: { id: string; index: number; payload: unknown };
};

export type InterruptNodeContext = {
  interrupt: <T = unknown>(payload: unknown) => T;
  task: <T>(name: string, fn: () => Promise<T> | T) => Promise<T>;
  readonly taskCacheHits: () => number;
  readonly taskCacheMisses: () => number;
};

export type InterruptNodeResult<R> =
  | {
      status: "interrupted";
      interruptId: string;
      index: number;
      payload: unknown;
      taskCacheHits: number;
      taskCacheMisses: number;
    }
  | {
      status: "completed";
      value: R;
      taskCacheHits: number;
      taskCacheMisses: number;
    };

function makeInterruptId(namespace: string, index: number): string {
  return createHash("sha256").update(`${namespace}:${index}`).digest("hex").slice(0, 16);
}

export async function runInterruptibleNode<R>(opts: {
  checkpointFile: string;
  namespace?: string;
  resumeValue?: unknown;
  strictResumeId?: string;
  node: (ctx: InterruptNodeContext) => Promise<R>;
}): Promise<InterruptNodeResult<R>> {
  const ns = opts.namespace ?? "default_node";
  let state: InterruptCheckpointState = existsSync(opts.checkpointFile)
    ? (JSON.parse(readFileSync(opts.checkpointFile, "utf8")) as InterruptCheckpointState)
    : { namespace: ns, pendingTaskWrites: {}, resumeValues: [] };

  if (opts.resumeValue !== undefined) {
    if (opts.strictResumeId && state.pendingInterrupt && state.pendingInterrupt.id !== opts.strictResumeId) {
      throw new Error(
        `UnknownInterruptError: resume id ${opts.strictResumeId} did not match pending ${state.pendingInterrupt.id}`,
      );
    }
    state.resumeValues.push(opts.resumeValue);
    state.pendingInterrupt = undefined;
  }

  let interruptCounter = 0;
  let callCounter = 0;
  let hits = 0;
  let misses = 0;

  const ctx: InterruptNodeContext = {
    interrupt<T = unknown>(payload: unknown): T {
      const idx = interruptCounter++;
      if (idx < state.resumeValues.length) {
        return state.resumeValues[idx] as T;
      }
      const id = makeInterruptId(ns, idx);
      throw new GraphInterruptSignal(id, idx, payload);
    },
    async task<T>(name: string, fn: () => Promise<T> | T): Promise<T> {
      const key = `${name}#${callCounter++}`;
      if (Object.hasOwn(state.pendingTaskWrites, key)) {
        hits += 1;
        return state.pendingTaskWrites[key] as T;
      }
      misses += 1;
      const val = await fn();
      state.pendingTaskWrites[key] = val;
      return val;
    },
    taskCacheHits: () => hits,
    taskCacheMisses: () => misses,
  };

  try {
    const value = await opts.node(ctx);
    mkdirSync(join(opts.checkpointFile, ".."), { recursive: true });
    writeFileSync(opts.checkpointFile, JSON.stringify(state, null, 2));
    return { status: "completed", value, taskCacheHits: hits, taskCacheMisses: misses };
  } catch (err) {
    if (err instanceof GraphInterruptSignal) {
      state.pendingInterrupt = { id: err.interruptId, index: err.index, payload: err.payload };
      mkdirSync(join(opts.checkpointFile, ".."), { recursive: true });
      writeFileSync(opts.checkpointFile, JSON.stringify(state, null, 2));
      return {
        status: "interrupted",
        interruptId: err.interruptId,
        index: err.index,
        payload: err.payload,
        taskCacheHits: hits,
        taskCacheMisses: misses,
      };
    }
    throw err;
  }
}

// ── 10c: Leases, transactional outbox & code-owned state machines ────────────

/**
 * 1) `pi-durable-cloudflare` style: single-writer SQLite actor with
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
