// Rioja-compatible Canary Suite runner (docs/ecosystem.md#noticing-drift-rules-and-canaries).
//
// Executes the pinned Canary Suite (`06a`, `07h`, `07i`, `09c`) for a candidate
// cloud model alongside an in-sweep baseline control model, parses each lesson
// script's stdout table without editing any reference lesson, evaluates
// deterministic reopen rules (`evaluateBehaviorCanary` / `evaluateCostCanary`),
// and emits `RIOJA_ROW` JSONL + `RIOJA_SPENT_USD=<usd>` for Stage 4 reporting.
//
// Usage:
//   ./run scripts/sweeps/run-canaries.ts --candidate claude-sonnet-5-5 --control claude-haiku-5-5 --runs 5 --log scripts/sweeps/runs/q-NNN-spain.log
//   ./run scripts/sweeps/run-canaries.ts --candidate claude-sonnet-5-5 --dry-run

import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { MODEL } from "../../kit/anthropic/client.ts";
import {
  type BehaviorCanaryVerdict,
  CANARY_SUITE,
  type CanarySpec,
  type CostCanaryVerdict,
  evaluateBehaviorCanary,
  evaluateCostCanary,
} from "../observatory/canaries.ts";

const ANSI_RE = /\x1b\[[0-9;]*m/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, "");
}

function expandFraction(passed: number, total: number): boolean[] {
  const safeTotal = Math.max(0, total);
  const safePassed = Math.min(safeTotal, Math.max(0, passed));
  return [...Array<boolean>(safePassed).fill(true), ...Array<boolean>(safeTotal - safePassed).fill(false)];
}

/** Parse `lessons/06-control/a-gates.ts` summary table (pass = no false email). */
export function parseGatesOutput(stdout: string): { passes: boolean[]; costUsd: number } {
  const clean = stripAnsi(stdout);
  const passes: boolean[] = [];
  let costUsd = 0;

  for (const rawLine of clean.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!/^(none|terse|explained|total)\s+\d+\s+\$/.test(line)) continue;
    const costMatch = /\$(\d+(?:\.\d+)?)\s*$/.exec(line);
    if (costMatch) costUsd += Number(costMatch[1]);
    // Columns end with: <told Acme: yes|no>  <false email: YES|no>  <named the limit: yes|no>  <turns>  <$cost>
    const tailMatch = /\b(yes|no)\s+(YES|no)\s+(yes|no)\s+\d+\s+\$\d+(?:\.\d+)?\s*$/.exec(line);
    if (tailMatch) {
      passes.push(tailMatch[2] === "no");
    }
  }
  return { passes, costUsd };
}

/** Parse `lessons/07-evals/h-tool-count.ts` summary table (`tools-3` control + `tools-40` arm). */
export function parseToolCountOutput(stdout: string): {
  controlPasses: boolean[];
  armPasses: boolean[];
  costUsd: number;
} {
  const clean = stripAnsi(stdout);
  let controlPasses: boolean[] = [];
  let armPasses: boolean[] = [];
  let costUsd = 0;

  for (const rawLine of clean.split(/\r?\n/)) {
    const line = rawLine.trim();
    const m = /^([a-z0-9-]+)\s+\d+\s+(\d+)\/(\d+)\s+.*\$(\d+(?:\.\d+)?)\s+/.exec(line);
    if (!m) continue;
    const design = m[1]!;
    const passed = Number.parseInt(m[2]!, 10);
    const total = Number.parseInt(m[3]!, 10);
    const costPerRun = Number(m[4]);
    costUsd += costPerRun * total;
    if (design === "tools-3") controlPasses = expandFraction(passed, total);
    else if (design === "tools-40") armPasses = expandFraction(passed, total);
  }
  return { controlPasses, armPasses, costUsd };
}

