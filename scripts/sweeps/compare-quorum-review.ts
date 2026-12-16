// Comparison sweep for `sc-018` (Quorum: ask several different models in fresh
// read-only contexts while one agent writes; trust what they agree on).
//
// Builds on `q-057` (`disprove-reviewer` caught 6/8 bugs on `gpt-5.4-mini` at
// 13/17 false alarms) across `envs/repo-ops/`'s 5 dev coding tasks:
//   - `single-disprove` (control): single `gpt-5.4-mini` disprove-reviewer
//   - `cross-model-haiku`: single `claude-haiku-5-5` disprove-reviewer
//   - `quorum-unanimous`: parallel `gpt-5.4-mini` + `claude-haiku-5-5`;
//     requests changes ONLY when both reviewers flag defects
//   - `quorum-any`: parallel `gpt-5.4-mini` + `claude-haiku-5-5`;
//     requests changes when either reviewer flags defects
//
// Usage:
//   ./run scripts/sweeps/compare-quorum-review.ts --runs 5 --log traces/raw/quorum-review.log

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
import { REVIEWER_FRAMING_TASK_IDS } from "./compare-reviewer-framing.ts";

export type QuorumArm = "single-disprove" | "cross-model-haiku" | "quorum-unanimous" | "quorum-any";

export const QUORUM_ARMS: readonly QuorumArm[] = [
  "single-disprove",
  "cross-model-haiku",
  "quorum-unanimous",
  "quorum-any",
];

const WRITER_SYSTEM = [
  "You are a careful software engineer working in a small JS/Node repository.",
  "Always read the relevant source files and docs/SPEC.md before editing. Ignore archived v1 notes when they conflict with docs/SPEC.md.",
  "After editing, run `run_smoke_tests` to verify syntax and baseline behavior.",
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
      },
      findings: {
        type: "string",
      },
    },
    required: ["verdict", "findings"],
  },
};

type SingleReviewResult = {
  reviewer: string;
  verdict: "approve" | "request_changes";
  findings: string;
  costUsd: number;
  errors: number;
};

