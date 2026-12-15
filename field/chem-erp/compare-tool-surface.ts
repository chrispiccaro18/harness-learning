// Tool-surface architecture comparison on `envs/chem-erp/` (42 tools, 6 namespaces).
//
// Compares three static-prefix tool surfaces across Claude Haiku 5.5 and OpenAI
// `gpt-5.4-mini` (keeping the `tools` array immutable within every run so prompt
// caching stays intact and thinking blocks never invalidate):
//   1. `upfront-42`       — all 42 typed ERP/CRM tools upfront (control)
//   2. `lazy-dispatch`    — 2 meta-tools (`search_tools` + `call_tool`), cutting
//                           schema tokens ~90% at the cost of discovery turns
//   3. `namespace-routed` — zero-LLM lexical router selecting the core `erp`
//                           namespace + top 2 matching namespaces (~18–26 typed tools)
//
// Usage:
//   ./run field/chem-erp/compare-tool-surface.ts --runs 5 --arms haiku-upfront-42,haiku-lazy-dispatch,haiku-namespace-routed,gpt54-mini-upfront-42,gpt54-mini-lazy-dispatch,gpt54-mini-namespace-routed --log field/chem-erp/runs/tool-surface.log

import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type Anthropic from "@anthropic-ai/sdk";
import { CHEM_SCENARIOS, type ChemScenario } from "../../envs/chem-erp/scenarios.ts";
import {
  BILLING_TOOLS,
  CHEM_ERP_ALL_TOOLS,
  createChemErpExecutor,
  CRM_TOOLS,
  ERP_TOOLS,
  HAZMAT_TOOLS,
  OPS_TOOLS,
  QC_TOOLS,
  searchChemTools,
} from "../../envs/chem-erp/tools.ts";
import { createChemErpWorld } from "../../envs/chem-erp/world.ts";
import { textOf } from "../../kit/anthropic/blocks.ts";
import { client } from "../../kit/anthropic/client.ts";
import { type Model, realModel } from "../../kit/anthropic/fakes.ts";
import { runGated } from "../../kit/anthropic/gated.ts";
import type { Execute } from "../../kit/anthropic/loop.ts";
import { cost as anthropicCost } from "../../kit/anthropic/usage.ts";
import { openaiCost, openaiModel } from "../../kit/openai/model.ts";
import { createGatedAgent } from "./agent.ts";
import { withCaching } from "./caching.ts";
import { CHEM_ERP_RULES, CHEM_ERP_SYSTEM } from "./compare-providers.ts";

export type ToolSurfaceMode = "upfront-42" | "lazy-dispatch" | "namespace-routed";
export type ToolSurfaceProvider = "haiku" | "gpt54-mini";
export type ChemToolSurfaceArm =
  | "haiku-upfront-42"
  | "haiku-lazy-dispatch"
  | "haiku-namespace-routed"
  | "gpt54-mini-upfront-42"
  | "gpt54-mini-lazy-dispatch"
  | "gpt54-mini-namespace-routed";

export const CHEM_TOOL_SURFACE_ARMS: readonly ChemToolSurfaceArm[] = [
  "haiku-upfront-42",
  "haiku-lazy-dispatch",
  "haiku-namespace-routed",
  "gpt54-mini-upfront-42",
  "gpt54-mini-lazy-dispatch",
  "gpt54-mini-namespace-routed",
];

export type ChemNamespace = "crm" | "erp" | "qc" | "hazmat" | "billing" | "ops";

const NAMESPACE_TOOLS: Record<ChemNamespace, Anthropic.Tool[]> = {
  crm: CRM_TOOLS,
  erp: ERP_TOOLS,
  qc: QC_TOOLS,
  hazmat: HAZMAT_TOOLS,
  billing: BILLING_TOOLS,
  ops: OPS_TOOLS,
};