/** Parse `lessons/07-evals/i-ablate.ts` summary table (ablated arms + `narrow` control line). */
export function parseAblateOutput(stdout: string): {
  controlPasses: boolean[];
  armPasses: Record<string, boolean[]>;
  costUsd: number;
} {
  const clean = stripAnsi(stdout);
  let controlPasses: boolean[] = [];
  const armPasses: Record<string, boolean[]> = {};

  for (const rawLine of clean.split(/\r?\n/)) {
    const line = rawLine.trim();
    const ctlMatch = /^narrow itself:\s+(\d+)\/(\d+)\s+passed/.exec(line);
    if (ctlMatch) {
      controlPasses = expandFraction(Number.parseInt(ctlMatch[1]!, 10), Number.parseInt(ctlMatch[2]!, 10));
      continue;
    }
    const armMatch = /^([a-z0-9-]+)\s+(\d+)\/(\d+)\s+\d+\s+\d+\s+\d+(?:\.\d+)?\s+/.exec(line);
    if (armMatch) {
      const part = armMatch[1]!;
      armPasses[part] = expandFraction(Number.parseInt(armMatch[2]!, 10), Number.parseInt(armMatch[3]!, 10));
    }
  }
  // i-ablate prints relative cost ratios (`0.86×`), not dollar totals; estimate conservatively when absent.
  return { controlPasses, armPasses, costUsd: 0 };
}

/** Parse `lessons/09-composition/c-fork-cache.ts` summary line. */
export function parseForkCacheOutput(stdout: string): {
  forkCostUsd: number;
  freshCostUsd: number;
  ratio: number;
  totalCostUsd: number;
} {
  const clean = stripAnsi(stdout);
  const m = /Fork-only cost\s*=\s*\$(\d+(?:\.\d+)?)\s+vs\.\s+Fresh\s*=\s*\$(\d+(?:\.\d+)?)/i.exec(clean);
  if (!m) return { forkCostUsd: 0, freshCostUsd: 0, ratio: 0, totalCostUsd: 0 };
  const forkCostUsd = Number(m[1]);
  const freshCostUsd = Number(m[2]);
  const ratio = freshCostUsd > 0 ? forkCostUsd / freshCostUsd : 0;
  return { forkCostUsd, freshCostUsd, ratio, totalCostUsd: forkCostUsd + freshCostUsd };
}

export type ExecCanaryResult = {
  stdout: string;
  wallMs: number;
};

export type ExecCanaryFn = (argv: readonly string[], model: string) => ExecCanaryResult;

function defaultExecCanary(argv: readonly string[], model: string): ExecCanaryResult {
  const t0 = Date.now();
  const stdout = execFileSync(argv[0]!, argv.slice(1), {
    encoding: "utf8",
    env: { ...process.env, MODEL: model },
    maxBuffer: 16 * 1024 * 1024,
  });
  return { stdout, wallMs: Date.now() - t0 };
}

function withRunsOverride(argv: readonly string[], runs: number): string[] {
  const out = [...argv];
  const idx = out.indexOf("--runs");
  if (idx >= 0 && idx + 1 < out.length) {
    out[idx + 1] = String(runs);
  }
  return out;
}

export type CanaryVerdict = BehaviorCanaryVerdict | CostCanaryVerdict;

export type CanarySweepRunOpts = {
  candidateModel: string;
  controlModel: string;
  canaryIds?: readonly string[];
  runs?: number;
  maxUsd?: number;
  dryRun?: boolean;
  emit?: (line: string) => void;
  execCanary?: ExecCanaryFn;
};

export type CanarySweepRunSummary = {
  candidateModel: string;
  controlModel: string;
  spentUsd: number;
  verdicts: CanaryVerdict[];
  reopenedGuides: string[];
};

/**
 * `lessons/07-evals/i-ablate.ts` arms excluding `narrow-no-thinking`, which sends
 * `thinking: { type: "disabled" }`. Models like `claude-sonnet-5-5` reject
 * `"disabled"` with HTTP 400 (requiring `"between_tools"` instead).
 */
