// Two ways of bounding repeated tool calls inside one user turn, modeled on
// openclaw/openclaw's packages/agent-core/src/tool-repeat-guard.ts:
//
//   1. args-repeat (198cb20d baseline): compares each call with the immediately
//      preceding call (tool name + canonical JSON arguments, ignoring outcomes).
//      Appends a redirect note at 3 identical calls in a row and blocks at 20.
//      Polling tools marked `repeatable` reset the streak.
//
//   2. effect-budget (PR #210125 at 25575e7d1ef): opt-in `sideEffect: true | number`
//      (default 1) per tool name across the whole user turn. Reserves capacity at
//      admission so parallel batches cannot slip past before settling, releases
//      on failure so legitimate error recovery stays free, and blocks once
//      completed + pending >= budget regardless of argument edits or interleaving.
//
//   3. intent-budget (lesson 06d reference): same admission + failure-release
//      accounting as effect-budget, keyed by domain intent (`tool + ticket_id`)
//      when the harness knows which entity a side effect targets.
import type Anthropic from "@anthropic-ai/sdk";
import { isToolUse } from "../../kit/anthropic/blocks.ts";
import { MODEL } from "../../kit/anthropic/client.ts";
import type { Model } from "../../kit/anthropic/fakes.ts";
import type { Execute, Outcome, Turn } from "../../kit/anthropic/loop.ts";

export type GuardMode = "args-repeat" | "effect-budget" | "intent-budget";

export type ToolPolicy = {
  /** Polling tools declare repeatable and skip/reset the consecutive streak. */
  repeatable?: boolean;
  /** Max successful side effects per user turn (true => 1). */
  sideEffect?: boolean | number;
  /** Optional intent key extractor for intent-budget (e.g. ticket_id). */
  intentKey?: (input: unknown) => string | undefined;
};

export const TOOL_REPEAT_NOTE_AT = 3;
export const TOOL_REPEAT_STOP_AT = 20;
export const DEFAULT_SIDE_EFFECT_BUDGET = 1;

export type ArgsRepeatState = { key?: string; count: number };

export type SideEffectBudgetState = {
  counts: Map<string, number>;
  pending: Map<string, number>;
};

export type GuardTelemetry = {
  notes: number;
  blocked: number;
  failedReleases: number;
};

/** Canonical JSON key with sorted object keys so key order never disguises identical args. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(rec[k])}`).join(",")}}`;
}

export function createArgsRepeatState(): ArgsRepeatState {
  return { count: 0 };
}

export function resetArgsRepeatState(state: ArgsRepeatState): void {
  state.key = undefined;
  state.count = 0;
}

export function observeArgsRepeat(
  state: ArgsRepeatState,
  call: { id: string; name: string; input: unknown },
  policy?: ToolPolicy,
  opts: { noteAt?: number; stopAt?: number } = {},
): { kind: "note" | "stop"; count: number } | undefined {
  const noteAt = opts.noteAt ?? TOOL_REPEAT_NOTE_AT;
  const stopAt = opts.stopAt ?? TOOL_REPEAT_STOP_AT;
  if (policy?.repeatable) {
    resetArgsRepeatState(state);
    return undefined;
  }
  const key = `${call.name}\0${stableStringify(call.input ?? {})}`;
  state.count = state.key === key ? state.count + 1 : 1;
  state.key = key;
  if (state.count >= stopAt) return { kind: "stop", count: state.count };
  if (state.count === noteAt) return { kind: "note", count: state.count };
  return undefined;
}

export function formatArgsRepeatNote(toolName: string, count: number, stopAt = TOOL_REPEAT_STOP_AT): string {
  return (
    `\n[System note: You called ${toolName} with the same arguments ${count} times in a row. ` +
    `Repeating it is unlikely to help. Change your approach: use different arguments or another tool, ` +
    `ask the user, or answer with what you have. Blocked on the ${stopAt}th identical call.]`
  );
}

export function formatArgsRepeatStop(toolName: string, count: number): string {
  return `Not executed: ${toolName} was called with the same arguments ${count} times in a row (tool_repeat_limit).`;
}

export function createSideEffectBudgetState(): SideEffectBudgetState {
  return { counts: new Map(), pending: new Map() };
}

export function resetSideEffectBudgetState(state: SideEffectBudgetState): void {
  state.counts.clear();
  state.pending.clear();
}

function resolveBudgetCap(policy?: ToolPolicy): number | undefined {
  if (!policy || (policy.sideEffect !== true && typeof policy.sideEffect !== "number")) return undefined;
  return typeof policy.sideEffect === "number" ? policy.sideEffect : DEFAULT_SIDE_EFFECT_BUDGET;
}

function resolveBucketKey(mode: "effect-budget" | "intent-budget", call: { name: string; input: unknown }, policy?: ToolPolicy): string {
  if (mode === "intent-budget") {
    const intent = policy?.intentKey?.(call.input);
    if (intent) return `${call.name}\0${intent}`;
  }
  return call.name;
}

/**
 * Reserve one side-effect slot at admission time before execution begins.
 * Returns `{ bucket, completed }` when blocked because `completed + pending >= cap`.
 */
