// 11a: Tool delivery at scale (>100 tools & multi-step cross-table joins).
//
// Revisits 07h (where 40 tools broke nothing on single-step lookups) on a
// 120-tool catalog across 12 namespaces and tasks that require multi-page
// ticket scanning + 4-table joins:
//
//   1. upfront-120         All 120 JSON tool schemas sent on every turn (cached)
//   2. dynamic-bind-120    `langgraph-bigtool` style: mutates top-level `tools`
//                          as `search_tools` discovers tools (busting the cache!)
//   3. inline-disclose-120 `deepagents` style: fixed `[search_tools, call_tool]`
//                          list; schemas disclosed inside `tool_result` (cache warm)
//   4. bash-files          `04c` / `kit/shell.ts`: one `bash` tool over Markdown
//                          tickets + TSV tables
//   5. code-mode           `opencode` / `open-swe` / `deepagentsjs` style:
//                          `[search_tools, execute_code]` with compact TS
//                          signatures and isolated Worker+VM JS execution
//
// The catalog is in catalog.ts (decoys in decoy-tools.ts), the world and its two
// graded tasks in ops-world.ts, and the bash-files arm's files in ops-files.ts.
//
//   ./run lessons/11-code-mode/a-scale-delivery.ts --runs 2
//   ./run lessons/11-code-mode/a-scale-delivery.ts --arms upfront-120,code-mode --runs 1
import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type Anthropic from "@anthropic-ai/sdk";
import { isToolUse } from "../../kit/anthropic/blocks.ts";
import { client, MODEL, main } from "../../kit/anthropic/client.ts";
import { type Model, realModel, recording, type Request } from "../../kit/anthropic/fakes.ts";
import { promptTokens } from "../../kit/anthropic/measure.ts";
import { newTraceFile, readTrace } from "../../kit/anthropic/trace.ts";
import { cost } from "../../kit/anthropic/usage.ts";
import { createShell } from "../../kit/shell.ts";
import { cyan, dim, table } from "../../kit/term.ts";
import { type CatalogEntry, createCatalog, NAMESPACES, searchCatalog } from "./catalog.ts";
import { buildOpsHandbook, createOpsFiles } from "./ops-files.ts";
import { createOpsWorld, type OpsWorld, SCALE_TASKS, type ScaleTask } from "./ops-world.ts";
import { createHardenedSandbox } from "./vm-sandbox.ts";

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

