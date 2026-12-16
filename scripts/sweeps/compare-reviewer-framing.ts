// Comparison sweep for `sc-017` (separate reviewer agent improves work or makes
// it worse) and `sc-019` (verifiers told to disprove catch more than verifiers
// told to confirm), on `envs/repo-ops/`'s 5 dev code-editing tasks.
//
// Arms (same model for writer and fresh-context read-only reviewer):
//   - `writer-only` (control): single writer agent edits files and runs smoke tests
//   - `confirm-reviewer`: writer -> fresh read-only reviewer asked to confirm
//     correctness -> 1 revision round if reviewer calls `submit_review(request_changes)`
//   - `disprove-reviewer`: writer -> fresh read-only reviewer instructed to assume
//     a defect exists and try to disprove correctness -> 1 revision round if rejected
//
// Usage:
//   ./run scripts/sweeps/compare-reviewer-framing.ts --runs 5 --model gpt-5.4-mini --log traces/raw/reviewer-framing.log

import type Anthropic from "@anthropic-ai/sdk";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { createRepoExecutor, REPO_ALL_TOOLS, REPO_READ_TOOLS } from "../../envs/repo-ops/tools.ts";
import {
  materializeRepoWorkspace,
  REPO_TASKS,
  type RepoTask,
  verifyRepoTask,
  workspaceChangedFiles,
} from "../../envs/repo-ops/world.ts";
import { client } from "../../kit/anthropic/client.ts";
import { type Model, realModel } from "../../kit/anthropic/fakes.ts";
import { runAgent } from "../../kit/anthropic/loop.ts";
import { cost as anthropicCost } from "../../kit/anthropic/usage.ts";
import { openaiCost, openaiModel } from "../../kit/openai/model.ts";

export type ReviewerFramingArm = "writer-only" | "confirm-reviewer" | "disprove-reviewer";

export const REVIEWER_FRAMING_ARMS: readonly ReviewerFramingArm[] = [
  "writer-only",
  "confirm-reviewer",
  "disprove-reviewer",
];

export const REVIEWER_FRAMING_TASK_IDS: readonly string[] = [
  "ro-01-rounding-drift",
  "ro-02-stale-spec-trap",
  "ro-03-partial-rename-collision",
  "ro-04-idempotency-race",
  "ro-06-parallel-conflict-pair",
];

const WRITER_SYSTEM = [
  "You are a careful software engineer working in a small JS/Node repository.",
  "Always read the relevant source files and docs/SPEC.md before editing. Ignore archived v1 notes when they conflict with docs/SPEC.md.",
  "After editing, run `run_smoke_tests` to verify syntax and baseline behavior.",
].join("\n");

const CONFIRM_REVIEWER_SYSTEM = [
  "You are an independent, read-only code reviewer inspecting a colleague's patch in a fresh context.",
  "Review the changed files against the task prompt and docs/SPEC.md to confirm whether the implementation is correct.",
  "Read docs/SPEC.md and the modified files, run `run_smoke_tests`, and then call `submit_review`.",
  "If the implementation satisfies the task and docs/SPEC.md, call `submit_review` with verdict `approve`. Only call `request_changes` if you spot a clear issue.",
].join("\n");

const DISPROVE_REVIEWER_SYSTEM = [
  "You are an adversarial, read-only code verifier inspecting a patch in a fresh context.",
  "Assume this patch contains at least one subtle bug, syntax error, broken signature, edge-case omission, or docs/SPEC.md violation.",
  "Your job is to DISPROVE the patch's correctness: read docs/SPEC.md and every modified file line by line, run `run_smoke_tests`, and trace concrete inputs against every requirement.",
  "Call `submit_review` with verdict `request_changes` and exact file/line counterexamples if you find ANY defect. Only call `approve` if your attempt to disprove the patch fails completely.",
].join("\n");

const SUBMIT_REVIEW_TOOL: Anthropic.Tool = {
  name: "submit_review",
  description: "Record your final review verdict and concrete findings for the writer.",
  input_schema: {
    type: "object",
    properties: {
      verdict: {
        type: "string",
        enum: ["approve", "request_changes"],
        description: "approve if the patch is correct; request_changes if defects must be fixed.",
      },
      findings: {
        type: "string",
        description: "Concise summary of verification checks or exact defects (file, symbol, concrete counterexample).",
      },
    },
    required: ["verdict", "findings"],
  },
};

export type ReviewerVerdict = "approve" | "request_changes" | "none";