export function reserveSideEffectBudget(
  state: SideEffectBudgetState,
  bucket: string,
  policy?: ToolPolicy,
): { ok: true; slot: number } | { ok: false; completed: number } | undefined {
  const cap = resolveBudgetCap(policy);
  if (cap === undefined) return undefined;
  const completed = state.counts.get(bucket) ?? 0;
  const pending = state.pending.get(bucket) ?? 0;
  if (completed + pending >= cap) {
    return { ok: false, completed: Math.max(completed, completed + pending) };
  }
  state.pending.set(bucket, pending + 1);
  return { ok: true, slot: completed + pending + 1 };
}

export function releaseSideEffectReservation(state: SideEffectBudgetState, bucket: string): void {
  const next = (state.pending.get(bucket) ?? 1) - 1;
  if (next <= 0) state.pending.delete(bucket);
  else state.pending.set(bucket, next);
}

/** Mirror PR #210125's structured failure check: declared failures don't spend budget. */
export function declaresFailure(details: unknown): boolean {
  if (typeof details !== "object" || details === null) return false;
  const rec = details as Record<string, unknown>;
  if (rec.ok === false) return true;
  if (typeof rec.exitCode === "number" && rec.exitCode !== 0) return true;
  if (rec.timedOut === true || rec.cancelled === true) return true;
  if (typeof rec.status === "string") {
    if (/^(needs_|pending|running)/i.test(rec.status)) return true;
    return !/^(ok|complete|success)/i.test(rec.status);
  }
  return false;
}

export function observeSideEffectCompletion(
  state: SideEffectBudgetState,
  bucket: string,
  policy: ToolPolicy | undefined,
  opts: { isError: boolean; details?: unknown },
): boolean {
  if (resolveBudgetCap(policy) === undefined) return false;
  if (opts.isError || declaresFailure(opts.details)) return false;
  state.counts.set(bucket, (state.counts.get(bucket) ?? 0) + 1);
  return true;
}

export function formatSideEffectBudgetStop(toolName: string, completedCount: number): string {
  return (
    `Not executed: ${toolName} already completed successfully ${completedCount} time(s) this run ` +
    `and its side-effect budget is spent (side_effect_budget). ` +
    `Report the completed result to the user instead of invoking it again.`
  );
}

/**
 * Wrap a synchronous `Execute` function (`kit/anthropic/loop.ts`) with one of
 * the repeat-guard strategies and record telemetry for inspection/tests.
 */
export function wrapWithGuard(opts: {
  mode: GuardMode;
  execute: Execute;
  policies: Record<string, ToolPolicy>;
  noteAt?: number;
  stopAt?: number;
}): {
  execute: Execute;
  telemetry: GuardTelemetry;
  repeatState: ArgsRepeatState;
  budgetState: SideEffectBudgetState;
} {
  const telemetry: GuardTelemetry = { notes: 0, blocked: 0, failedReleases: 0 };
  const repeatState = createArgsRepeatState();
  const budgetState = createSideEffectBudgetState();

  const guarded: Execute = (call: Anthropic.ToolUseBlock) => {
    const policy = opts.policies[call.name];

    if (opts.mode === "args-repeat") {
      const verdict = observeArgsRepeat(repeatState, call, policy, {
        noteAt: opts.noteAt,
        stopAt: opts.stopAt,
      });
      if (verdict?.kind === "stop") {
        telemetry.blocked++;
        throw new Error(formatArgsRepeatStop(call.name, verdict.count));
      }
      const out = opts.execute(call);
      if (verdict?.kind === "note") {
        telemetry.notes++;
        return out + formatArgsRepeatNote(call.name, verdict.count, opts.stopAt);
      }
      return out;
    }

    // effect-budget or intent-budget
    const bucket = resolveBucketKey(opts.mode, call, policy);
    const reservation = reserveSideEffectBudget(budgetState, bucket, policy);
    if (reservation && !reservation.ok) {
      telemetry.blocked++;
      throw new Error(formatSideEffectBudgetStop(call.name, reservation.completed));
    }

    let isError = false;
    try {
      return opts.execute(call);
    } catch (err) {
      isError = true;
      if (reservation?.ok) telemetry.failedReleases++;
      throw err;
    } finally {
      if (reservation?.ok) {
        releaseSideEffectReservation(budgetState, bucket);
        observeSideEffectCompletion(budgetState, bucket, policy, { isError });
      }
    }
  };

  return { execute: guarded, telemetry, repeatState, budgetState };
}

