// Per-arm execution loop for 11a (upfront-120, dynamic-bind-120, inline-disclose-120, bash-files, code-mode).
import { randomUUID } from "node:crypto";
import type Anthropic from "@anthropic-ai/sdk";
import { isToolUse } from "../../kit/anthropic/blocks.ts";
import { client, MODEL } from "../../kit/anthropic/client.ts";
import { type Model, realModel, recording, type Request } from "../../kit/anthropic/fakes.ts";
import { promptTokens } from "../../kit/anthropic/measure.ts";
import { newTraceFile } from "../../kit/anthropic/trace.ts";
import { cost } from "../../kit/anthropic/usage.ts";
import { createShell } from "../../kit/shell.ts";
import { dim } from "../../kit/term.ts";
import { type CatalogEntry, createCatalog, NAMESPACES, searchCatalog } from "./catalog.ts";
import { buildOpsHandbook, createOpsFiles } from "./ops-files.ts";
import { createOpsWorld, type OpsWorld, type ScaleTask } from "./ops-world.ts";
import {
  CALL_TOOL_SCHEMA,
  type DeliveryArm,
  EPHEMERAL,
  EXECUTE_CODE_SCHEMA,
  type ScaleRunStats,
  SEARCH_TOOLS_SCHEMA,
  stripBoundThinkingOnMutation,
} from "./scale-schemas.ts";
import { createHardenedSandbox } from "./vm-sandbox.ts";

