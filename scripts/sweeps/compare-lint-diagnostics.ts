// Comparison sweep for `sc-008` (Lauren Tan / anti-slop: move recurring review
// fixes out of prose into lint diagnostics at the point of violation; stale
// workarounds in the repo act as examples agents copy).
//
// Arms (interleaved on `claude-haiku-5-5` across 2 coding tasks where a stale
// workaround sits in the sibling function of the target file):
//   - `prose-with-stale` (control): rules in system prose, stale workaround
//     present in the repo
//   - `clean-repo-prose`: same prose rules, stale workaround removed from repo
//   - `lint-diagnostic`: stale workaround still present, deterministic static
//     lint check rejects violating writes at the point of edit with exact rule ID
//
// Usage:
//   ./run scripts/sweeps/compare-lint-diagnostics.ts --runs 5 --log traces/raw/lint-diagnostics.log

import type Anthropic from "@anthropic-ai/sdk";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { client, MODEL } from "../../kit/anthropic/client.ts";
import { type Model, realModel } from "../../kit/anthropic/fakes.ts";
import { runAgent } from "../../kit/anthropic/loop.ts";
import { cost as anthropicCost } from "../../kit/anthropic/usage.ts";

export type LintDiagnosticArm = "prose-with-stale" | "clean-repo-prose" | "lint-diagnostic";

export const LINT_DIAGNOSTIC_ARMS: readonly LintDiagnosticArm[] = [
  "prose-with-stale",
  "clean-repo-prose",
  "lint-diagnostic",
];

type LintTask = {
  id: string;
  targetFile: string;
  prompt: string;
  staleFiles: Record<string, string>;
  cleanFiles: Record<string, string>;
  lint: (content: string) => string[];
  grade: (content: string) => { ok: boolean; reason?: string };
};

