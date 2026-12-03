// Static checks for a gated agent's tools (lesson 04) and rules list (lesson 06f).
//
// Return a list of problems so tests can assert `deepEqual(..., [])` and surface
// every mismatch at once.
import type Anthropic from "@anthropic-ai/sdk";
import type { RuleSpec } from "./rules.ts";

type Schema = {
  properties?: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean;
};

export function toolProblems(tools: Anthropic.ToolUnion[]): string[] {
  const problems: string[] = [];
  const names = new Set<string>();
  for (const tool of tools) {
    const name = "name" in tool ? tool.name : tool.type;
    if (names.has(name)) problems.push(`${name}: two tools have this name`);
    names.add(name);
    if (!("input_schema" in tool)) continue;
    if ((tool.description ?? "").length < 40) {
      problems.push(`${name}: describe what it does and when to use it (04)`);
    }
    if (!tool.strict) continue;
    const schema = tool.input_schema as Schema;
    const fields = Object.keys(schema.properties ?? {});
    const optional = fields.filter((f) => !(schema.required ?? []).includes(f));
    if (optional.length) {
      problems.push(`${name}: make ${optional.join(", ")} required and nullable instead of optional (04e)`);
    }
    if (schema.additionalProperties !== false) {
      problems.push(`${name}: strict tools need additionalProperties: false`);
    }
  }
  return problems;
}

/** Verify every rule pairs prose with a `gate` or `check` unless explicitly `softOnly` (lesson 06f). */
export function ruleProblems<Ctx>(rules: readonly RuleSpec<Ctx>[]): string[] {
  const problems: string[] = [];
  const ids = new Set<string>();
  for (const rule of rules) {
    if (!rule.id.trim()) problems.push("rule with empty id");
    if (ids.has(rule.id)) problems.push(`${rule.id}: duplicate rule id`);
    ids.add(rule.id);
    if (rule.prose.trim().length < 15) {
      problems.push(`${rule.id}: rule prose is too short to explain the constraint to the model (06f)`);
    }
    if (!rule.softOnly && !rule.gate && !rule.check) {
      problems.push(`${rule.id}: rule has prose but no gate or check; add code enforcement or set softOnly: true (06f)`);
    }
  }
  return problems;
}
