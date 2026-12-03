// origin: lessons/06-control/gated.ts@e8201b6
// users: field/customer-ops/agents.ts, field/customer-ops/compare-knowledge.ts, field/customer-ops/orchestrator.ts
//
// The gated agent loop: sequential tool execution with before/after/check hooks,
// `afterDeny: "skip"` by default (lesson 06a), `stopWhen` output-channel support,
// and single-source paired prose + code rules (`RuleSpec`, lesson 06f + 07i).
//
// Additive module alongside kit/anthropic/loop.ts so existing callers of
// runAgent stay untouched.
import type Anthropic from "@anthropic-ai/sdk";
import { isToolUse } from "./blocks.ts";
import { MODEL } from "./client.ts";
import type { Model } from "./fakes.ts";
import type { ExecuteBlocks, Outcome, ToolOutput, Turn } from "./loop.ts";

/** `skipped` marks a call that never reached the gate because an earlier call was denied or aborted. */
export type Decision = { allow: true } | { allow: false; reason: string; skipped?: true };
export const allow: Decision = { allow: true };
export const deny = (reason: string): Decision => ({ allow: false, reason });
const skip = (reason: string) => ({ allow: false as const, reason, skipped: true as const });

export type Before = (call: Anthropic.ToolUseBlock) => Decision | Promise<Decision>;
export type GatedResult = { content: ToolOutput; is_error?: boolean };
export type After = (call: Anthropic.ToolUseBlock, result: GatedResult) => GatedResult;
export type Check = () => string | undefined;

/**
 * Paired prose + gate rule (lesson 06f), with optional `incidentId` provenance
 * note (lesson 07i) so future ablations know why each rule exists.
 */
export type RuleSpec<Ctx = void> = {
  id: string;
  incidentId?: string;
  prose: string;
  gate?: (ctx: Ctx) => Before;
  check?: (ctx: Ctx) => Check;
};

export function renderRules<Ctx>(rules: readonly RuleSpec<Ctx>[], heading = "Rules:"): string {
  if (rules.length === 0) return "";
  return `${heading}\n${rules.map((r, i) => `${i + 1}. ${r.prose}`).join("\n")}`;
}

export function compileBeforeRules<Ctx>(rules: readonly RuleSpec<Ctx>[], ctx: Ctx): Before {
  return chain(...rules.map((r) => r.gate?.(ctx)));
}

export function compileCheckRules<Ctx>(rules: readonly RuleSpec<Ctx>[], ctx: Ctx): Check {
  const checks = rules.flatMap((r) => (r.check ? [r.check(ctx)] : []));
  return () => {
    const failures = checks.flatMap((c) => {
      const msg = c();
      return msg ? [msg] : [];
    });
    return failures.length > 0 ? failures.join("\n") : undefined;
  };
}

/** Several before-hooks as one: each runs in order, and the first denial wins. */
export const chain =
  (...hooks: (Before | undefined)[]): Before =>
  async (call) => {
    for (const hook of hooks) {
      const decision = hook ? await hook(call) : allow;
      if (!decision.allow) return decision;
    }
    return allow;
  };

/** Several after-hooks as one, each seeing the result returned by the previous hook. */
export const pipe =
  (...hooks: (After | undefined)[]): After =>
  (call, result) =>
    hooks.reduce((r, hook) => (hook ? hook(call, r) : r), result);

export type GatedTurn = Turn & { decisions: Decision[] };

/** Run one call through `before` -> `execute` (catching throws as `is_error`) -> `after`. */
export async function runCall(
  call: Anthropic.ToolUseBlock,
  hooks: { execute: ExecuteBlocks; before?: Before; after?: After },
): Promise<{ decision: Decision; result: GatedResult }> {
  const decision = hooks.before ? await hooks.before(call) : allow;
  if (!decision.allow) {
    return { decision, result: { content: decision.reason, is_error: true } };
  }
  let result: GatedResult;
  try {
    result = { content: hooks.execute(call) };
  } catch (err) {
    result = { content: (err as Error).message, is_error: true };
  }
  return { decision, result: hooks.after ? hooks.after(call, result) : result };
}

export async function runGated(opts: {
  model: Model;
  prompt: string | Anthropic.MessageParam;
  history?: Anthropic.MessageParam[];
  tools: Anthropic.ToolUnion[];
  execute: ExecuteBlocks;
  system?: string;
  maxTurns?: number;
  modelId?: string;
  before?: Before;
  after?: After;
  check?: Check;
  maxChecks?: number;
  /** Defaults to `"skip"` (lesson 06a: prevents dependent calls after a denial). */
  afterDeny?: "run" | "skip";
  signal?: AbortSignal;
  remind?: (turn: number) => string | undefined;
  stopWhen?: (response: Anthropic.Message) => string | undefined;
  onTurn?: (turn: GatedTurn) => void;
}): Promise<Outcome & { checks: number; denials: number }> {
  const {
    model,
    tools,
    execute,
    system,
    maxTurns = 20,
    modelId = MODEL,
    maxChecks = 1,
    afterDeny = "skip",
    signal,
  } = opts;
  const next: Anthropic.MessageParam =
    typeof opts.prompt === "string" ? { role: "user", content: opts.prompt } : opts.prompt;
  const messages: Anthropic.MessageParam[] = [...(opts.history ?? []), next];
  const why = () => String(signal?.reason ?? "stopped");
  let checks = 0;
  let denials = 0;

  for (let turn = 1; turn <= maxTurns; turn++) {
    if (signal?.aborted) {
      return { reason: `stopped: ${why()}`, turns: turn - 1, messages, checks, denials };
    }
    const response = await model({
      model: modelId,
      max_tokens: 16000,
      ...(system === undefined ? {} : { system }),
      tools,
      messages: [...messages],
    });
    messages.push({ role: "assistant", content: response.content });

    const stop = opts.stopWhen?.(response);
    if (stop !== undefined) {
      opts.onTurn?.({ turn, response, results: [], decisions: [] });
      return { reason: stop, turns: turn, messages, checks, denials };
    }

    if (response.stop_reason !== "tool_use") {
      opts.onTurn?.({ turn, response, results: [], decisions: [] });
      const feedback =
        response.stop_reason === "end_turn" && checks < maxChecks ? opts.check?.() : undefined;
      if (feedback === undefined) {
        return { reason: response.stop_reason ?? "unknown", turns: turn, messages, checks, denials };
      }
      checks++;
      messages.push({ role: "user", content: feedback });
      continue;
    }

    const results: Anthropic.ToolResultBlockParam[] = [];
    const decisions: Decision[] = [];
    let denied: string | undefined;

    for (const call of response.content.filter(isToolUse)) {
      const skipped = signal?.aborted
        ? skip(`Not run: the run was stopped (${why()}) before this call.`)
        : denied && afterDeny === "skip"
          ? skip(
              `Not run: ${denied} was denied earlier in this turn, and this call may have depended on it. Make it again if it still makes sense.`,
            )
          : undefined;
      const { decision, result } = skipped
        ? { decision: skipped, result: { content: skipped.reason, is_error: true } }
        : await runCall(call, { execute, before: opts.before, after: opts.after });
      if (!decision.allow) {
        if (!decision.skipped) {
          denied ??= call.name;
          denials++;
        }
      }
      decisions.push(decision);
      results.push({ type: "tool_result", tool_use_id: call.id, ...result });
    }
    opts.onTurn?.({ turn, response, results, decisions });
    messages.push({ role: "user", content: results });
    const note = opts.remind?.(turn);
    if (note) messages.push({ role: "system", content: note });
  }
  return { reason: "max_turns", turns: maxTurns, messages, checks, denials };
}
