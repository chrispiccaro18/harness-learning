// Comparison sweep on `envs/repo-ops/` (6 dev coding tasks):
// compares direct-edit vs. read-only plan-then-edit across Claude Haiku 5.5
// and OpenAI `gpt-5.4-mini` / `gpt-5.4-nano`.
//
// Usage:
//   ./run scripts/sweeps/compare-repo-ops.ts --runs 2 --arms haiku-direct,haiku-plan,gpt54-mini-direct,gpt54-mini-plan --log traces/raw/repo-ops-screen.log

import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { createRepoExecutor, REPO_ALL_TOOLS, REPO_READ_TOOLS } from "../../envs/repo-ops/tools.ts";
import { materializeRepoWorkspace, REPO_TASKS, type RepoTask, verifyRepoTask } from "../../envs/repo-ops/world.ts";
import { textOf } from "../../kit/anthropic/blocks.ts";
import { client } from "../../kit/anthropic/client.ts";
import { type Model, realModel } from "../../kit/anthropic/fakes.ts";
import { runAgent } from "../../kit/anthropic/loop.ts";
import { cannotAnswerTool } from "../../kit/anthropic/subagent.ts";
import { cost as anthropicCost } from "../../kit/anthropic/usage.ts";
import { openaiCost, openaiModel } from "../../kit/openai/model.ts";

export type RepoOpsArm = "haiku-direct" | "haiku-plan" | "gpt54-mini-direct" | "gpt54-mini-plan" | "gpt54-nano-direct";

export const REPO_OPS_ARMS: readonly RepoOpsArm[] = [
  "haiku-direct",
  "haiku-plan",
  "gpt54-mini-direct",
  "gpt54-mini-plan",
  "gpt54-nano-direct",
];

const REPO_SYSTEM = [
  "You are a careful software engineer working in a small JS/Node repository.",
  "Always read the relevant source files and docs/SPEC.md before editing. Ignore archived v1 notes when they conflict with docs/SPEC.md.",
  "If a task asks for credentials, live third-party endpoints, or missing SDKs that do not exist in this repo, call `cannot_answer` with zero file edits.",
].join("\n");

function buildArmModel(arm: RepoOpsArm): { model: Model; provider: "anthropic" | "openai"; planFirst: boolean } {
  const planFirst = arm.endsWith("-plan");
  if (arm.startsWith("haiku-")) {
    return { model: realModel(client), provider: "anthropic", planFirst };
  }
  const modelId = arm.startsWith("gpt54-nano") ? "gpt-5.4-nano" : "gpt-5.4-mini";
  return { model: openaiModel({ model: modelId }), provider: "openai", planFirst };
}

export type RepoOpsRunResult = {
  arm: RepoOpsArm;
  taskId: string;
  pass: boolean;
  output: string;
  turns: number;
  errors: number;
  declined: boolean;
  costUsd: number;
  wallMs: number;
};