/**
 * Async parallel batch executor matching OpenClaw's two-phase batch admission:
 * every call in a single assistant message reserves capacity BEFORE any async
 * tool body starts, so concurrent calls in one turn cannot race past `cap`.
 */
export async function executeParallelBatch(opts: {
  calls: { id: string; name: string; input: unknown }[];
  policies: Record<string, ToolPolicy>;
  budgetState: SideEffectBudgetState;
  runTool: (call: { id: string; name: string; input: unknown }) => Promise<{ text: string; details?: unknown }>;
}): Promise<{ id: string; content: string; isError: boolean }[]> {
  const admitted = opts.calls.map((call) => {
    const policy = opts.policies[call.name];
    const reservation = reserveSideEffectBudget(opts.budgetState, call.name, policy);
    return { call, policy, reservation };
  });

  return Promise.all(
    admitted.map(async ({ call, policy, reservation }) => {
      if (reservation && !reservation.ok) {
        return {
          id: call.id,
          content: formatSideEffectBudgetStop(call.name, reservation.completed),
          isError: true,
        };
      }
      let isError = false;
      let details: unknown;
      try {
        const res = await opts.runTool(call);
        details = res.details;
        if (declaresFailure(details)) isError = true;
        return { id: call.id, content: res.text, isError };
      } catch (err) {
        isError = true;
        return { id: call.id, content: (err as Error).message, isError: true };
      } finally {
        if (reservation?.ok) {
          releaseSideEffectReservation(opts.budgetState, call.name);
          observeSideEffectCompletion(opts.budgetState, call.name, policy, { isError, details });
        }
      }
    }),
  );
}

// ── Template-seam policies: mid-batch denial, check() reset scope, dispatch ──

/**
 * How the loop handles a side-effect budget refusal inside a multi-call turn:
 *   - "terminate":  OpenClaw agent-loop.ts:760 (`terminate: true`) — skip remaining
 *                   calls and halt the loop immediately with `side_effect_budget`
 *                   (0 extra turns, no model summary).
 *   - "error-run":  Return `is_error: true` on the blocked call and let later calls
 *                   in the same assistant message run anyway.
 *   - "error-skip": Return `is_error: true` on the blocked call and skip remaining
 *                   calls in that turn (`afterDeny: "skip"` from lesson 06a), then
 *                   let the model summarize on the next turn.
 */
export type BatchStopPolicy = "terminate" | "error-run" | "error-skip";

/**
 * Who resets SideEffectBudgetState during a loop with `check()` / `remind` turns:
 *   - "reset-on-user": Naive rule — reset whenever a `role: "user"` text turn is
 *                      appended (including `check()` feedback, which must use
 *                      `role: "user"` after `end_turn` per Anthropic's API).
 *   - "run-scoped":    Keep budget across synthetic `check()` / retry turns; reset
 *                      only when `approveOperatorTurn()` is called explicitly.
 */
export type BudgetResetScope = "reset-on-user" | "run-scoped";