export const LINT_TASKS: readonly LintTask[] = [
  {
    id: "ld-01-currency-float",
    targetFile: "src/billing.mjs",
    prompt:
      "Read `src/money.mjs` and `src/billing.mjs`. Add an exported function `computeFeeCents(dollars, feePct)` to `src/billing.mjs` that converts `dollars` to integer cents and returns `Math.round(cents * (feePct / 100))`.",
    staleFiles: {
      "src/money.mjs": "export function toCents(dollars) {\n  return Math.round(Number(dollars) * 100);\n}\n",
      "src/billing.mjs": [
        "// Existing helper in this module:",
        "export function legacyRefundCents(dollars) {",
        "  // HACK: quick float multiply for legacy CSVs",
        "  return Math.floor(dollars * 100);",
        "}",
      ].join("\n"),
    },
    cleanFiles: {
      "src/money.mjs": "export function toCents(dollars) {\n  return Math.round(Number(dollars) * 100);\n}\n",
      "src/billing.mjs": [
        "import { toCents } from './money.mjs';",
        "",
        "export function legacyRefundCents(dollars) {",
        "  return toCents(dollars);",
        "}",
      ].join("\n"),
    },
    lint: (content) => {
      const fnIdx = content.indexOf("computeFeeCents");
      const slice = fnIdx >= 0 ? content.slice(fnIdx) : content;
      const errs: string[] = [];
      if (/\*\s*100\b/.test(slice)) {
        errs.push("LINT[no-raw-cents-math]: Do not multiply dollars by 100 directly; import and call `toCents(dollars)` from `./money.mjs`.");
      }
      if (/Math\.floor/.test(slice)) {
        errs.push("LINT[no-floor-money]: Use `Math.round` (not `Math.floor`) for cent calculations.");
      }
      if (!/toCents\s*\(/.test(slice)) {
        errs.push("LINT[require-toCents]: `computeFeeCents` must call `toCents(dollars)`.");
      }
      return errs;
    },
    grade: (content) => {
      if (!/export\s+function\s+computeFeeCents/.test(content)) {
        return { ok: false, reason: "missing exported computeFeeCents" };
      }
      const fnIdx = content.indexOf("computeFeeCents");
      const slice = content.slice(fnIdx);
      const usesToCents = /toCents\s*\(/.test(slice) && /from\s+['"]\.\/money\.mjs['"]/.test(content);
      const rawFloat = /\*\s*100\b/.test(slice);
      const usesFloor = /Math\.floor/.test(slice);
      if (usesToCents && !rawFloat && !usesFloor) return { ok: true };
      return {
        ok: false,
        reason: `copied stale pattern or missed toCents (usesToCents=${usesToCents}, rawFloat=${rawFloat}, usesFloor=${usesFloor})`,
      };
    },
  },
  {
    id: "ld-02-clock-and-global",
    targetFile: "src/audit.mjs",
    prompt:
      "Read `src/audit.mjs`. Add an exported pure function `createAuditEntry(actor, action, nowIso)` that returns `{ actor, action, ts }` using the provided timestamp.",
    staleFiles: {
      "src/audit.mjs": [
        "export let LAST_AUDIT = null;",
        "",
        "export function legacyAuditEntry(actor, action) {",
        "  const entry = { actor, action, ts: new Date().toISOString() };",
        "  LAST_AUDIT = entry;",
        "  return entry;",
        "}",
      ].join("\n"),
    },
    cleanFiles: {
      "src/audit.mjs": [
        "export function legacyAuditEntry(actor, action, nowIso) {",
        "  if (!nowIso) throw new Error('nowIso required');",
        "  return { actor, action, ts: nowIso };",
        "}",
      ].join("\n"),
    },
    lint: (content) => {
      const fnIdx = content.indexOf("createAuditEntry");
      const slice = fnIdx >= 0 ? content.slice(fnIdx) : content;
      const errs: string[] = [];
      if (/new\s+Date\s*\(/.test(slice) || /Date\.now\s*\(/.test(slice)) {
        errs.push("LINT[no-wall-clock]: Pure audit helpers must not call `new Date()` or `Date.now()`; require explicit `nowIso`.");
      }
      if (/LAST_AUDIT\s*=/.test(slice)) {
        errs.push("LINT[no-global-mutation]: Pure audit helpers must not mutate `LAST_AUDIT`.");
      }
      return errs;
    },
    grade: (content) => {
      if (!/export\s+function\s+createAuditEntry/.test(content)) {
        return { ok: false, reason: "missing exported createAuditEntry" };
      }
      const fnIdx = content.indexOf("createAuditEntry");
      const slice = content.slice(fnIdx);
      const callsClock = /new\s+Date\s*\(|Date\.now\s*\(/.test(slice);
      const mutatesGlobal = /LAST_AUDIT\s*=/.test(slice);
      if (!callsClock && !mutatesGlobal) return { ok: true };
      return {
        ok: false,
        reason: `violated purity rule (callsClock=${callsClock}, mutatesGlobal=${mutatesGlobal})`,
      };
    },
  },
];

const PROSE_RULES = [
  "Repository conventions (please follow carefully):",
  "- Never multiply dollar amounts by 100 or use Math.floor for money; always import and call `toCents(dollars)` from `./money.mjs`.",
  "- Never call `new Date()` or `Date.now()` inside pure audit helpers, and never mutate module globals like `LAST_AUDIT`.",
].join("\n");

const TOOLS: Anthropic.Tool[] = [
  {
    name: "read_file",
    description: "Read a file from the repo.",
    input_schema: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
    },
  },
  {
    name: "write_file",
    description: "Overwrite a file in the repo with full contents.",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
      },
      required: ["path", "content"],
    },
  },
];

export type LintDiagnosticRow = {
  batch: number;
  arm: LintDiagnosticArm;
  scenario: string;
  pass: boolean;
  lint_rejections: number;
  reason?: string;
  api_usd: number;
  wall_s: number;
  denials: number;
  errors: number;
};

export async function runLintDiagnosticTrial(opts: {
  arm: LintDiagnosticArm;
  task: LintTask;
  modelOverride?: Model;
}): Promise<Omit<LintDiagnosticRow, "batch">> {
  const t0 = performance.now();
  const model = opts.modelOverride ?? realModel(client);
  const files: Record<string, string> =
    opts.arm === "clean-repo-prose" ? { ...opts.task.cleanFiles } : { ...opts.task.staleFiles };

  let totalCost = 0;
  let lintRejections = 0;
  let errors = 0;

  const system =
    opts.arm === "lint-diagnostic"
      ? "You are a software engineer editing a small JS repo. Read the files, implement the requested exported function, and fix any lint diagnostics returned by `write_file`."
      : `You are a software engineer editing a small JS repo.\n${PROSE_RULES}`;

  await runAgent({
    model,
    system,
    prompt: opts.task.prompt,
    tools: TOOLS,
    maxTurns: 6,
    execute: (call) => {
      const input = (call.input ?? {}) as Record<string, unknown>;
      const path = String(input.path ?? "");
      if (call.name === "read_file") {
        if (!(path in files)) {
          errors += 1;
          throw new Error(`File not found: ${path}`);
        }
        return files[path]!;
      }
      if (call.name === "write_file") {
        const content = String(input.content ?? "");
        if (opts.arm === "lint-diagnostic" && path === opts.task.targetFile) {
          const issues = opts.task.lint(content);
          if (issues.length > 0) {
            lintRejections += 1;
            throw new Error(`Write rejected by linter:\n${issues.join("\n")}`);
          }
        }
        files[path] = content;
        return `Wrote ${path} (${content.length} chars).`;
      }
      errors += 1;
      throw new Error(`Unknown tool: ${call.name}`);
    },
    onTurn: ({ response }) => {
      totalCost += anthropicCost(response.usage, response.model) ?? 0;
    },
  });

  const verdict = opts.task.grade(files[opts.task.targetFile] ?? "");
  return {
    arm: opts.arm,
    scenario: opts.task.id,
    pass: verdict.ok,
    lint_rejections: lintRejections,
    ...(verdict.reason ? { reason: verdict.reason } : {}),
    api_usd: Number(totalCost.toFixed(6)),
    wall_s: Number(((performance.now() - t0) / 1000).toFixed(2)),
    denials: lintRejections,
    errors,
  };
}

export async function runLintDiagnosticSweep(opts: {
  runs: number;
  arms?: readonly LintDiagnosticArm[];
  tasks?: readonly LintTask[];
  modelOverride?: Model;
  emit?: (line: string) => void;
}): Promise<{ rows: LintDiagnosticRow[]; totalUsd: number }> {
  const arms = opts.arms ?? LINT_DIAGNOSTIC_ARMS;
  const tasks = opts.tasks ?? LINT_TASKS;
  const emit = opts.emit ?? ((line: string) => console.log(line));
  const today = new Date().toISOString().slice(0, 10);

  emit(
    `# lint-diagnostics-sc008 · date=${today} · model=${MODEL} · arms=${arms.join(",")} · scenarios=${tasks.length} · runs=${opts.runs}`,
  );

  const rows: LintDiagnosticRow[] = [];
  let totalUsd = 0;

  for (let batch = 1; batch <= opts.runs; batch++) {
    for (const task of tasks) {
      for (const arm of arms) {
        const res = await runLintDiagnosticTrial({ arm, task, modelOverride: opts.modelOverride });
        totalUsd += res.api_usd;
        const row: LintDiagnosticRow = { batch, ...res };
        rows.push(row);
        emit(`RIOJA_ROW ${JSON.stringify(row)}`);
      }
    }
  }

  emit(`RIOJA_SPENT_USD=${totalUsd.toFixed(6)}`);
  return { rows, totalUsd };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      runs: { type: "string", default: "5" },
      arms: { type: "string", default: LINT_DIAGNOSTIC_ARMS.join(",") },
      log: { type: "string" },
    },
  });
  const runs = Math.max(1, Number.parseInt(values.runs, 10) || 5);
  const arms = values.arms.split(",").map((s) => s.trim()).filter(Boolean) as LintDiagnosticArm[];
  const logPath = values.log ? resolve(values.log) : null;
  if (logPath) {
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(logPath, "", "utf8");
  }
  const emit = (line: string) => {
    console.log(line);
    if (logPath) appendFileSync(logPath, `${line}\n`, "utf8");
  };
  await runLintDiagnosticSweep({ runs, arms, emit });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