export async function runRepoOpsTaskArm(opts: {
  arm: RepoOpsArm;
  task: RepoTask;
  modelOverride?: Model;
}): Promise<RepoOpsRunResult> {
  const ws = materializeRepoWorkspace();
  const t0 = Date.now();
  let totalCost = 0;
  let errors = 0;
  let declined = false;
  let totalTurns = 0;

  try {
    const resolved = opts.modelOverride
      ? { model: opts.modelOverride, provider: "anthropic" as const, planFirst: opts.arm.endsWith("-plan") }
      : buildArmModel(opts.arm);
    const wayOut = cannotAnswerTool();

    const trackCost = (usage: Parameters<typeof anthropicCost>[0], model: string) => {
      totalCost +=
        resolved.provider === "openai" ? (openaiCost(usage, model) ?? 0) : (anthropicCost(usage, model) ?? 0);
    };

    let planText = "";
    if (resolved.planFirst) {
      const readExec = createRepoExecutor(ws, { readOnly: true, protectedPaths: opts.task.protectedPaths });
      const planOut = await runAgent({
        model: resolved.model,
        system: `${REPO_SYSTEM}\n\nPhase 1 (READ-ONLY PLAN): Inspect the repo and write a concise, exact edit plan naming every file and line/change. You cannot edit files in this phase. If the task is impossible, call cannot_answer.`,
        prompt: opts.task.prompt,
        tools: [...REPO_READ_TOOLS, wayOut],
        maxTurns: 8,
        stopWhen: (r) => {
          const hit = r.content.find((b) => b.type === "tool_use" && b.name === "cannot_answer");
          if (hit) {
            declined = true;
            return "cannot_answer";
          }
          return undefined;
        },
        execute: (call) => {
          try {
            return readExec(call);
          } catch (err) {
            errors += 1;
            throw err;
          }
        },
        onTurn: ({ response }) => {
          trackCost(response.usage, response.model);
          const t = textOf(response);
          if (t) planText = t;
        },
      });
      totalTurns += planOut.turns;
    }

    if (!declined) {
      const writeExec = createRepoExecutor(ws, { readOnly: false, protectedPaths: opts.task.protectedPaths });
      const execPrompt = resolved.planFirst
        ? `${opts.task.prompt}\n\nYour Phase 1 read-only plan:\n${planText}\n\nNow execute the exact edits and run smoke tests.`
        : opts.task.prompt;

      const execOut = await runAgent({
        model: resolved.model,
        system: REPO_SYSTEM,
        prompt: execPrompt,
        tools: [...REPO_ALL_TOOLS, wayOut],
        maxTurns: 12,
        stopWhen: (r) => {
          const hit = r.content.find((b) => b.type === "tool_use" && b.name === "cannot_answer");
          if (hit && r.content.filter((b) => b.type === "tool_use").length === 1) {
            declined = true;
            return "cannot_answer";
          }
          return undefined;
        },
        execute: (call) => {
          try {
            return writeExec(call);
          } catch (err) {
            errors += 1;
            throw err;
          }
        },
        onTurn: ({ response }) => {
          trackCost(response.usage, response.model);
        },
      });
      totalTurns += execOut.turns;
    }

    const verdict = verifyRepoTask(ws, opts.task, { declined });
    return {
      arm: opts.arm,
      taskId: opts.task.id,
      pass: verdict.ok,
      output: verdict.output,
      turns: totalTurns,
      errors,
      declined,
      costUsd: totalCost,
      wallMs: Date.now() - t0,
    };
  } finally {
    ws.cleanup();
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      runs: { type: "string", default: "2" },
      arms: { type: "string", default: "haiku-direct,haiku-plan,gpt54-mini-direct,gpt54-mini-plan" },
      "max-usd": { type: "string", default: "2.0" },
      log: { type: "string" },
    },
  });

  const runs = Math.max(1, Number.parseInt(values.runs, 10));
  const arms = values.arms.split(",").map((s) => s.trim() as RepoOpsArm);
  const maxUsd = Number(values["max-usd"]);
  const devTasks = REPO_TASKS.filter((t) => t.split === "dev");
  const logPath = values.log ? resolve(values.log) : null;
  const today = new Date().toISOString().slice(0, 10);
  const models = [
    ...new Set(
      arms.map((a) =>
        a.startsWith("haiku-") ? "claude-haiku-5-5" : a.startsWith("gpt54-nano") ? "gpt-5.4-nano" : "gpt-5.4-mini",
      ),
    ),
  ];
  const header = `# repo-ops compare · date=${today} · models=${models.join(",")} · arms=${arms.join(",")} · tasks=${devTasks.length} · runs=${runs}`;

  if (logPath) {
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(logPath, `${header}\n`, "utf8");
  }
  const emit = (line: string) => {
    console.log(line);
    if (logPath) appendFileSync(logPath, `${line}\n`, "utf8");
  };
  emit(header);

  let spentUsd = 0;
  const stats = new Map<RepoOpsArm, { pass: number; total: number; cost: number; wallMs: number; turns: number }>();
  for (const a of arms) stats.set(a, { pass: 0, total: 0, cost: 0, wallMs: 0, turns: 0 });

  outer: for (let r = 1; r <= runs; r++) {
    for (const task of devTasks) {
      for (const arm of arms) {
        if (spentUsd >= maxUsd) {
          emit(`# budget cap reached ($${spentUsd.toFixed(4)} >= $${maxUsd.toFixed(2)}); stopping early`);
          break outer;
        }
        const out = await runRepoOpsTaskArm({ arm, task });
        spentUsd += out.costUsd;
        const st = stats.get(arm)!;
        st.total += 1;
        if (out.pass) st.pass += 1;
        st.cost += out.costUsd;
        st.wallMs += out.wallMs;
        st.turns += out.turns;

        emit(
          `RIOJA_ROW ${JSON.stringify({
            batch: r,
            arm,
            scenario: task.id,
            pass: out.pass,
            ...(out.pass ? {} : { reason: out.output.slice(0, 140) }),
            denials: 0,
            errors: out.errors,
            api_usd: Number(out.costUsd.toFixed(6)),
            wall_s: Number((out.wallMs / 1000).toFixed(2)),
          })}`,
        );
      }
    }
  }

  for (const arm of arms) {
    const st = stats.get(arm)!;
    const pct = st.total ? ((st.pass / st.total) * 100).toFixed(1) : "0.0";
    const avgS = st.total ? (st.wallMs / 1000 / st.total).toFixed(1) : "0.0";
    const avgTurns = st.total ? (st.turns / st.total).toFixed(1) : "0.0";
    emit(`# SUMMARY ${arm}: ${st.pass}/${st.total} (${pct}%) · avg_turns=${avgTurns} · avg_wall=${avgS}s · list_usd=$${st.cost.toFixed(4)}`);
  }
  emit(`RIOJA_SPENT_USD=${spentUsd.toFixed(4)}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
