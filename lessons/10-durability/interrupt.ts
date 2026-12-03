// 10b's mid-node interrupt (b-pause-resume.ts), LangGraph style: a node pauses
// by throwing, re-executes from its first line on resume, and task() memoizes
// side effects so they don't run twice. Moved out of runtime.ts in walls step
// 4b; the code is unchanged.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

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
