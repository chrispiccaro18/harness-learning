// Turn warnings (lesson 06d), consecutive-repeat fallback, and run-scoped
// completed side-effect budgets (q-001). Only type imports in core.
import type Anthropic from "@anthropic-ai/sdk";
import type { After, Before, Decision, GatedResult } from "../../kit/anthropic/gated.ts";

const allow: Decision = { allow: true };
const deny = (reason: string): Decision => ({ allow: false, reason });

/**
 * Warn the model `warnBefore` turns before `maxTurns` so it stops acting and
 * summarizes cleanly instead of getting cut off mid-workflow (lesson 06d: 5/5).
 */
export function turnWarningRemind(
  maxTurns: number,
  warnBefore = 1,
): (turn: number) => string | undefined {
  if (warnBefore <= 0 || maxTurns <= warnBefore) return () => undefined;
  const triggerTurn = maxTurns - warnBefore;
  return (turn: number) =>
    turn === triggerTurn
      ? `Turn budget warning (${turn}/${maxTurns}): ${warnBefore} turn(s) remaining. Do not start new multi-step actions; wrap up and report what succeeded and what remains.`
      : undefined;
}

export type EffectBudgetSpec = {
  /** Maximum completed side effects permitted per key in this run (default 1). */
  maxCompleted?: number;
  /**
   * Optional target/intent key extractor (e.g. `ticket_id` or `order_id`) so
   * legitimate multi-target fan-out succeeds while duplicates to one target are blocked (q-001).
   */
  intentOf?: (input: Record<string, unknown>) => string | undefined;
};

export type EffectBudgetHandle = {
  before: Before;
  after: After;
  /** Enforce the same admission/release budget inside an inner target handler (covering dispatch shims). */
  guardTarget: <T>(toolName: string, input: Record<string, unknown>, fn: () => T) => T;
  completedCount: (toolName: string, intent?: string) => number;
};

/**
 * Run-scoped completed side-effect budget (q-001):
 * - Reserves a slot at admission (`before`) so batched calls in one turn cannot race past `maxCompleted`.
 * - Releases the slot if execution fails (`is_error: true`), so transient errors remain retryable.
 * - Lives on the run handle rather than resetting on synthetic `check()` `role: "user"` feedback turns.
 */
export function createEffectBudget(specs: Record<string, EffectBudgetSpec>): EffectBudgetHandle {
  const inFlight = new Map<string, number>();
  const completed = new Map<string, number>();
  const callKeyById = new Map<string, string>();

  const resolveKey = (toolName: string, input: Record<string, unknown>): { key: string; cap: number; label: string } | undefined => {
    const spec = specs[toolName];
    if (!spec) return undefined;
    const cap = spec.maxCompleted ?? 1;
    const rawIntent = spec.intentOf?.(input)?.trim();
    const key = rawIntent ? `${toolName}::${rawIntent}` : toolName;
    const label = rawIntent ? `${toolName} (target=${rawIntent})` : toolName;
    return { key, cap, label };
  };

  const tryReserve = (toolName: string, input: Record<string, unknown>) => {
    const resolved = resolveKey(toolName, input);
    if (!resolved) return { ok: true as const };
    const used = (completed.get(resolved.key) ?? 0) + (inFlight.get(resolved.key) ?? 0);
    if (used >= resolved.cap) {
      return {
        ok: false as const,
        key: resolved.key,
        reason: `Side-effect budget reached for ${resolved.label}: ${used}/${resolved.cap} action(s) already completed or in flight in this run. Do not repeat this side effect.`,
      };
    }
    inFlight.set(resolved.key, (inFlight.get(resolved.key) ?? 0) + 1);
    return { ok: true as const, key: resolved.key };
  };

  const settle = (key: string | undefined, failed: boolean) => {
    if (!key) return;
    const cur = inFlight.get(key) ?? 0;
    if (cur > 0) inFlight.set(key, cur - 1);
    if (!failed) completed.set(key, (completed.get(key) ?? 0) + 1);
  };

  const before: Before = (call: Anthropic.ToolUseBlock) => {
    const input = (call.input ?? {}) as Record<string, unknown>;
    const res = tryReserve(call.name, input);
    if (!res.ok) return deny(res.reason);
    if (res.key) callKeyById.set(call.id, res.key);
    return allow;
  };

  const after: After = (call: Anthropic.ToolUseBlock, result: GatedResult): GatedResult => {
    const key = callKeyById.get(call.id);
    callKeyById.delete(call.id);
    settle(key, Boolean(result.is_error));
    return result;
  };

  const guardTarget = <T>(toolName: string, input: Record<string, unknown>, fn: () => T): T => {
    const res = tryReserve(toolName, input);
    if (!res.ok) throw new Error(res.reason);
    try {
      const out = fn();
      settle(res.key, false);
      return out;
    } catch (err) {
      settle(res.key, true);
      throw err;
    }
  };

  const completedCount = (toolName: string, intent?: string): number =>
    completed.get(intent ? `${toolName}::${intent}` : toolName) ?? 0;

  return { before, after, guardTarget, completedCount };
}

function stableJson(val: unknown): string {
  if (!val || typeof val !== "object" || Array.isArray(val)) return JSON.stringify(val);
  const rec = val as Record<string, unknown>;
  return `{${Object.keys(rec).sort().map((k) => `${JSON.stringify(k)}:${stableJson(rec[k])}`).join(",")}}`;
}

/** Zero-config consecutive identical-arguments loop breaker (OpenClaw 198cb20d fallback). */
export function createRepeatGuard(opts: {
  warnAt?: number;
  stopAt?: number;
  repeatable?: ReadonlySet<string>;
} = {}): { before: Before; after: After } {
  const warnAt = opts.warnAt ?? 3;
  const stopAt = opts.stopAt ?? 20;
  let lastSig = "";
  let streak = 0;

  const before: Before = (call) => {
    if (opts.repeatable?.has(call.name)) return allow;
    const sig = `${call.name}:${stableJson(call.input)}`;
    streak = sig === lastSig ? streak + 1 : 1;
    lastSig = sig;
    if (streak >= stopAt) {
      return deny(`Loop breaker: ${call.name} was called ${streak} times in a row with identical arguments. Stop retrying and report what blocked you.`);
    }
    return allow;
  };

  const after: After = (call, result) => {
    if (opts.repeatable?.has(call.name) || streak < warnAt) return result;
    const suffix = `\n[Note: ${call.name} has been called ${streak} consecutive times with identical inputs.]`;
    return typeof result.content === "string" ? { ...result, content: `${result.content}${suffix}` } : result;
  };

  return { before, after };
}
