// Tool schemas, types, thinking-strip helper, and offline trace re-grader for 11a.
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type Anthropic from "@anthropic-ai/sdk";
import { isToolUse } from "../../kit/anthropic/blocks.ts";
import { promptTokens } from "../../kit/anthropic/measure.ts";
import { readTrace } from "../../kit/anthropic/trace.ts";
import { cost } from "../../kit/anthropic/usage.ts";
import { NAMESPACES } from "./catalog.ts";
import { createOpsWorld, SCALE_TASKS } from "./ops-world.ts";

export type DeliveryArm =
  | "upfront-120"
  | "dynamic-bind-120"
  | "inline-disclose-120"
  | "bash-files"
  | "code-mode";

export const DELIVERY_ARMS: DeliveryArm[] = [
  "upfront-120",
  "dynamic-bind-120",
  "inline-disclose-120",
  "bash-files",
  "code-mode",
];

export const EPHEMERAL = { type: "ephemeral" } as const;

export const SEARCH_TOOLS_SCHEMA: Anthropic.Tool = {
  name: "search_tools",
  description:
    `Search the 120-tool operations catalog across namespaces (${NAMESPACES.join(", ")}). ` +
    "Pass keywords describing the data or subsystem you need (e.g. 'sla enterprise accounts', 'billing overdue invoices', 'tickets list page', 'ledger credit balance').",
  input_schema: {
    type: "object",
    properties: {
      query: { type: "string", description: "Keywords for tool discovery." },
      limit: { type: "number", description: "Max tools to return (default 8, max 15)." },
    },
    required: ["query"],
    additionalProperties: false,
  },
};

export const CALL_TOOL_SCHEMA: Anthropic.Tool = {
  name: "call_tool",
  description:
    "Invoke any tool discovered via search_tools by passing its exact `name` and JSON `args` object.",
  input_schema: {
    type: "object",
    properties: {
      name: { type: "string", description: "Exact tool name from search_tools." },
      args: { type: "object", description: "Arguments object matching the disclosed schema." },
    },
    required: ["name", "args"],
    additionalProperties: false,
  },
};

export const EXECUTE_CODE_SCHEMA: Anthropic.Tool = {
  name: "execute_code",
  description:
    "Execute an async JavaScript body inside an isolated sandbox where every catalog tool is available as `await tools.<name>(args)`. " +
    "Use `search_tools` first to inspect exact `tools.<name>` signatures and return shapes; do not guess tool names. " +
    "Write loops or `Promise.all` to paginate all pages and join records in code, then `return` a compact JSON object or summary.",
  input_schema: {
    type: "object",
    properties: {
      code: {
        type: "string",
        description: "Async JS function body (top-level `await` and `return` are supported; e.g. `const r = await tools.sla_list_accounts({}); return r;`).",
      },
    },
    required: ["code"],
    additionalProperties: false,
  },
};

/**
 * Strip bound Anthropic thinking blocks from historical assistant turns when
 * `dynamic-bind-120` mutates top-level `request.tools`, avoiding 400 signature
 * errors on newer accounts (`01d`, `deepagents` `_drop_bound_reasoning`).
 */
export function stripBoundThinkingOnMutation(
  messages: Anthropic.MessageParam[],
): { messages: Anthropic.MessageParam[]; stripped: number } {
  let stripped = 0;
  const next = messages.map((m) => {
    if (m.role !== "assistant" || !Array.isArray(m.content)) return m;
    const kept = m.content.filter((b) => {
      if ((b as { type?: string }).type === "thinking" || (b as { type?: string }).type === "redacted_thinking") {
        stripped++;
        return false;
      }
      return true;
    });
    return { ...m, content: kept };
  });
  return { messages: next, stripped };
}

export type ScaleRunStats = {
  arm: DeliveryArm;
  taskId: string;
  run: number;
  ok: boolean;
  gradeDetail: string;
  turns: number;
  toolCalls: number;
  errors: number;
  firstPromptTokens: number;
  totalPromptTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  costUsd: number;
  wallMs: number;
  slowEvalSeconds: number;
  prefixMutations: number;
  strippedThinking: number;
  traceFile: string;
  answer: string;
};

export function regradeScaleTraces(world = createOpsWorld(60, 4)): ScaleRunStats[] {
  const traceDir = fileURLToPath(new URL("../../traces/raw/", import.meta.url));
  const files = readdirSync(traceDir).filter((f) => /-11a-.*\.jsonl$/.test(f)).sort();
  const out: ScaleRunStats[] = [];
  for (const f of files) {
    const full = `${traceDir}${f}`;
    const recs = readTrace(full).filter((r) => r.response);
    if (!recs.length) continue;
    const env = (recs[0]!.env ?? {}) as { arm?: DeliveryArm; task?: string; run?: number };
    const task = SCALE_TASKS.find((t) => t.id === env.task);
    if (!task || !env.arm) continue;

    let toolCalls = 0;
    let errors = 0;
    let prefixMutations = 0;
    let prevTools: number | null = null;
    let firstPromptTokens = 0;
    let totalPromptTokens = 0;
    let cacheWriteTokens = 0;
    let cacheReadTokens = 0;
    let outputTokens = 0;
    let costUsd = 0;
    let wallMs = 0;

    recs.forEach((rec, idx) => {
      const resp = rec.response!;
      const tLen = rec.request.tools?.length ?? 0;
      if (prevTools !== null && tLen !== prevTools) prefixMutations++;
      prevTools = tLen;
      const u = resp.usage;
      const pTok = promptTokens(u);
      if (idx === 0) firstPromptTokens = pTok;
      totalPromptTokens += pTok;
      cacheWriteTokens += u.cache_creation_input_tokens ?? 0;
      cacheReadTokens += u.cache_read_input_tokens ?? 0;
      outputTokens += u.output_tokens;
      costUsd += cost(u, resp.model) ?? 0;
      wallMs += rec.ms;
      toolCalls += resp.content.filter(isToolUse).length;
    });

    const last = recs.at(-1)!;
    for (const m of last.request.messages) {
      if (m.role === "user" && Array.isArray(m.content)) {
        for (const b of m.content) {
          if ((b as { type?: string; is_error?: boolean }).type === "tool_result" && (b as { is_error?: boolean }).is_error) {
            errors++;
          }
        }
      }
    }
    const answer = last.response!.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
    const verdict = task.grade(answer, world);
    out.push({
      arm: env.arm,
      taskId: task.id,
      run: Number(env.run ?? 1),
      ok: verdict.ok,
      gradeDetail: verdict.detail,
      turns: recs.length,
      toolCalls,
      errors,
      firstPromptTokens,
      totalPromptTokens,
      cacheWriteTokens,
      cacheReadTokens,
      outputTokens,
      costUsd,
      wallMs,
      slowEvalSeconds: 0,
      prefixMutations,
      strippedThinking: 0,
      traceFile: full,
      answer,
    });
  }
  return out;
}
