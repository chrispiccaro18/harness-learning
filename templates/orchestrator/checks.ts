// Static checks for orchestrator and specialist tool surfaces (lessons 04 & 09b).
// Core file: imports types only.
import type Anthropic from "@anthropic-ai/sdk";
import type { SpecialistSpec } from "./agent.ts";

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

/**
 * Check specialist roster invariants (lesson 09b):
 * - unique non-empty role IDs and descriptions
 * - valid specialist tools
 * - specialists never own `send_final_reply` or `delegate_specialist` (single-writer + depth boundary)
 */
export function specialistProblems<State>(specialists: readonly SpecialistSpec<State>[]): string[] {
  const problems: string[] = [];
  if (specialists.length === 0) problems.push("orchestrator needs at least one specialist");
  const roles = new Set<string>();
  for (const sp of specialists) {
    if (!sp.role.trim()) problems.push("specialist with empty role");
    if (roles.has(sp.role)) problems.push(`${sp.role}: duplicate specialist role`);
    roles.add(sp.role);
    if (sp.description.trim().length < 20) {
      problems.push(`${sp.role}: specialist description is too short for reliable routing`);
    }
    for (const p of toolProblems(sp.tools)) {
      problems.push(`${sp.role}.${p}`);
    }
    for (const t of sp.tools) {
      const name = "name" in t ? t.name : t.type;
      if (name === "send_final_reply" || name === "delegate_specialist") {
        problems.push(`${sp.role}: specialist must not own orchestrator tool "${name}" (09a/09b)`);
      }
    }
  }
  return problems;
}