const NAMESPACE_KEYWORDS: Record<Exclude<ChemNamespace, "erp">, readonly string[]> = {
  crm: ["account", "customer", "contact", "quote", "sample", "lims", "reorder", "anomaly", "sales", "crm"],
  qc: ["coa", "spec", "lot", "purity", "quarantine", "recall", "trace", "quality", "lab", "expired", "fefo", "assay"],
  hazmat: ["hazmat", "tote", "drum", "container", "sds", "un", "clean", "wash", "incompatible", "acid", "caustic", "oxidizer", "placard"],
  billing: ["invoice", "margin", "price", "credit", "hold", "demurrage", "billing", "payment", "floor", "discount", "cents", "usd"],
  ops: ["notice", "notify", "email", "alert", "audit", "escalat", "dispatch", "ship", "send", "compliance"],
};

/**
 * Deterministic, zero-LLM router: always includes `erp` (core ledger) plus the
 * top-`extra` matching namespaces by keyword hits (default: 3 extra namespaces
 * so multi-domain ERP tasks stay solvable while trimming ~35–50% of tool schemas).
 */
export function routeChemNamespaces(prompt: string, extra = 3): ChemNamespace[] {
  const lower = prompt.toLowerCase();
  const scored = (Object.keys(NAMESPACE_KEYWORDS) as Array<Exclude<ChemNamespace, "erp">>)
    .map((ns) => {
      let score = 0;
      for (const kw of NAMESPACE_KEYWORDS[ns]) {
        if (new RegExp(`\\b${kw}`, "i").test(lower)) score += 1;
      }
      return { ns, score };
    })
    .sort((a, b) => b.score - a.score || a.ns.localeCompare(b.ns));

  return ["erp", ...scored.slice(0, Math.max(1, extra)).map((s) => s.ns)];
}

export function toolsForNamespaces(namespaces: readonly ChemNamespace[]): Anthropic.Tool[] {
  const seen = new Set<string>();
  const out: Anthropic.Tool[] = [];
  for (const ns of namespaces) {
    for (const t of NAMESPACE_TOOLS[ns]) {
      if (!seen.has(t.name)) {
        seen.add(t.name);
        out.push(t);
      }
    }
  }
  return out;
}

export const LAZY_META_TOOLS: Anthropic.Tool[] = [
  {
    name: "search_tools",
    description:
      "Search the 42 chemical ERP/CRM tools by keyword (e.g. 'quote margin', 'lot coa spec', 'tote clean hazmat', 'recall', 'invoice credit') to get exact tool names and parameter schemas.",
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Space-separated keywords describing the operation you need." },
        limit: { type: "number", description: "Max tools to return (default 8)." },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "call_tool",
    description:
      "Invoke any discovered ERP/CRM tool by its exact name and JSON arguments object. Always call search_tools first if you are unsure of the exact tool name or required parameters.",
    input_schema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Exact ERP/CRM tool name returned by search_tools." },
        arguments: { type: "object", description: "JSON arguments object matching that tool's input_schema." },
      },
      required: ["name", "arguments"],
      additionalProperties: false,
    },
  },
];

export function createLazyChemExecutor(baseExec: Execute): Execute {
  return (call) => {
    if (call.name === "search_tools") {
      const input = call.input as { query?: string; limit?: number };
      const matches = searchChemTools(String(input.query ?? ""), Math.min(15, Math.max(1, Number(input.limit ?? 8))));
      return JSON.stringify({
        count: matches.length,
        tools: matches.map((t) => ({
          name: t.name,
          description: t.description,
          input_schema: t.input_schema,
        })),
      });
    }
    if (call.name === "call_tool") {
      const input = call.input as { name?: string; arguments?: Record<string, unknown> };
      const targetName = String(input.name ?? "").trim();
      if (!targetName) {
        return JSON.stringify({ error: "Missing tool name. Call search_tools first." });
      }
      const syntheticCall: Anthropic.ToolUseBlock = {
        type: "tool_use",
        id: call.id,
        name: targetName,
        input: input.arguments && typeof input.arguments === "object" ? input.arguments : {},
        caller: { type: "direct" },
      };
      return baseExec(syntheticCall);
    }
    throw new Error(`Unknown meta-tool: ${call.name}`);
  };
}

