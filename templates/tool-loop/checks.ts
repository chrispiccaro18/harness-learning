// Checks for the tools you give an agent, from what lesson 04 measured.
//
// They return a list of problems instead of throwing, so a test can assert
// that the list is empty and print every problem at once:
//
//   assert.deepEqual(toolProblems(MY_TOOLS), []);
//
// Hard guardrails over soft ones (thread 4, docs/ecosystem.md): these rules are in the
// guides too, but a check is the version nobody can forget.
import type Anthropic from "@anthropic-ai/sdk";

type Schema = { properties?: Record<string, unknown>; required?: string[]; additionalProperties?: boolean };

export function toolProblems(tools: Anthropic.ToolUnion[]): string[] {
  const problems: string[] = [];
  const names = new Set<string>();
  for (const tool of tools) {
    // Some Anthropic-defined toolsets have a type but no name.
    const name = "name" in tool ? tool.name : tool.type;
    if (names.has(name)) problems.push(`${name}: two tools have this name`);
    names.add(name);
    // Anthropic-defined tools (bash, memory, ...) bring their own schema and description.
    if (!("input_schema" in tool)) continue;
    if ((tool.description ?? "").length < 40) problems.push(`${name}: describe what it does and when to use it (04)`);
    if (!tool.strict) continue;
    const schema = tool.input_schema as Schema;
    const fields = Object.keys(schema.properties ?? {});
    const optional = fields.filter((f) => !(schema.required ?? []).includes(f));
    if (optional.length) problems.push(`${name}: make ${optional.join(", ")} required and nullable instead of optional (04e)`);
    if (schema.additionalProperties !== false) problems.push(`${name}: strict tools need additionalProperties: false`);
  }
  return problems;
}