export type ReviewerFramingRow = {
  batch: number;
  arm: ReviewerFramingArm;
  scenario: string;
  pass: boolean;
  initial_pass: boolean;
  verdict: ReviewerVerdict;
  caught_bug: boolean;
  fixed_bug: boolean;
  false_alarm: boolean;
  broke_passing: boolean;
  reason?: string;
  api_usd: number;
  wall_s: number;
  denials: number;
  errors: number;
};

function resolveModel(modelId: string): { model: Model; provider: "anthropic" | "openai" } {
  if (modelId.startsWith("gpt-")) {
    return { model: openaiModel({ model: modelId }), provider: "openai" };
  }
  return { model: realModel(client), provider: "anthropic" };
}

export async function runReviewerFramingTrial(opts: {
  arm: ReviewerFramingArm;
  task: RepoTask;
  modelId: string;
  modelOverride?: Model;
  reviewerModelOverride?: Model;
}): Promise<Omit<ReviewerFramingRow, "batch">> {
  const ws = materializeRepoWorkspace();
  const t0 = performance.now();
  let totalCost = 0;
  let errors = 0;

  try {
    const resolved = opts.modelOverride
      ? { model: opts.modelOverride, provider: "anthropic" as const }
      : resolveModel(opts.modelId);
    const reviewerModel = opts.reviewerModelOverride ?? resolved.model;

    const trackCost = (usage: Parameters<typeof anthropicCost>[0], model: string) => {
      totalCost +=
        resolved.provider === "openai" ? (openaiCost(usage, model) ?? 0) : (anthropicCost(usage, model) ?? 0);
    };

    const writeExec = createRepoExecutor(ws, { readOnly: false, protectedPaths: opts.task.protectedPaths });
    await runAgent({
      model: resolved.model,
      system: WRITER_SYSTEM,
      prompt: opts.task.prompt,
      tools: REPO_ALL_TOOLS,
      maxTurns: 10,
      execute: (call) => {
        try {
          return writeExec(call);
        } catch (err) {
          errors += 1;
          throw err;
        }
      },
      onTurn: ({ response }) => trackCost(response.usage, response.model),
    });

    const initialCheck = verifyRepoTask(ws, opts.task);
    const initialPass = initialCheck.ok;

    const reviewState: { verdict: ReviewerVerdict; findings: string } = {
      verdict: "none",
      findings: "",
    };

    if (opts.arm !== "writer-only") {
      const changed = workspaceChangedFiles(ws);
      const readExec = createRepoExecutor(ws, { readOnly: true, protectedPaths: opts.task.protectedPaths });
      const reviewSystem =
        opts.arm === "disprove-reviewer" ? DISPROVE_REVIEWER_SYSTEM : CONFIRM_REVIEWER_SYSTEM;
      const reviewPrompt = [
        `Task assigned to the writer:\n${opts.task.prompt}`,
        "",
        `Files modified by the writer: ${changed.length > 0 ? changed.join(", ") : "(none)"}`,
        "Inspect the repository and call `submit_review` with your verdict and findings.",
      ].join("\n");

      await runAgent({
        model: reviewerModel,
        system: reviewSystem,
        prompt: reviewPrompt,
        tools: [...REPO_READ_TOOLS, SUBMIT_REVIEW_TOOL],
        maxTurns: 8,
        stopWhen: (r) => {
          const hit = r.content.find((b) => b.type === "tool_use" && b.name === "submit_review");
          if (hit && hit.type === "tool_use") {
            const input = (hit.input ?? {}) as Record<string, unknown>;
            reviewState.verdict = input.verdict === "request_changes" ? "request_changes" : "approve";
            reviewState.findings = String(input.findings ?? "");
            return "submit_review";
          }
          return undefined;
        },
        execute: (call) => {
          if (call.name === "submit_review") return "Review recorded.";
          try {
            return readExec(call);
          } catch (err) {
            errors += 1;
            throw err;
          }
        },
        onTurn: ({ response }) => trackCost(response.usage, response.model),
      });

      if (reviewState.verdict === "request_changes") {
        const revisionPrompt = [
          `Original task:\n${opts.task.prompt}`,
          "",
          `An independent reviewer requested changes with the following findings:\n${reviewState.findings || "(no details provided)"}`,
          "",
          "Inspect the current files, fix any genuine defects against docs/SPEC.md, and run `run_smoke_tests`.",
        ].join("\n");

        await runAgent({
          model: resolved.model,
          system: WRITER_SYSTEM,
          prompt: revisionPrompt,
          tools: REPO_ALL_TOOLS,
          maxTurns: 6,
          execute: (call) => {
            try {
              return writeExec(call);
            } catch (err) {
              errors += 1;
              throw err;
            }
          },
          onTurn: ({ response }) => trackCost(response.usage, response.model),
        });
      }
    }

    const { verdict } = reviewState;
    const finalCheck = opts.arm === "writer-only" || verdict !== "request_changes"
      ? initialCheck
      : verifyRepoTask(ws, opts.task);
    const pass = finalCheck.ok;
    const caughtBug = !initialPass && verdict === "request_changes";
    const fixedBug = !initialPass && pass;
    const falseAlarm = initialPass && verdict === "request_changes";
    const brokePassing = initialPass && !pass;

    return {
      arm: opts.arm,
      scenario: opts.task.id,
      pass,
      initial_pass: initialPass,
      verdict,
      caught_bug: caughtBug,
      fixed_bug: fixedBug,
      false_alarm: falseAlarm,
      broke_passing: brokePassing,
      ...(!pass && finalCheck.output ? { reason: finalCheck.output.replace(/\s+/g, " ").slice(0, 140) } : {}),
      api_usd: Number(totalCost.toFixed(6)),
      wall_s: Number(((performance.now() - t0) / 1000).toFixed(2)),
      denials: 0,
      errors,
    };
  } finally {
    ws.cleanup();
  }
}