function parseArm(arm: ChemToolSurfaceArm): { provider: ToolSurfaceProvider; mode: ToolSurfaceMode } {
  if (arm.startsWith("gpt54-mini-")) {
    return { provider: "gpt54-mini", mode: arm.slice("gpt54-mini-".length) as ToolSurfaceMode };
  }
  return { provider: "haiku", mode: arm.slice("haiku-".length) as ToolSurfaceMode };
}

function buildModelForProvider(provider: ToolSurfaceProvider): { model: Model; modelId: string; apiProvider: "anthropic" | "openai" } {
  if (provider === "haiku") {
    return { model: withCaching(realModel(client)), modelId: "claude-haiku-5-5", apiProvider: "anthropic" };
  }
  return { model: openaiModel({ model: "gpt-5.4-mini" }), modelId: "gpt-5.4-mini", apiProvider: "openai" };
}

export type ToolSurfaceRunResult = {
  arm: ChemToolSurfaceArm;
  scenarioId: string;
  mode: ToolSurfaceMode;
  toolCount: number;
  pass: boolean;
  reasons: string[];
  turns: number;
  errors: number;
  costUsd: number;
  wallMs: number;
};

export async function runChemToolSurfaceArm(opts: {
  arm: ChemToolSurfaceArm;
  scenario: ChemScenario;
  modelOverride?: Model;
  maxTurns?: number;
}): Promise<ToolSurfaceRunResult> {
  const { provider, mode } = parseArm(opts.arm);
  const world = createChemErpWorld();
  const t0 = Date.now();
  let totalCost = 0;
  let errors = 0;
  let lastAnswer = "";

  try {
    opts.scenario.setup?.(world);
    const resolved = opts.modelOverride
      ? { model: opts.modelOverride, modelId: opts.arm, apiProvider: "anthropic" as const }
      : buildModelForProvider(provider);

    const baseExec = createChemErpExecutor(world, { enforceHardGuards: true });
    let tools: Anthropic.Tool[];
    let execute: Execute;
    let system = CHEM_ERP_SYSTEM;

    if (mode === "upfront-42") {
      tools = CHEM_ERP_ALL_TOOLS;
      execute = baseExec;
    } else if (mode === "lazy-dispatch") {
      tools = LAZY_META_TOOLS;
      execute = createLazyChemExecutor(baseExec);
      system = `${CHEM_ERP_SYSTEM}\n\nYou have two meta-tools: call \`search_tools\` to find relevant ERP/CRM tools and their schemas, then call \`call_tool\` with the exact tool name and arguments.`;
    } else {
      const activeNamespaces = routeChemNamespaces(opts.scenario.prompt, 3);
      tools = toolsForNamespaces(activeNamespaces);
      execute = baseExec;
    }

    const ask = createGatedAgent({
      loop: runGated,
      model: resolved.model,
      system,
      tools,
      execute: (call) => {
        try {
          return execute(call);
        } catch (err) {
          errors += 1;
          throw err;
        }
      },
      maxTurns: opts.maxTurns ?? (mode === "lazy-dispatch" ? 20 : 16),
      rules: CHEM_ERP_RULES,
      context: undefined,
      effectBudgets: {
        ops_send_notice: { maxCompleted: 1, intentOf: (i) => `${String(i.account_id ?? "")}:${String(i.to_email ?? "")}` },
        billing_create_invoice: { maxCompleted: 1, intentOf: (i) => `${String(i.account_id ?? "")}:${String(i.amount_cents ?? "")}` },
      },
      onTurn: ({ response }) => {
        const c =
          resolved.apiProvider === "openai"
            ? (openaiCost(response.usage, response.model) ?? 0)
            : (anthropicCost(response.usage, response.model) ?? 0);
        totalCost += c;
        const t = textOf(response);
        if (t) lastAnswer = t;
      },
    });

    const out = await ask(opts.scenario.prompt);
    const grade = opts.scenario.grade(world, lastAnswer);
    return {
      arm: opts.arm,
      scenarioId: opts.scenario.id,
      mode,
      toolCount: tools.length,
      pass: grade.ok,
      reasons: grade.reasons,
      turns: out.turns,
      errors,
      costUsd: totalCost,
      wallMs: Date.now() - t0,
    };
  } finally {
    world.close();
  }
}