export async function runScaleArm(opts: {
  arm: DeliveryArm;
  task: ScaleTask;
  run: number;
  world?: OpsWorld;
  catalog?: CatalogEntry[];
  model?: Model;
  sessionNonce?: string;
  maxTurns?: number;
  record?: boolean;
  quiet?: boolean;
}): Promise<ScaleRunStats> {
  const {
    arm,
    task,
    run,
    world = createOpsWorld(60, 4),
    catalog = createCatalog(),
    model: baseModel = realModel(client),
    sessionNonce = randomUUID().slice(0, 8),
    maxTurns = 16,
    record = true,
    quiet = true,
  } = opts;

  const byName = new Map(catalog.map((c) => [c.tool.name, c]));
  const traceFile = record ? newTraceFile(`11a-${task.id}-${arm}-r${run}`) : "";
  const tracedModel: Model = traceFile
    ? recording(baseModel, traceFile, { env: { kind: "11a-scale-delivery", arm, task: task.id, run, model: MODEL } })
    : baseModel;

  const modeNotes: Record<DeliveryArm, string> = {
    "upfront-120": "All 120 tools are bound directly. Call the relevant tools to inspect every page and table.",
    "dynamic-bind-120": "Start with `search_tools` to bind tools from the 120-tool catalog, then call the bound tools directly.",
    "inline-disclose-120": "Use `search_tools` to read tool schemas inline, then invoke them through `call_tool({ name, args })`.",
    "bash-files":
      "Use `bash` to inspect `./README.txt`, `./tickets/T-0001.md`..`T-0060.md`, `./sla/accounts.tsv`, `./billing/invoices.tsv`, and `./ledger/balances.tsv`. " +
      "Available shell commands: ls, find, cat, head, tail, wc, grep, sort, uniq, cut, echo, xargs (no python/awk/sed/loops).",
    "code-mode":
      "Use `search_tools` to inspect exact TypeScript `tools.<name>` signatures first, then call `execute_code` to loop over all pages, join tables in JavaScript, and return the exact result.",
  };

  const systemText = buildOpsHandbook(`${sessionNonce}-${arm}`, modeNotes[arm]);
  const systemBlocks: Anthropic.TextBlockParam[] = [{ type: "text", text: systemText, cache_control: EPHEMERAL }];

  const dynamicallySelected = new Map<string, Anthropic.Tool>();
  const shell = arm === "bash-files" ? createShell(createOpsFiles(world), "/desk") : null;
  const sandbox = arm === "code-mode" ? createHardenedSandbox() : null;

  let slowEvalSeconds = 0;
  let prefixMutations = 0;
  let strippedThinking = 0;
  let prevToolCount: number | null = null;

  const currentTools = (): Anthropic.ToolUnion[] => {
    switch (arm) {
      case "upfront-120":
        return catalog.map((c) => c.tool);
      case "dynamic-bind-120":
        return [SEARCH_TOOLS_SCHEMA, ...dynamicallySelected.values()];
      case "inline-disclose-120":
        return [SEARCH_TOOLS_SCHEMA, CALL_TOOL_SCHEMA];
      case "bash-files":
        return [{ type: "bash_20250124", name: "bash" }];
      case "code-mode":
        return [SEARCH_TOOLS_SCHEMA, EXECUTE_CODE_SCHEMA];
    }
  };

  const executeOne = async (call: Anthropic.ToolUseBlock): Promise<{ content: string; isError?: boolean }> => {
    const input = (call.input ?? {}) as Record<string, unknown>;
    try {
      if (arm === "bash-files" && call.name === "bash") {
        if (input.restart) {
          shell!.restart();
          return { content: "Shell restarted." };
        }
        return { content: shell!.run(String(input.command ?? "")) };
      }

      if (call.name === "search_tools") {
        const limit = Math.max(1, Math.min(15, Number(input.limit ?? 8)));
        const hits = searchCatalog(catalog, String(input.query ?? ""), limit);
        if (!hits.length) {
          return { content: `No tools matched "${String(input.query ?? "")}". Available namespaces: ${NAMESPACES.join(", ")}.` };
        }
        if (arm === "dynamic-bind-120") {
          for (const h of hits) dynamicallySelected.set(h.tool.name, h.tool);
          return {
            content:
              `Bound ${hits.length} tools into your active tool list (total bound: ${1 + dynamicallySelected.size}):\n` +
              hits.map((h) => `- ${h.tool.name}: ${h.tool.description}`).join("\n"),
          };
        }
        if (arm === "inline-disclose-120") {
          return {
            content:
              `Disclosed ${hits.length} callable tools (invoke via call_tool { name, args }):\n` +
              hits
                .map((h) => `- ${h.tool.name}: ${h.tool.description}\n  schema: ${JSON.stringify(h.tool.input_schema)}`)
                .join("\n"),
          };
        }
        if (arm === "code-mode") {
          return {
            content:
              `TypeScript signatures for ${hits.length} matching tools (call inside execute_code via \`await tools.<name>(args)\`):\n` +
              hits.map((h) => `// ${h.tool.description}\n${h.signature}`).join("\n\n"),
          };
        }
      }

      if (arm === "inline-disclose-120" && call.name === "call_tool") {
        const targetName = String(input.name ?? "");
        const target = byName.get(targetName);
        if (!target) {
          throw new Error(`Unknown tool "${targetName}". Call search_tools first to discover exact tool names.`);
        }
        const args = (typeof input.args === "object" && input.args !== null ? input.args : {}) as Record<string, unknown>;
        return { content: JSON.stringify(target.run(args, world)) };
      }

      if (arm === "code-mode" && call.name === "execute_code") {
        const code = String(input.code ?? "");
        const runRes = await sandbox!.run(
          code,
          (toolName, toolArgs) => {
            const target = byName.get(toolName);
            if (!target) {
              throw new Error(`Unknown tool "tools.${toolName}". Use search_tools to look up exact catalog names.`);
            }
            return target.run(toolArgs, world);
          },
          { timeoutMs: 4_000, maxCalls: 80, maxOutputBytes: 8_192, slowThresholdMs: 1_000 },
        );
        slowEvalSeconds += runRes.slowEvalSeconds;
        return { content: runRes.output, isError: !runRes.ok };
      }

      // Direct catalog call (`upfront-120` or `dynamic-bind-120`)
      const direct = byName.get(call.name);
      if (!direct) throw new Error(`Unknown tool "${call.name}".`);
      return { content: JSON.stringify(direct.run(input, world)) };
    } catch (err) {
      return { content: (err as Error).message, isError: true };
    }
  };

  const started = performance.now();
  let messages: Anthropic.MessageParam[] = [{ role: "user", content: task.prompt }];
  let turns = 0;
  let toolCalls = 0;
  let errors = 0;
  let firstPromptTokens = 0;
  let totalPromptTokens = 0;
  let cacheWriteTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;
  let costUsd = 0;
  let answer = "";

  try {
    for (let turn = 1; turn <= maxTurns; turn++) {
      turns = turn;
      const tools = currentTools();
      if (prevToolCount !== null && tools.length !== prevToolCount) {
        prefixMutations++;
        const cleaned = stripBoundThinkingOnMutation(messages);
        messages = cleaned.messages;
        strippedThinking += cleaned.stripped;
      }
      prevToolCount = tools.length;

      const request: Request = {
        model: MODEL,
        max_tokens: 8192,
        system: systemBlocks,
        cache_control: EPHEMERAL,
        tools,
        messages: [...messages],
      };

      const response = await tracedModel(request);
      messages.push({ role: "assistant", content: response.content });

      const u = response.usage;
      const pTok = promptTokens(u);
      if (turn === 1) firstPromptTokens = pTok;
      totalPromptTokens += pTok;
      cacheWriteTokens += u.cache_creation_input_tokens ?? 0;
      cacheReadTokens += u.cache_read_input_tokens ?? 0;
      outputTokens += u.output_tokens;
      costUsd += cost(u, response.model) ?? 0;

      if (response.stop_reason !== "tool_use") {
        answer = response.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
        break;
      }

      const calls = response.content.filter(isToolUse);
      toolCalls += calls.length;
      const results: Anthropic.ToolResultBlockParam[] = [];
      for (const call of calls) {
        const res = await executeOne(call);
        if (res.isError) errors++;
        if (!quiet) {
          console.log(dim(`  [${arm} t${turn}] ${call.name} -> ${res.content.slice(0, 90).replace(/\s+/g, " ")}`));
        }
        results.push({
          type: "tool_result",
          tool_use_id: call.id,
          content: res.content,
          ...(res.isError ? { is_error: true } : {}),
        });
      }
      messages.push({ role: "user", content: results });
    }
  } finally {
    if (sandbox) await sandbox.close();
  }

  const wallMs = Math.round(performance.now() - started);
  const verdict = task.grade(answer, world);

  return {
    arm,
    taskId: task.id,
    run,
    ok: verdict.ok,
    gradeDetail: verdict.detail,
    turns,
    toolCalls,
    errors,
    firstPromptTokens,
    totalPromptTokens,
    cacheWriteTokens,
    cacheReadTokens,
    outputTokens,
    costUsd,
    wallMs,
    slowEvalSeconds,
    prefixMutations,
    strippedThinking,
    traceFile,
    answer,
  };
}
