// 10a's durable agent run (a-persistence.ts): the tool loop, checkpointing each
// turn through a store from checkpoints.ts with "sync", "async" or "exit"
// durability. It can crash on purpose after a given step and resume cold from
// disk. Moved out of runtime.ts in walls step 4b; the code is unchanged.
import { performance } from "node:perf_hooks";
import type Anthropic from "@anthropic-ai/sdk";
import { isToolUse, textOf } from "../../kit/anthropic/blocks.ts";
import { MODEL } from "../../kit/anthropic/client.ts";
import type { Model } from "../../kit/anthropic/fakes.ts";
import type { ExecuteBlocks } from "../../kit/anthropic/loop.ts";
import type { CheckpointStore, DurabilityMode } from "./checkpoints.ts";
import { addResponseUsage, emptyUsage, sleep, type UsageTotals } from "./usage.ts";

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
