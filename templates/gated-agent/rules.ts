// Paired prose + code rules as one list (lesson 06f), with optional incident
// provenance (lesson 07i). Zero runtime imports so core stays self-contained.
import type { After, Before, Check, Decision } from "../../kit/anthropic/gated.ts";

export type { After, Before, Check, Decision };

export const allow: Decision = { allow: true };
export const deny = (reason: string): Decision => ({ allow: false, reason });

export type RuleSpec<Ctx = void> = {
  id: string;
  /** Incident or eval failure that motivated this rule (lesson 07i). */
  incidentId?: string;
  /** Prompt line shown to the model so it avoids colliding with the gate blindly (06f). */
  prose: string;
  /** Set true only when a rule intentionally has no code hook. */
  softOnly?: boolean;
  gate?: (ctx: Ctx) => Before;
  check?: (ctx: Ctx) => Check;
};

export function renderRules<Ctx>(rules: readonly RuleSpec<Ctx>[], heading = "Rules:"): string {
  if (rules.length === 0) return "";
  return `${heading}\n${rules.map((r, i) => `${i + 1}. ${r.prose}`).join("\n")}`;
}

export function chainBefore(...hooks: (Before | undefined)[]): Before {
  return async (call) => {
    for (const hook of hooks) {
      if (!hook) continue;
      const decision = await hook(call);
      if (!decision.allow) return decision;
    }
    return allow;
  };
}

export function pipeAfter(...hooks: (After | undefined)[]): After {
  return (call, result) => hooks.reduce((acc, hook) => (hook ? hook(call, acc) : acc), result);
}

export function compileBefore<Ctx>(rules: readonly RuleSpec<Ctx>[], ctx: Ctx): Before {
  return chainBefore(...rules.map((r) => r.gate?.(ctx)));
}

export function compileCheck<Ctx>(rules: readonly RuleSpec<Ctx>[], ctx: Ctx): Check {
  const fns = rules.flatMap((r) => (r.check ? [r.check(ctx)] : []));
  return () => {
    const msgs = fns.flatMap((fn) => {
      const m = fn();
      return m ? [m] : [];
    });
    return msgs.length > 0 ? msgs.join("\n") : undefined;
  };
}