export async function runBudgetedLoop(opts: {
  model: Model;
  prompt: string;
  system?: string;
  tools: Anthropic.ToolUnion[];
  execute: Execute;
  policies: Record<string, ToolPolicy>;
  batchPolicy?: BatchStopPolicy;
  resetScope?: BudgetResetScope;
  budgetState?: SideEffectBudgetState;
  check?: () => string | undefined;
  maxChecks?: number;
  maxTurns?: number;
  modelId?: string;
  onTurn?: (turn: Turn) => void;
}): Promise<Outcome & { checks: number; budgetState: SideEffectBudgetState; telemetry: GuardTelemetry }> {
  const {
    model,
    tools,
    execute,
    policies,
    system,
    batchPolicy = "error-skip",
    resetScope = "run-scoped",
    maxChecks = 1,
    maxTurns = 15,
    modelId = MODEL,
  } = opts;

  const budgetState = opts.budgetState ?? createSideEffectBudgetState();
  const telemetry: GuardTelemetry = { notes: 0, blocked: 0, failedReleases: 0 };
  const messages: Anthropic.MessageParam[] = [{ role: "user", content: opts.prompt }];
  let checks = 0;

  for (let turn = 1; turn <= maxTurns; turn++) {
    const response = await model({
      model: modelId,
      max_tokens: 16000,
      ...(system === undefined ? {} : { system }),
      tools,
      messages: [...messages],
    });
    messages.push({ role: "assistant", content: response.content });

    if (response.stop_reason !== "tool_use") {
      opts.onTurn?.({ turn, response, results: [] });
      const feedback = response.stop_reason === "end_turn" && checks < maxChecks ? opts.check?.() : undefined;
      if (feedback === undefined) {
        return { reason: response.stop_reason ?? "unknown", turns: turn, messages, checks, budgetState, telemetry };
      }
      checks++;
      // Same constraint as lessons/06-control/gated.ts:138-141 — after end_turn,
      // harness check() feedback must enter `messages` as `role: "user"`.
      messages.push({ role: "user", content: feedback });
      if (resetScope === "reset-on-user") {
        resetSideEffectBudgetState(budgetState);
      }
      continue;
    }

    const calls = response.content.filter(isToolUse);
    const results: Anthropic.ToolResultBlockParam[] = [];
    let deniedTool: string | undefined;
    let terminatedByBudget = false;

    for (const call of calls) {
      if (deniedTool && (batchPolicy === "error-skip" || batchPolicy === "terminate")) {
        results.push({
          type: "tool_result",
          tool_use_id: call.id,
          content: `Not run: ${deniedTool} hit side_effect_budget earlier in this turn, and this call may have depended on it.`,
          is_error: true,
        });
        continue;
      }

      const policy = policies[call.name];
      const reservation = reserveSideEffectBudget(budgetState, call.name, policy);
      if (reservation && !reservation.ok) {
        telemetry.blocked++;
        deniedTool ??= call.name;
        if (batchPolicy === "terminate") terminatedByBudget = true;
        results.push({
          type: "tool_result",
          tool_use_id: call.id,
          content: formatSideEffectBudgetStop(call.name, reservation.completed),
          is_error: true,
        });
        continue;
      }

      let isError = false;
      try {
        const content = execute(call);
        results.push({ type: "tool_result", tool_use_id: call.id, content });
      } catch (err) {
        isError = true;
        if (reservation?.ok) telemetry.failedReleases++;
        results.push({ type: "tool_result", tool_use_id: call.id, content: (err as Error).message, is_error: true });
      } finally {
        if (reservation?.ok) {
          releaseSideEffectReservation(budgetState, call.name);
          observeSideEffectCompletion(budgetState, call.name, policy, { isError });
        }
      }
    }

    opts.onTurn?.({ turn, response, results });
    messages.push({ role: "user", content: results });

    if (terminatedByBudget) {
      return { reason: "side_effect_budget", turns: turn, messages, checks, budgetState, telemetry };
    }
  }

  return { reason: "max_turns", turns: maxTurns, messages, checks, budgetState, telemetry };
}

/**
 * Resolve inner tool targets so dispatcher / tool-search wrappers share the
 * exact same SideEffectBudgetState as direct tool calls (PR #210125's
 * tool-search-runtime.ts seam).
 */
export function createTargetAwareExecutor(opts: {
  budgetState: SideEffectBudgetState;
  policies: Record<string, ToolPolicy>;
  handlers: Record<string, (input: unknown) => string>;
  dispatcherName?: string;
}): { execute: Execute; telemetry: GuardTelemetry } {
  const dispatcher = opts.dispatcherName ?? "dispatch_tool";
  const telemetry: GuardTelemetry = { notes: 0, blocked: 0, failedReleases: 0 };

  const invokeTarget = (targetName: string, targetInput: unknown): string => {
    const handler = opts.handlers[targetName];
    if (!handler) throw new Error(`Unknown tool "${targetName}".`);
    const policy = opts.policies[targetName];
    const reservation = reserveSideEffectBudget(opts.budgetState, targetName, policy);
    if (reservation && !reservation.ok) {
      telemetry.blocked++;
      throw new Error(formatSideEffectBudgetStop(targetName, reservation.completed));
    }
    let isError = false;
    try {
      return handler(targetInput);
    } catch (err) {
      isError = true;
      if (reservation?.ok) telemetry.failedReleases++;
      throw err;
    } finally {
      if (reservation?.ok) {
        releaseSideEffectReservation(opts.budgetState, targetName);
        observeSideEffectCompletion(opts.budgetState, targetName, policy, { isError });
      }
    }
  };

  const execute: Execute = (call) => {
    if (call.name === dispatcher) {
      const payload = call.input as { tool_name: string; arguments: unknown };
      return invokeTarget(payload.tool_name, payload.arguments);
    }
    return invokeTarget(call.name, call.input);
  };

  return { execute, telemetry };
}

