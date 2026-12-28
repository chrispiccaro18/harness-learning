// The core of the gated-agent template: sequential tool calls with paired
// prose + code rules (06f), `afterDeny: "skip"` by default (06a), turn-limit
// warnings (06d), and run-scoped completed side-effect budgets (q-001).
//
// Zero runtime SDK or kit imports (enforced by agent.test.ts).
import type Anthropic from "@anthropic-ai/sdk";
import type { Model } from "../../kit/anthropic/fakes.ts";
import type { After, Before, Check, GatedTurn, runGated } from "../../kit/anthropic/gated.ts";
import type { ExecuteBlocks, Outcome } from "../../kit/anthropic/loop.ts";
import {
  createEffectBudget,
  createRepeatGuard,
  type EffectBudgetHandle,
  type EffectBudgetSpec,
  turnWarningRemind,
} from "./budgets.ts";
import { chainBefore, compileBefore, compileCheck, pipeAfter, renderRules, type RuleOutcomeEvent, type RuleSpec } from "./rules.ts";

export type GatedLoop = typeof runGated;
export type GatedOutcome = Outcome & { checks: number; denials: number };

export type GatedAgentConfig<Ctx = void> = {
  loop: GatedLoop;
  model: Model;
  system: string;
  tools: Anthropic.ToolUnion[];
  execute: ExecuteBlocks;
  maxTurns: number;
  /** Paired prose + gate/check rules rendered into `system` and enforced in code (06f). */
  rules?: readonly RuleSpec<Ctx>[];
  /** Domain context passed to rule factories. */
  context: Ctx;
  /** Defaults to `"skip"` (06a: prevents batched calls after a denial from claiming a denied action ran). */
  afterDeny?: "run" | "skip";
  /** Maximum end-of-run `check()` feedback retries (default 1). */
  maxChecks?: number;
  /** Warn `warnBeforeLimit` turns before `maxTurns` (default 1; pass 0 to disable, 06d). */
  warnBeforeLimit?: number;
  /** Opt-in run-scoped completed side-effect caps per tool or per `(tool, intent)` (q-001). */
  effectBudgets?: Record<string, EffectBudgetSpec>;
  /** Optional shared budget handle when an outer coordinator spans multiple worker attempts. */
  budgetHandle?: EffectBudgetHandle;
  /** Zero-config consecutive identical-call guard (`false` disables; enabled by default). */
  repeatGuard?: { warnAt?: number; stopAt?: number; repeatable?: ReadonlySet<string> } | false;
  before?: Before;
  after?: After;
  check?: Check;
  remind?: (turn: number) => string | undefined;
  signal?: AbortSignal;
  stopWhen?: (response: Anthropic.Message) => string | undefined;
  onTurn?: (turn: GatedTurn) => void;
  /** Optional telemetry hook fired for every named RuleSpec gate/check outcome (for episodes.jsonl dead-rule tracking). */
  onRuleOutcome?: (ev: RuleOutcomeEvent) => void;
};

export type GatedAsk = (prompt: string, history?: Anthropic.MessageParam[]) => Promise<GatedOutcome>;

export function createGatedAgent<Ctx = void>(config: GatedAgentConfig<Ctx>): GatedAsk {
  const rulesText = config.rules?.length ? renderRules(config.rules, "Rules:") : "";
  const fullSystem = rulesText ? `${config.system}\n\n${rulesText}` : config.system;
  const rulesBefore = config.rules?.length ? compileBefore(config.rules, config.context, config.onRuleOutcome) : undefined;
  const rulesCheck = config.rules?.length ? compileCheck(config.rules, config.context, config.onRuleOutcome) : undefined;
  const warnRemind = turnWarningRemind(config.maxTurns, config.warnBeforeLimit ?? 1);

  return (prompt, history) => {
    // Scoped to the run (never wiped by synthetic `check()` user feedback turns inside `loop`).
    const effectBudget =
      config.budgetHandle ?? (config.effectBudgets ? createEffectBudget(config.effectBudgets) : undefined);
    const repeat = config.repeatGuard === false ? undefined : createRepeatGuard(config.repeatGuard);

    const before = chainBefore(repeat?.before, effectBudget?.before, rulesBefore, config.before);
    const after = pipeAfter(effectBudget?.after, repeat?.after, config.after);
    const check: Check = () => {
      const a = rulesCheck?.();
      const b = config.check?.();
      return a && b ? `${a}\n${b}` : (a ?? b);
    };
    const remind = (turn: number) => {
      const w = warnRemind(turn);
      const u = config.remind?.(turn);
      return w && u ? `${w}\n${u}` : (w ?? u);
    };

    return config.loop({
      model: config.model,
      prompt,
      history,
      system: fullSystem,
      tools: config.tools,
      execute: config.execute,
      maxTurns: config.maxTurns,
      maxChecks: config.maxChecks ?? 1,
      afterDeny: config.afterDeny ?? "skip",
      before,
      after,
      check,
      remind,
      signal: config.signal,
      stopWhen: config.stopWhen,
      onTurn: config.onTurn,
    });
  };
}
