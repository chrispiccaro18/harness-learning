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

export type RuleOutcomeEvent = {
  rule_id: string;
  outcome: "allowed" | "denied" | "warned";
  tool?: string;
};

export function compileBefore<Ctx>(
  rules: readonly RuleSpec<Ctx>[],
  ctx: Ctx,
  onRuleOutcome?: (ev: RuleOutcomeEvent) => void,
): Before {
  const hooks = rules.flatMap((r) => {
    const fn = r.gate?.(ctx);
    if (!fn) return [];
    if (!onRuleOutcome) return [fn];
    const wrapped: Before = async (call) => {
      const decision = await fn(call);
      onRuleOutcome({
        rule_id: r.id,
        outcome: decision.allow ? "allowed" : "denied",
        tool: call.name,
      });
      return decision;
    };
    return [wrapped];
  });
  return chainBefore(...hooks);
}

export function compileCheck<Ctx>(
  rules: readonly RuleSpec<Ctx>[],
  ctx: Ctx,
  onRuleOutcome?: (ev: RuleOutcomeEvent) => void,
): Check {
  const entries = rules.flatMap((r) => (r.check ? [{ id: r.id, fn: r.check(ctx) }] : []));
  return () => {
    const msgs: string[] = [];
    for (const { id, fn } of entries) {
      const m = fn();
      if (m) {
        onRuleOutcome?.({ rule_id: id, outcome: "warned" });
        msgs.push(m);
      } else {
        onRuleOutcome?.({ rule_id: id, outcome: "allowed" });
      }
    }
    return msgs.length > 0 ? msgs.join("\n") : undefined;
  };
}