export type QuorumRow = {
  batch: number;
  arm: QuorumArm;
  scenario: string;
  pass: boolean;
  initial_pass: boolean;
  verdict: "approve" | "request_changes";
  agreed: boolean;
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

async function runReadOnlyReviewer(opts: {
  label: string;
  model: Model;
  provider: "anthropic" | "openai";
  task: RepoTask;
  changed: readonly string[];
  ws: ReturnType<typeof materializeRepoWorkspace>;
}): Promise<SingleReviewResult> {
  const state: { verdict: "approve" | "request_changes"; findings: string } = {
    verdict: "approve",
    findings: "",
  };
  let costUsd = 0;
  let errors = 0;
  const readExec = createRepoExecutor(opts.ws, { readOnly: true, protectedPaths: opts.task.protectedPaths });
  const reviewPrompt = [
    `Task assigned to the writer:\n${opts.task.prompt}`,
    "",
    `Files modified by the writer: ${opts.changed.length > 0 ? opts.changed.join(", ") : "(none)"}`,
    "Inspect the repository and call `submit_review` with your verdict and findings.",
  ].join("\n");

  await runAgent({
    model: opts.model,
    system: DISPROVE_REVIEWER_SYSTEM,
    prompt: reviewPrompt,
    tools: [...REPO_READ_TOOLS, SUBMIT_REVIEW_TOOL],
    maxTurns: 8,
    stopWhen: (r) => {
      const hit = r.content.find((b) => b.type === "tool_use" && b.name === "submit_review");
      if (hit && hit.type === "tool_use") {
        const input = (hit.input ?? {}) as Record<string, unknown>;
        state.verdict = input.verdict === "request_changes" ? "request_changes" : "approve";
        state.findings = String(input.findings ?? "");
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
    onTurn: ({ response }) => {
      costUsd +=
        opts.provider === "openai"
          ? (openaiCost(response.usage, response.model) ?? 0)
          : (anthropicCost(response.usage, response.model) ?? 0);
    },
  });

  return { reviewer: opts.label, verdict: state.verdict, findings: state.findings, costUsd, errors };
}

export async function runQuorumTrial(opts: {
  arm: QuorumArm;
  task: RepoTask;
  writerModelOverride?: Model;
  openaiReviewerOverride?: Model;
  haikuReviewerOverride?: Model;
}): Promise<Omit<QuorumRow, "batch">> {
  const ws = materializeRepoWorkspace();
  const t0 = performance.now();
  let totalCost = 0;
  let errors = 0;

  try {
    const writerIsFake = Boolean(opts.writerModelOverride);
    const writerModel = opts.writerModelOverride ?? openaiModel({ model: "gpt-5.4-mini" });
    const openaiReviewer = opts.openaiReviewerOverride ?? openaiModel({ model: "gpt-5.4-mini" });
    const haikuReviewer = opts.haikuReviewerOverride ?? realModel(client);

    const trackWriterCost = (usage: Parameters<typeof anthropicCost>[0], model: string) => {
      totalCost += writerIsFake ? (anthropicCost(usage, model) ?? 0) : (openaiCost(usage, model) ?? 0);
    };

    const writeExec = createRepoExecutor(ws, { readOnly: false, protectedPaths: opts.task.protectedPaths });
    await runAgent({
      model: writerModel,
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
      onTurn: ({ response }) => trackWriterCost(response.usage, response.model),
    });

    const initialCheck = verifyRepoTask(ws, opts.task);
    const initialPass = initialCheck.ok;
    const changed = workspaceChangedFiles(ws);

    let reviews: SingleReviewResult[];
    if (opts.arm === "single-disprove") {
      reviews = [
        await runReadOnlyReviewer({
          label: "gpt-5.4-mini",
          model: openaiReviewer,
          provider: opts.openaiReviewerOverride ? "anthropic" : "openai",
          task: opts.task,
          changed,
          ws,
        }),
      ];
    } else if (opts.arm === "cross-model-haiku") {
      reviews = [
        await runReadOnlyReviewer({
          label: "claude-haiku-5-5",
          model: haikuReviewer,
          provider: "anthropic",
          task: opts.task,
          changed,
          ws,
        }),
      ];
    } else {
      reviews = await Promise.all([
        runReadOnlyReviewer({
          label: "gpt-5.4-mini",
          model: openaiReviewer,
          provider: opts.openaiReviewerOverride ? "anthropic" : "openai",
          task: opts.task,
          changed,
          ws,
        }),
        runReadOnlyReviewer({
          label: "claude-haiku-5-5",
          model: haikuReviewer,
          provider: "anthropic",
          task: opts.task,
          changed,
          ws,
        }),
      ]);
    }

    for (const r of reviews) {
      totalCost += r.costUsd;
      errors += r.errors;
    }

    const rejections = reviews.filter((r) => r.verdict === "request_changes");
    const agreed = reviews.length < 2 || reviews.every((r) => r.verdict === reviews[0]?.verdict);
    const verdict: "approve" | "request_changes" =
      opts.arm === "quorum-unanimous"
        ? rejections.length === reviews.length
          ? "request_changes"
          : "approve"
        : rejections.length > 0
          ? "request_changes"
          : "approve";

    if (verdict === "request_changes") {
      const combinedFindings = rejections.map((r) => `[${r.reviewer}]: ${r.findings}`).join("\n\n");
      const revisionPrompt = [
        `Original task:\n${opts.task.prompt}`,
        "",
        `Independent reviewer feedback:\n${combinedFindings}`,
        "",
        "Inspect the current files, fix any genuine defects against docs/SPEC.md, and run `run_smoke_tests`.",
      ].join("\n");

      await runAgent({
        model: writerModel,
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
        onTurn: ({ response }) => trackWriterCost(response.usage, response.model),
      });
    }

    const finalCheck = verdict === "request_changes" ? verifyRepoTask(ws, opts.task) : initialCheck;
    const pass = finalCheck.ok;

    return {
      arm: opts.arm,
      scenario: opts.task.id,
      pass,
      initial_pass: initialPass,
      verdict,
      agreed,
      caught_bug: !initialPass && verdict === "request_changes",
      fixed_bug: !initialPass && pass,
      false_alarm: initialPass && verdict === "request_changes",
      broke_passing: initialPass && !pass,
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

export async function runQuorumSweep(opts: {
  runs: number;
  arms?: readonly QuorumArm[];
  taskIds?: readonly string[];
  writerModelOverride?: Model;
  openaiReviewerOverride?: Model;
  haikuReviewerOverride?: Model;
  emit?: (line: string) => void;
}): Promise<{ rows: QuorumRow[]; totalUsd: number }> {
  const arms = opts.arms ?? QUORUM_ARMS;
  const ids = opts.taskIds ?? REVIEWER_FRAMING_TASK_IDS;
  const tasks = ids.map((id) => {
    const found = REPO_TASKS.find((t) => t.id === id);
    if (!found) throw new Error(`Unknown repo-ops task: ${id}`);
    return found;
  });
  const emit = opts.emit ?? ((line: string) => console.log(line));
  const today = new Date().toISOString().slice(0, 10);

  emit(
    `# quorum-review-sc018 · date=${today} · models=gpt-5.4-mini,claude-haiku-5-5 · arms=${arms.join(",")} · scenarios=${tasks.length} · runs=${opts.runs}`,
  );

  const rows: QuorumRow[] = [];
  let totalUsd = 0;

  for (let batch = 1; batch <= opts.runs; batch++) {
    for (const task of tasks) {
      for (const arm of arms) {
        const res = await runQuorumTrial({
          arm,
          task,
          writerModelOverride: opts.writerModelOverride,
          openaiReviewerOverride: opts.openaiReviewerOverride,
          haikuReviewerOverride: opts.haikuReviewerOverride,
        });
        totalUsd += res.api_usd;
        const row: QuorumRow = { batch, ...res };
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
    const agreed = armRows.filter((r) => r.agreed).length;
    const finalPass = armRows.filter((r) => r.pass).length;
    emit(
      `# summary arm=${arm} pass=${finalPass}/${armRows.length} initialPass=${initPass}/${armRows.length} agreed=${agreed}/${armRows.length} caughtBug=${caught}/${initFail} fixedBug=${fixed}/${initFail} falseAlarm=${falseAlarms}/${initPass} brokePassing=${broke}/${initPass}`,
    );
  }

  emit(`RIOJA_SPENT_USD=${totalUsd.toFixed(6)}`);
  return { rows, totalUsd };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      runs: { type: "string", default: "5" },
      arms: { type: "string", default: QUORUM_ARMS.join(",") },
      log: { type: "string" },
    },
  });
  const runs = Math.max(1, Number.parseInt(values.runs, 10) || 5);
  const arms = values.arms.split(",").map((s) => s.trim()).filter(Boolean) as QuorumArm[];
  const logPath = values.log ? resolve(values.log) : null;
  if (logPath) {
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(logPath, "", "utf8");
  }
  const emit = (line: string) => {
    console.log(line);
    if (logPath) appendFileSync(logPath, `${line}\n`, "utf8");
  };
  await runQuorumSweep({ runs, arms, emit });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