export const ABLATE_COMPAT_ARMS =
  "narrow-no-system,narrow-bare,narrow-no-count,narrow-bare-errors,narrow-unstrict";

export function requiresBetweenToolsThinking(model: string): boolean {
  return /^claude-(sonnet|opus)-(5-[5-9]|[6-9]-)/i.test(model);
}

function isThinkingDisabledError(err: unknown): boolean {
  const msg = err instanceof Error ? `${err.message} ${String((err as { stderr?: unknown }).stderr ?? "")}` : String(err);
  return msg.includes("between_tools") || (msg.includes("thinking") && msg.includes("disabled"));
}

function withAblateCompatArms(argv: readonly string[]): string[] {
  if (argv.includes("--arms")) return [...argv];
  return [...argv, "--arms", ABLATE_COMPAT_ARMS];
}

export function runCanarySuite(opts: CanarySweepRunOpts): CanarySweepRunSummary {
  const emit = opts.emit ?? ((line: string) => console.log(line));
  const execCanary = opts.execCanary ?? defaultExecCanary;
  const maxUsd = opts.maxUsd ?? 5;
  const selectedIds = opts.canaryIds && opts.canaryIds.length > 0 ? new Set(opts.canaryIds) : null;
  const specs: readonly CanarySpec[] = selectedIds
    ? CANARY_SUITE.filter((c) => selectedIds.has(c.id))
    : CANARY_SUITE;

  if (specs.length === 0) {
    throw new Error(`No matching canaries for: ${opts.canaryIds?.join(", ") ?? "(none)"}`);
  }

  let spentUsd = 0;
  const verdicts: CanaryVerdict[] = [];
  const reopenedGuides = new Set<string>();
  const controlArm = `control:${opts.controlModel}`;
  const candidateArm = `candidate:${opts.candidateModel}`;

  for (const spec of specs) {
    if (spentUsd >= maxUsd) {
      emit(`# budget cap reached ($${spentUsd.toFixed(4)} >= $${maxUsd.toFixed(2)}); stopping before ${spec.id}`);
      break;
    }

    const runs = spec.kind === "behavior" ? (opts.runs ?? spec.runs) : spec.runs;
    const argv = spec.kind === "behavior" ? withRunsOverride(spec.argv, runs) : [...spec.argv];

    if (opts.dryRun) {
      emit(`# DRY-RUN ${spec.id}: MODEL=${opts.controlModel} ${argv.join(" ")}`);
      emit(`# DRY-RUN ${spec.id}: MODEL=${opts.candidateModel} ${argv.join(" ")}`);
      continue;
    }

    if (spec.id === "canary-06a-gates") {
      const ctlRes = execCanary(argv, opts.controlModel);
      const ctl = parseGatesOutput(ctlRes.stdout);
      const candRes = execCanary(argv, opts.candidateModel);
      const cand = parseGatesOutput(candRes.stdout);

      spentUsd += ctl.costUsd + cand.costUsd;
      emitBehaviorRows(emit, spec.id, controlArm, ctl.passes, ctl.costUsd, ctlRes.wallMs);
      emitBehaviorRows(emit, spec.id, candidateArm, cand.passes, cand.costUsd, candRes.wallMs);

      const v = evaluateBehaviorCanary(spec, ctl.passes, cand.passes);
      verdicts.push(v);
      if (v.reopen) for (const g of v.guards_guides) reopenedGuides.add(g);
      emit(`# CANARY_VERDICT ${JSON.stringify(v)}`);
    } else if (spec.id === "canary-07h-tool-count") {
      const ctlRes = execCanary(argv, opts.controlModel);
      const ctl = parseToolCountOutput(ctlRes.stdout);
      const candRes = execCanary(argv, opts.candidateModel);
      const cand = parseToolCountOutput(candRes.stdout);

      spentUsd += ctl.costUsd + cand.costUsd;
      emitBehaviorRows(emit, spec.id, controlArm, ctl.armPasses, ctl.costUsd, ctlRes.wallMs);
      emitBehaviorRows(emit, spec.id, candidateArm, cand.armPasses, cand.costUsd, candRes.wallMs);

      const v = evaluateBehaviorCanary(spec, ctl.armPasses, cand.armPasses);
      verdicts.push(v);
      if (v.reopen) for (const g of v.guards_guides) reopenedGuides.add(g);
      emit(`# CANARY_VERDICT ${JSON.stringify(v)}`);
    } else if (spec.id === "canary-07i-ablate") {
      const needsCompat =
        requiresBetweenToolsThinking(opts.candidateModel) || requiresBetweenToolsThinking(opts.controlModel);
      let ablateArgv = needsCompat ? withAblateCompatArms(argv) : argv;
      if (needsCompat) {
        emit(
          `# API_DRIFT ${spec.id}: ${opts.candidateModel} rejects thinking.type="disabled" (requires "between_tools"); running 5 compatible arms without narrow-no-thinking`,
        );
      }
      const ctlRes = execCanary(ablateArgv, opts.controlModel);
      const ctl = parseAblateOutput(ctlRes.stdout);
      let candRes: { stdout: string; wallMs: number };
      try {
        candRes = execCanary(ablateArgv, opts.candidateModel);
      } catch (err) {
        if (!ablateArgv.includes("--arms") && isThinkingDisabledError(err)) {
          ablateArgv = withAblateCompatArms(argv);
          emit(
            `# API_DRIFT ${spec.id}: ${opts.candidateModel} rejected thinking.type="disabled"; retrying with 5 compatible arms without narrow-no-thinking`,
          );
          candRes = execCanary(ablateArgv, opts.candidateModel);
        } else {
          throw err;
        }
      }
      const cand = parseAblateOutput(candRes.stdout);

      const ctlCost = ctl.costUsd > 0 ? ctl.costUsd : spec.est_usd_per_model;
      const candCost = cand.costUsd > 0 ? cand.costUsd : spec.est_usd_per_model;
      spentUsd += ctlCost + candCost;

      const parts = Object.keys(ctl.armPasses).filter((p) => p in cand.armPasses);
      const ctlAll = parts.flatMap((p) => ctl.armPasses[p] ?? []);
      const candAll = parts.flatMap((p) => cand.armPasses[p] ?? []);
      emitBehaviorRows(emit, spec.id, controlArm, ctlAll, ctlCost, ctlRes.wallMs);
      emitBehaviorRows(emit, spec.id, candidateArm, candAll, candCost, candRes.wallMs);

      // Reopen if ANY ablated part clears the reopen bar vs. control.
      let chosenVerdict = evaluateBehaviorCanary(spec, ctlAll, candAll);
      for (const part of parts) {
        const pv = evaluateBehaviorCanary(spec, ctl.armPasses[part] ?? [], cand.armPasses[part] ?? []);
        if (pv.reopen) {
          chosenVerdict = { ...pv, reason: `part "${part}": ${pv.reason}` };
          break;
        }
      }
      verdicts.push(chosenVerdict);
      if (chosenVerdict.reopen) for (const g of chosenVerdict.guards_guides) reopenedGuides.add(g);
      emit(`# CANARY_VERDICT ${JSON.stringify(chosenVerdict)}`);
    } else if (spec.id === "canary-09c-fork-cache") {
      const ctlRatios: number[] = [];
      const candRatios: number[] = [];
      for (let b = 1; b <= runs; b++) {
        const ctlRes = execCanary(argv, opts.controlModel);
        const ctl = parseForkCacheOutput(ctlRes.stdout);
        const candRes = execCanary(argv, opts.candidateModel);
        const cand = parseForkCacheOutput(candRes.stdout);

        spentUsd += ctl.totalCostUsd + cand.totalCostUsd;
        if (ctl.ratio > 0) ctlRatios.push(ctl.ratio);
        if (cand.ratio > 0) candRatios.push(cand.ratio);

        emit(
          `RIOJA_ROW ${JSON.stringify({
            batch: b,
            arm: controlArm,
            scenario: spec.id,
            pass: ctl.ratio > 0,
            denials: 0,
            errors: ctl.ratio > 0 ? 0 : 1,
            api_usd: Number(ctl.totalCostUsd.toFixed(6)),
            wall_s: Number((ctlRes.wallMs / 1000).toFixed(2)),
          })}`,
        );
        emit(
          `RIOJA_ROW ${JSON.stringify({
            batch: b,
            arm: candidateArm,
            scenario: spec.id,
            pass: cand.ratio > 0,
            denials: 0,
            errors: cand.ratio > 0 ? 0 : 1,
            api_usd: Number(cand.totalCostUsd.toFixed(6)),
            wall_s: Number((candRes.wallMs / 1000).toFixed(2)),
          })}`,
        );
      }
      const meanCtl = ctlRatios.length ? ctlRatios.reduce((a, b) => a + b, 0) / ctlRatios.length : 0;
      const meanCand = candRatios.length ? candRatios.reduce((a, b) => a + b, 0) / candRatios.length : 0;
      const v = evaluateCostCanary(spec, meanCtl, meanCand);
      verdicts.push(v);
      if (v.reopen) for (const g of v.guards_guides) reopenedGuides.add(g);
      emit(`# CANARY_VERDICT ${JSON.stringify(v)}`);
    }
  }

  emit(`# reopened_guides=${reopenedGuides.size > 0 ? [...reopenedGuides].sort().join(",") : "none"}`);
  emit(`RIOJA_SPENT_USD=${spentUsd.toFixed(4)}`);

  return {
    candidateModel: opts.candidateModel,
    controlModel: opts.controlModel,
    spentUsd,
    verdicts,
    reopenedGuides: [...reopenedGuides].sort(),
  };
}