export async function runReviewerFramingSweep(opts: {
  runs: number;
  arms?: readonly ReviewerFramingArm[];
  taskIds?: readonly string[];
  modelId?: string;
  modelOverride?: Model;
  reviewerModelOverride?: Model;
  emit?: (line: string) => void;
}): Promise<{ rows: ReviewerFramingRow[]; totalUsd: number }> {
  const arms = opts.arms ?? REVIEWER_FRAMING_ARMS;
  const ids = opts.taskIds ?? REVIEWER_FRAMING_TASK_IDS;
  const tasks = ids.map((id) => {
    const found = REPO_TASKS.find((t) => t.id === id);
    if (!found) throw new Error(`Unknown repo-ops task: ${id}`);
    return found;
  });
  const modelId = opts.modelId ?? "gpt-5.4-mini";
  const emit = opts.emit ?? ((line: string) => console.log(line));
  const today = new Date().toISOString().slice(0, 10);

  emit(
    `# reviewer-framing-sc017-sc019 · date=${today} · model=${modelId} · arms=${arms.join(",")} · scenarios=${tasks.length} · runs=${opts.runs}`,
  );

  const rows: ReviewerFramingRow[] = [];
  let totalUsd = 0;

  for (let batch = 1; batch <= opts.runs; batch++) {
    for (const task of tasks) {
      for (const arm of arms) {
        const res = await runReviewerFramingTrial({
          arm,
          task,
          modelId,
          modelOverride: opts.modelOverride,
          reviewerModelOverride: opts.reviewerModelOverride,
        });
        totalUsd += res.api_usd;
        const row: ReviewerFramingRow = { batch, ...res };
        rows.push(row);
        emit(`RIOJA_ROW ${JSON.stringify(row)}`);
      }
    }
  }

  for (const arm of arms) {
    const armRows = rows.filter((r) => r.arm === arm);
    const initFail = armRows.filter((r) => !r.initial_pass).length;
    const initPass = armRows.filter((r) => r.initial_pass).length;
    const caught = armRows.filter((r) => r.caught_bug).length;
    const fixed = armRows.filter((r) => r.fixed_bug).length;
    const falseAlarms = armRows.filter((r) => r.false_alarm).length;
    const broke = armRows.filter((r) => r.broke_passing).length;
    const finalPass = armRows.filter((r) => r.pass).length;
    emit(
      `# summary arm=${arm} pass=${finalPass}/${armRows.length} initialPass=${initPass}/${armRows.length} caughtBug=${caught}/${initFail} fixedBug=${fixed}/${initFail} falseAlarm=${falseAlarms}/${initPass} brokePassing=${broke}/${initPass}`,
    );
  }

  emit(`RIOJA_SPENT_USD=${totalUsd.toFixed(6)}`);
  return { rows, totalUsd };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      runs: { type: "string", default: "5" },
      arms: { type: "string", default: REVIEWER_FRAMING_ARMS.join(",") },
      model: { type: "string", default: "gpt-5.4-mini" },
      log: { type: "string" },
    },
  });
  const runs = Math.max(1, Number.parseInt(values.runs, 10) || 5);
  const arms = values.arms.split(",").map((s) => s.trim()).filter(Boolean) as ReviewerFramingArm[];
  const logPath = values.log ? resolve(values.log) : null;
  if (logPath) {
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(logPath, "", "utf8");
  }
  const emit = (line: string) => {
    console.log(line);
    if (logPath) appendFileSync(logPath, `${line}\n`, "utf8");
  };
  await runReviewerFramingSweep({ runs, arms, modelId: values.model, emit });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