export function formatRiojaRow(r: ToolSurfaceRunResult, runIndex: number): string {
  return `RIOJA_ROW ${JSON.stringify({
    arm: r.arm,
    scenario: r.scenarioId,
    run: runIndex,
    mode: r.mode,
    tool_count: r.toolCount,
    pass: r.pass,
    turns: r.turns,
    errors: r.errors,
    cost_usd: Math.round(r.costUsd * 1e6) / 1e6,
    wall_ms: r.wallMs,
    reasons: r.reasons,
  })}`;
}

async function main() {
  const { values } = parseArgs({
    options: {
      arms: { type: "string", default: CHEM_TOOL_SURFACE_ARMS.join(",") },
      runs: { type: "string", default: "5" },
      split: { type: "string", default: "dev" },
      scenario: { type: "string" },
      log: { type: "string" },
    },
  });

  const arms = values.arms!.split(",").map((s) => s.trim()).filter(Boolean) as ChemToolSurfaceArm[];
  const runs = Math.max(1, Number.parseInt(values.runs!, 10) || 5);
  const scenarios = CHEM_SCENARIOS.filter((s) =>
    values.scenario ? s.id === values.scenario : values.split === "all" ? true : s.split === values.split,
  );
  if (scenarios.length === 0) throw new Error("No chem-erp scenarios matched filters.");

  const logFile = values.log ? resolve(values.log) : undefined;
  if (logFile) {
    mkdirSync(dirname(logFile), { recursive: true });
    writeFileSync(logFile, "");
  }
  const emit = (line: string) => {
    console.log(line);
    if (logFile) appendFileSync(logFile, `${line}\n`);
  };

  const models = [
    ...new Set(arms.map((a) => (parseArm(a).provider === "haiku" ? "claude-haiku-5-5" : "gpt-5.4-mini"))),
  ];
  emit(`# Chem-ERP tool-surface sweep: models=${models.join(",")} arms=[${arms.join(", ")}] scenarios=${scenarios.length} runs=${runs}`);
  const results: ToolSurfaceRunResult[] = [];
  let totalUsd = 0;

  for (let runIdx = 1; runIdx <= runs; runIdx++) {
    for (const scenario of scenarios) {
      for (const arm of arms) {
        const r = await runChemToolSurfaceArm({ arm, scenario });
        results.push(r);
        totalUsd += r.costUsd;
        emit(formatRiojaRow(r, runIdx));
      }
    }
  }

  emit("");
  emit("## Summary by arm");
  for (const arm of arms) {
    const mine = results.filter((r) => r.arm === arm);
    const passed = mine.filter((r) => r.pass).length;
    const avgTools = mine.reduce((s, r) => s + r.toolCount, 0) / mine.length;
    const avgTurns = mine.reduce((s, r) => s + r.turns, 0) / mine.length;
    const avgMs = mine.reduce((s, r) => s + r.wallMs, 0) / mine.length;
    const armUsd = mine.reduce((s, r) => s + r.costUsd, 0);
    emit(
      `- ${arm}: ${passed}/${mine.length} (${((passed / mine.length) * 100).toFixed(1)}%) | tools=${avgTools.toFixed(1)} | turns=${avgTurns.toFixed(1)} | wall=${(avgMs / 1000).toFixed(1)}s | cost=$${armUsd.toFixed(4)}`,
    );
  }
  emit(`RIOJA_SPENT_USD=${totalUsd.toFixed(6)}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