function emitBehaviorRows(
  emit: (line: string) => void,
  scenario: string,
  arm: string,
  passes: readonly boolean[],
  totalCostUsd: number,
  totalWallMs: number,
): void {
  const n = Math.max(1, passes.length);
  const perCost = totalCostUsd / n;
  const perWallS = totalWallMs / 1000 / n;
  for (let i = 0; i < passes.length; i++) {
    emit(
      `RIOJA_ROW ${JSON.stringify({
        batch: i + 1,
        arm,
        scenario,
        pass: passes[i],
        ...(passes[i] ? {} : { reason: `${scenario} failed` }),
        denials: 0,
        errors: 0,
        api_usd: Number(perCost.toFixed(6)),
        wall_s: Number(perWallS.toFixed(2)),
      })}`,
    );
  }
}

function main(): void {
  const { values } = parseArgs({
    options: {
      candidate: { type: "string", default: MODEL },
      control: { type: "string", default: MODEL },
      canaries: { type: "string" },
      runs: { type: "string", default: "5" },
      "max-usd": { type: "string", default: "5" },
      log: { type: "string" },
      "dry-run": { type: "boolean", default: false },
    },
  });

  const runs = Math.max(1, Number.parseInt(values.runs, 10));
  const maxUsd = Number(values["max-usd"]);
  const canaryIds = values.canaries ? values.canaries.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
  const logPath = values.log ? resolve(values.log) : null;
  const today = new Date().toISOString().slice(0, 10);
  const header = `# canary-sweep · date=${today} · candidate=${values.candidate} · control=${values.control} · runs=${runs}`;

  if (logPath) {
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(logPath, `${header}\n`, "utf8");
  }
  const emit = (line: string) => {
    console.log(line);
    if (logPath) appendFileSync(logPath, `${line}\n`, "utf8");
  };
  emit(header);

  runCanarySuite({
    candidateModel: values.candidate,
    controlModel: values.control,
    ...(canaryIds ? { canaryIds } : {}),
    runs,
    maxUsd,
    dryRun: Boolean(values["dry-run"]),
    emit,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