const EPHEMERAL = { type: "ephemeral" } as const;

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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(async () => {
    const { values } = parseArgs({
      options: {
        arms: { type: "string", default: DELIVERY_ARMS.join(",") },
        tasks: { type: "string", default: SCALE_TASKS.map((t) => t.id).join(",") },
        runs: { type: "string", default: "2" },
        regrade: { type: "boolean", default: false },
        verbose: { type: "boolean", default: false },
      },
    });

    const arms = values.arms.split(",") as DeliveryArm[];
    for (const a of arms) {
      if (!DELIVERY_ARMS.includes(a)) throw new Error(`Unknown arm "${a}". Choose from: ${DELIVERY_ARMS.join(", ")}`);
    }
    const selectedTasks = SCALE_TASKS.filter((t) => values.tasks.split(",").includes(t.id));
    if (!selectedTasks.length) throw new Error(`No matching tasks for "${values.tasks}".`);
    const runs = Number(values.runs);

    const world = createOpsWorld(60, 4);
    const catalog = createCatalog();
    console.log(cyan(`11a · Tool delivery at scale (${catalog.length} tools across ${NAMESPACES.length} namespaces, ${world.desk.tickets.length} tickets)`));
    for (const t of selectedTasks) {
      console.log(dim(`  ground truth [${t.id}]: ${t.expectedSummary(world)}`));
    }

    const allStats: ScaleRunStats[] = [];
    if (values.regrade) {
      allStats.push(
        ...regradeScaleTraces(world).filter((s) => arms.includes(s.arm) && selectedTasks.some((t) => t.id === s.taskId)),
      );
      console.log(dim(`  regraded ${allStats.length} recorded trace files from traces/raw/*-11a-*.jsonl`));
    } else {
      // Interleave runs and tasks so API load affects every arm symmetrically, using
      // a distinct nonce per (arm, run) so each multi-turn run starts cache-cold on turn 1.
      for (let r = 1; r <= runs; r++) {
        const runNonce = randomUUID().slice(0, 8);
        for (const task of selectedTasks) {
          for (const arm of arms) {
            console.log(dim(`── run ${r}/${runs} · ${task.id} · ${arm}`));
            const stat = await runScaleArm({
              arm,
              task,
              run: r,
              world,
              catalog,
              sessionNonce: `${runNonce}-${task.id}-r${r}`,
              quiet: !values.verbose,
            });
            allStats.push(stat);
            console.log(
              dim(
                `   ${stat.ok ? "PASS" : "FAIL"} | turns=${stat.turns} calls=${stat.toolCalls} 1st=${stat.firstPromptTokens} ` +
                  `in=${stat.totalPromptTokens} cacheRead=${stat.totalPromptTokens ? Math.round((100 * stat.cacheReadTokens) / stat.totalPromptTokens) : 0}% ` +
                  `out=${stat.outputTokens} $${stat.costUsd.toFixed(4)} ${stat.wallMs}ms (${stat.gradeDetail})`,
              ),
            );
          }
        }
      }
    }

    console.log(cyan("\nSummary across tasks and runs"));
    table(
      arms.map((arm) => {
        const rs = allStats.filter((s) => s.arm === arm);
        const n = Math.max(1, rs.length);
        const sumIn = rs.reduce((acc, s) => acc + s.totalPromptTokens, 0);
        const sumCache = rs.reduce((acc, s) => acc + s.cacheReadTokens, 0);
        return {
          arm,
          passed: `${rs.filter((s) => s.ok).length}/${rs.length}`,
          "avg turns": (rs.reduce((a, s) => a + s.turns, 0) / n).toFixed(1),
          "avg calls": (rs.reduce((a, s) => a + s.toolCalls, 0) / n).toFixed(1),
          "1st-req tok": Math.round(rs.reduce((a, s) => a + s.firstPromptTokens, 0) / n),
          "total in tok": Math.round(sumIn / n),
          "cache read %": sumIn ? `${((100 * sumCache) / sumIn).toFixed(1)}%` : "0.0%",
          "out tok": Math.round(rs.reduce((a, s) => a + s.outputTokens, 0) / n),
          "prefix muts": (rs.reduce((a, s) => a + s.prefixMutations, 0) / n).toFixed(1),
          "slow_eval_s": (rs.reduce((a, s) => a + s.slowEvalSeconds, 0) / n).toFixed(2),
          "avg cost": `$${(rs.reduce((a, s) => a + s.costUsd, 0) / n).toFixed(4)}`,
          "avg ms": Math.round(rs.reduce((a, s) => a + s.wallMs, 0) / n),
        };
      }),
    );

    console.log(cyan("\nPer-task breakdown"));
    table(
      selectedTasks.flatMap((task) =>
        arms.map((arm) => {
          const rs = allStats.filter((s) => s.arm === arm && s.taskId === task.id);
          const n = Math.max(1, rs.length);
          const sumIn = rs.reduce((acc, s) => acc + s.totalPromptTokens, 0);
          const sumCache = rs.reduce((acc, s) => acc + s.cacheReadTokens, 0);
          return {
            task: task.id,
            arm,
            passed: `${rs.filter((s) => s.ok).length}/${rs.length}`,
            turns: (rs.reduce((a, s) => a + s.turns, 0) / n).toFixed(1),
            "1st tok": Math.round(rs.reduce((a, s) => a + s.firstPromptTokens, 0) / n),
            "in tok": Math.round(sumIn / n),
            "cache %": sumIn ? `${((100 * sumCache) / sumIn).toFixed(1)}%` : "0.0%",
            "out tok": Math.round(rs.reduce((a, s) => a + s.outputTokens, 0) / n),
            cost: `$${(rs.reduce((a, s) => a + s.costUsd, 0) / n).toFixed(4)}`,
            ms: Math.round(rs.reduce((a, s) => a + s.wallMs, 0) / n),
          };
        }),
      ),
    );
  });
}
