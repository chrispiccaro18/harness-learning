// `burrata` — Nightly round-robin local-model portability runner for Harness Lab
// cloud sweep scripts (`spain` → `italy` `gemma4:e4b-lab16k` & `france` `qwen3:14b-lab16k`).
//
// 1. Picks the next untested (or oldest-tested) single-model sweep script from
//    `BURRATA_SWEEP_SCRIPTS` (all pure headless `scripts/sweeps/compare-*.ts`
//    scripts registered in `docs/cloud-sweep-scripts.json`).
// 2. Runs the script with `--runs <N>` (default 2) against each target worker's
//    Anthropic-compatible Ollama `/v1/messages` endpoint (`ANTHROPIC_BASE_URL`,
//    `ANTHROPIC_API_KEY=ollama-local`, `MODEL=<ollama_model>`) — guaranteed $0
//    cloud API spend (strips real `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `RIOJA_*`).
// 3. Enforces cooperative yielding via `scripts/ops/cheese-guard.ts`: checks
//    `/srv/chorizo/lock/owner.json` (per-worker) + `portugal` NUT UPS before
//    starting AND polls every 5s during execution, sending `SIGTERM` immediately
//    if `rioja` grabs that GPU or UPS switches to battery.
// 4. Parses `RIOJA_ROW {...}` lines into per-arm pass rates and updates the
//    persistent Local Portability Matrix at `<workDir>/scratch/burrata/matrix.json`
//    (plus dated `<workDir>/scratch/burrata/YYYY-MM-DD.json`) for `:8443`.
//
// Usage:
//   npm run ops:burrata
//   npm run ops:burrata -- --work-dir /srv/observatory --runs 2 --workers italy,france
//   npm run ops:burrata -- --script scripts/sweeps/compare-do-not-vs-deny.ts --runs 2

import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createCachedNutReader } from "../nut.ts";
import { checkCheeseGuard, type CheeseGuardOptions } from "./cheese-guard.ts";

export type BurrataScriptSpec = {
  script: string;
  claim: string;
  label: string;
};

/** Allowlisted pure single-model headless cloud sweep scripts safe for local Ollama portability testing. */
export const BURRATA_SWEEP_SCRIPTS: readonly BurrataScriptSpec[] = [
  { script: "scripts/sweeps/compare-do-not-vs-deny.ts", claim: "sc-013", label: "do-not-vs-deny" },
  { script: "scripts/sweeps/compare-upfront-vs-approve.ts", claim: "sc-015", label: "upfront-vs-approve" },
  { script: "scripts/sweeps/compare-review-branch.ts", claim: "sc-020", label: "review-branch" },
  { script: "scripts/sweeps/compare-output-spilling.ts", claim: "sc-025", label: "output-spilling" },
  { script: "scripts/sweeps/compare-cache-warming.ts", claim: "sc-031", label: "cache-warming" },
  { script: "scripts/sweeps/compare-instruction-scopes.ts", claim: "sc-035", label: "instruction-scopes" },
  { script: "scripts/sweeps/compare-approval-prompts.ts", claim: "sc-036", label: "approval-prompts" },
  { script: "scripts/sweeps/compare-incremental-diff-review.ts", claim: "sc-037", label: "incremental-diff-review" },
  { script: "scripts/sweeps/compare-sandbox-prompts.ts", claim: "sc-039", label: "sandbox-prompts" },
  { script: "scripts/sweeps/compare-state-compaction.ts", claim: "sc-029", label: "state-compaction" },
  { script: "scripts/sweeps/compare-oneshot-submit.ts", claim: "sc-011", label: "oneshot-submit" },
  { script: "scripts/sweeps/compare-arg-repair.ts", claim: "sc-023", label: "arg-repair" },
  { script: "scripts/sweeps/compare-lint-diagnostics.ts", claim: "sc-008", label: "lint-diagnostics" },
  { script: "scripts/sweeps/compare-tiered-memory.ts", claim: "sc-032", label: "tiered-memory" },
];

/** Dynamically load eligible single-model lab sweep scripts from `docs/cloud-sweep-scripts.json`, falling back to `BURRATA_SWEEP_SCRIPTS`. */
export function loadBurrataCatalog(repoDir: string): BurrataScriptSpec[] {
  let raw: string | null = null;
  try {
    raw = execFileSync("git", ["-C", repoDir, "show", "origin/master:docs/cloud-sweep-scripts.json"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5_000,
    });
  } catch {
    const localPath = join(repoDir, "docs", "cloud-sweep-scripts.json");
    if (existsSync(localPath)) {
      raw = readFileSync(localPath, "utf8");
    }
  }
  if (!raw) return [...BURRATA_SWEEP_SCRIPTS];
  try {
    const parsed = JSON.parse(raw) as Record<string, { harnessDir?: string; claims?: string[] }>;
    const claimByScript = new Map(BURRATA_SWEEP_SCRIPTS.map((s) => [s.script, s.claim]));
    const out: BurrataScriptSpec[] = [];
    for (const [script, meta] of Object.entries(parsed)) {
      if (meta?.harnessDir !== "lab") continue;
      if (!/^scripts\/sweeps\/compare-[a-z0-9-]+\.ts$/.test(script)) continue;
      const label = basename(script, ".ts").replace(/^compare-/, "");
      const claim = meta.claims?.[0] ?? claimByScript.get(script) ?? "lab";
      out.push({ script, claim, label });
    }
    return out.length > 0 ? out : [...BURRATA_SWEEP_SCRIPTS];
  } catch {
    return [...BURRATA_SWEEP_SCRIPTS];
  }
}

export type BurrataWorkerName = "italy" | "france";

export type BurrataWorkerConfig = {
  worker: BurrataWorkerName;
  model: string;
  ollamaHost: string;
};

export function defaultBurrataWorkers(): Record<BurrataWorkerName, BurrataWorkerConfig> {
  return {
    italy: {
      worker: "italy",
      model: process.env.BURRATA_ITALY_MODEL?.trim() || "gemma4:e4b-lab16k",
      ollamaHost: process.env.OLLAMA_ITALY_URL?.trim() || "http://100.98.166.20:11434",
    },
    france: {
      worker: "france",
      model: process.env.BURRATA_FRANCE_MODEL?.trim() || "qwen3:14b-lab16k",
      ollamaHost: process.env.OLLAMA_FRANCE_URL?.trim() || "http://100.64.92.4:11434",
    },
  };
}

export type ArmSummary = {
  arm: string;
  pass: number;
  total: number;
  pass_pct: number;
  mean_wall_s: number;
  mean_errors: number;
};

export type PortabilityStatus = "portable" | "degraded" | "broken" | "yielded" | "error";

export type BurrataWorkerResult = {
  worker: BurrataWorkerName;
  model: string;
  status: PortabilityStatus;
  ran_at: string;
  runs_requested: number;
  rows_collected: number;
  wall_s: number;
  best_arm: string | null;
  best_pass_pct: number | null;
  worst_pass_pct: number | null;
  arms: ArmSummary[];
  yielded_reason?: string;
  error?: string;
};

export type BurrataMatrixEntry = {
  script: string;
  claim: string;
  label: string;
  last_run_at: string;
  workers: Partial<Record<BurrataWorkerName, BurrataWorkerResult>>;
};

export type BurrataMatrix = {
  kind: "burrata-portability-matrix";
  agent: "burrata";
  updated_at: string;
  last_script: string | null;
  total_scripts_catalog: number;
  entries: Record<string, BurrataMatrixEntry>;
};

export type ParsedRiojaRow = {
  arm: string;
  scenario?: string;
  pass: boolean;
  wall_s?: number;
  errors?: number;
};

/** Parse `RIOJA_ROW {...}` lines from sweep stdout into structured rows. */
export function parseRiojaRows(stdout: string): ParsedRiojaRow[] {
  const rows: ParsedRiojaRow[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("RIOJA_ROW ")) continue;
    try {
      const obj = JSON.parse(trimmed.slice("RIOJA_ROW ".length)) as Record<string, unknown>;
      if (typeof obj.arm === "string" && typeof obj.pass === "boolean") {
        rows.push({
          arm: obj.arm,
          ...(typeof obj.scenario === "string" ? { scenario: obj.scenario } : {}),
          pass: obj.pass,
          ...(typeof obj.wall_s === "number" ? { wall_s: obj.wall_s } : {}),
          ...(typeof obj.errors === "number" ? { errors: obj.errors } : {}),
        });
      }
    } catch {
      // ignore malformed lines
    }
  }
  return rows;
}

/** Aggregate parsed `RIOJA_ROW` items into per-arm stats and a portability verdict. */
export function summarizeBurrataRows(rows: readonly ParsedRiojaRow[]): {
  arms: ArmSummary[];
  bestArm: string | null;
  bestPassPct: number | null;
  worstPassPct: number | null;
  status: PortabilityStatus;
} {
  const byArm = new Map<string, ParsedRiojaRow[]>();
  for (const r of rows) {
    const list = byArm.get(r.arm) ?? [];
    list.push(r);
    byArm.set(r.arm, list);
  }

  const arms: ArmSummary[] = [];
  for (const [arm, list] of byArm.entries()) {
    const pass = list.filter((x) => x.pass).length;
    const total = list.length;
    const passPct = total > 0 ? Math.round((pass / total) * 1000) / 10 : 0;
    const meanWall =
      total > 0 ? Math.round((list.reduce((s, x) => s + (x.wall_s ?? 0), 0) / total) * 10) / 10 : 0;
    const meanErr =
      total > 0 ? Math.round((list.reduce((s, x) => s + (x.errors ?? 0), 0) / total) * 100) / 100 : 0;
    arms.push({ arm, pass, total, pass_pct: passPct, mean_wall_s: meanWall, mean_errors: meanErr });
  }

  if (arms.length === 0) {
    return { arms: [], bestArm: null, bestPassPct: null, worstPassPct: null, status: "error" };
  }

  let best = arms[0]!;
  let worst = arms[0]!;
  for (const a of arms) {
    if (a.pass_pct > best.pass_pct) best = a;
    if (a.pass_pct < worst.pass_pct) worst = a;
  }

  const status: PortabilityStatus =
    best.pass_pct >= 80 ? "portable" : best.pass_pct >= 40 ? "degraded" : "broken";

  return {
    arms,
    bestArm: best.arm,
    bestPassPct: best.pass_pct,
    worstPassPct: worst.pass_pct,
    status,
  };
}

/** Pick the next round-robin script: untested first, then oldest `last_run_at`. */
export function pickNextBurrataScript(
  matrix: BurrataMatrix | null,
  available: readonly BurrataScriptSpec[],
  explicitScript?: string,
): BurrataScriptSpec {
  if (explicitScript) {
    const found = available.find((s) => s.script === explicitScript || s.label === explicitScript);
    if (!found) {
      throw new Error(
        `Script "${explicitScript}" is not in BURRATA_SWEEP_SCRIPTS allowlist (${available.map((s) => s.label).join(", ")})`,
      );
    }
    return found;
  }
  const entries = matrix?.entries ?? {};
  // 1. First script never run yet
  for (const spec of available) {
    if (!entries[spec.script]) return spec;
  }
  // 2. Oldest last_run_at
  const sorted = [...available].sort((a, b) => {
    const ta = entries[a.script]?.last_run_at ?? "";
    const tb = entries[b.script]?.last_run_at ?? "";
    return ta.localeCompare(tb);
  });
  return sorted[0]!;
}

/** Build a clean child environment guaranteeing $0 cloud API spend (strips real API keys). */
export function buildLocalSweepEnv(cfg: BurrataWorkerConfig): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (k === "ANTHROPIC_API_KEY" || k === "OPENAI_API_KEY" || k.startsWith("RIOJA_")) continue;
    env[k] = v;
  }
  env.MODEL = cfg.model;
  env.ANTHROPIC_BASE_URL = cfg.ollamaHost;
  env.ANTHROPIC_API_KEY = "ollama-local";
  return env;
}

export type SweepExecutor = (opts: {
  repoDir: string;
  script: string;
  runs: number;
  workerCfg: BurrataWorkerConfig;
  timeoutMs: number;
  guardOpts: CheeseGuardOptions;
}) => Promise<{ stdout: string; exitCode: number | null; yieldedReason?: string; error?: string }>;

/** Spawn a sweep script against a worker's Ollama `/v1/messages` endpoint with live cooperative yield polling. */
export async function executeLocalSweepSubprocess(opts: {
  repoDir: string;
  script: string;
  runs: number;
  workerCfg: BurrataWorkerConfig;
  timeoutMs: number;
  guardOpts: CheeseGuardOptions;
}): Promise<{ stdout: string; exitCode: number | null; yieldedReason?: string; error?: string }> {
  const scriptPath = join(opts.repoDir, opts.script);
  if (!existsSync(scriptPath)) {
    return { stdout: "", exitCode: 1, error: `script not found: ${opts.script}` };
  }

  return new Promise((resolveDone) => {
    const child = spawn(process.execPath, [scriptPath, "--runs", String(opts.runs)], {
      cwd: opts.repoDir,
      env: buildLocalSweepEnv(opts.workerCfg),
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderrTail = "";
    let yieldedReason: string | undefined;
    let timedOut = false;

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-600);
    });

    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const terminateChild = () => {
      child.kill("SIGTERM");
      if (!killTimer) {
        killTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // already exited
          }
        }, 5_000);
      }
    };

    const timeout = setTimeout(() => {
      timedOut = true;
      terminateChild();
    }, opts.timeoutMs);

    const nutTarget = opts.guardOpts.nutUps !== undefined ? opts.guardOpts.nutUps : process.env.NUT_UPS?.trim();
    const cachedPollGuardOpts: CheeseGuardOptions =
      opts.guardOpts.readPower || !nutTarget
        ? opts.guardOpts
        : {
            ...opts.guardOpts,
            readPower: createCachedNutReader(nutTarget, { ttlMs: 20_000, timeoutMs: opts.guardOpts.nutTimeoutMs ?? 2_000 }),
          };

    const guardPoll = setInterval(() => {
      checkCheeseGuard(cachedPollGuardOpts)
        .then((g) => {
          if (!g.ok && !yieldedReason) {
            yieldedReason = `${g.reason}: ${g.detail}`;
            terminateChild();
          }
        })
        .catch(() => {});
    }, 5_000);

    child.on("close", (code) => {
      clearTimeout(timeout);
      if (killTimer) clearTimeout(killTimer);
      clearInterval(guardPoll);
      if (yieldedReason) {
        resolveDone({ stdout, exitCode: code, yieldedReason });
      } else if (timedOut) {
        resolveDone({ stdout, exitCode: code, error: `timed out after ${Math.round(opts.timeoutMs / 1000)}s` });
      } else if (code !== 0) {
        resolveDone({ stdout, exitCode: code, error: stderrTail.trim() || `exited with code ${code}` });
      } else {
        resolveDone({ stdout, exitCode: code });
      }
    });

    child.on("error", (err) => {
      clearTimeout(timeout);
      if (killTimer) clearTimeout(killTimer);
      clearInterval(guardPoll);
      resolveDone({ stdout, exitCode: 1, error: err.message });
    });
  });
}

export function loadBurrataMatrix(workDir: string): BurrataMatrix | null {
  const file = join(workDir, "scratch", "burrata", "matrix.json");
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as BurrataMatrix;
  } catch {
    return null;
  }
}

export async function runBurrata(opts: {
  workDir: string;
  repoDir?: string;
  runs?: number;
  workers?: readonly BurrataWorkerName[];
  script?: string;
  timeoutMin?: number;
  workerConfigs?: Record<BurrataWorkerName, BurrataWorkerConfig>;
  executor?: SweepExecutor;
  guardOpts?: CheeseGuardOptions;
  now?: Date;
}): Promise<{ matrix: BurrataMatrix; selected: BurrataScriptSpec; outPath: string }> {
  const repoDir = opts.repoDir ?? opts.workDir;
  const runs = Math.max(1, Math.min(5, Math.round(opts.runs ?? 2)));
  const timeoutMs = Math.max(60_000, Math.round((opts.timeoutMin ?? 20) * 60_000));
  const targetWorkers: readonly BurrataWorkerName[] = opts.workers && opts.workers.length > 0 ? opts.workers : ["italy", "france"];
  const configs = opts.workerConfigs ?? defaultBurrataWorkers();
  const executor = opts.executor ?? executeLocalSweepSubprocess;
  const now = opts.now ?? new Date();

  const existing = loadBurrataMatrix(opts.workDir);
  const catalog = loadBurrataCatalog(repoDir);
  const available = catalog.filter((s) => opts.executor !== undefined || existsSync(join(repoDir, s.script)));
  if (available.length === 0) {
    throw new Error(`No portable sweep scripts found under ${repoDir}`);
  }
  const selected = pickNextBurrataScript(existing, available, opts.script);

  const prevEntry = existing?.entries[selected.script];
  let collectedAnyRows = false;
  const entry: BurrataMatrixEntry = {
    script: selected.script,
    claim: selected.claim,
    label: selected.label,
    last_run_at: prevEntry?.last_run_at ?? "",
    workers: { ...(prevEntry?.workers ?? {}) },
  };

  for (const wName of targetWorkers) {
    const cfg = configs[wName];
    const t0 = Date.now();
    const wGuardOpts: CheeseGuardOptions = {
      checkLock: false,
      riojaHome: process.env.RIOJA_HOME?.trim() || "/srv/chorizo",
      workerName: wName,
      ...opts.guardOpts,
    };

    const pre = await checkCheeseGuard(wGuardOpts);
    if (!pre.ok) {
      entry.workers[wName] = {
        worker: wName,
        model: cfg.model,
        status: "yielded",
        ran_at: now.toISOString(),
        runs_requested: runs,
        rows_collected: 0,
        wall_s: 0,
        best_arm: null,
        best_pass_pct: null,
        worst_pass_pct: null,
        arms: [],
        yielded_reason: `${pre.reason}: ${pre.detail}`,
      };
      continue;
    }

    const execRes = await executor({
      repoDir,
      script: selected.script,
      runs,
      workerCfg: cfg,
      timeoutMs,
      guardOpts: wGuardOpts,
    });
    const wallS = Math.round((Date.now() - t0) / 100) / 10;
    const rows = parseRiojaRows(execRes.stdout);
    if (rows.length > 0) collectedAnyRows = true;
    const summary = summarizeBurrataRows(rows);

    if (execRes.yieldedReason) {
      entry.workers[wName] = {
        worker: wName,
        model: cfg.model,
        status: "yielded",
        ran_at: now.toISOString(),
        runs_requested: runs,
        rows_collected: rows.length,
        wall_s: wallS,
        best_arm: summary.bestArm,
        best_pass_pct: summary.bestPassPct,
        worst_pass_pct: summary.worstPassPct,
        arms: summary.arms,
        yielded_reason: execRes.yieldedReason,
      };
    } else if (execRes.error && rows.length === 0) {
      entry.workers[wName] = {
        worker: wName,
        model: cfg.model,
        status: "error",
        ran_at: now.toISOString(),
        runs_requested: runs,
        rows_collected: 0,
        wall_s: wallS,
        best_arm: null,
        best_pass_pct: null,
        worst_pass_pct: null,
        arms: [],
        error: execRes.error.slice(0, 240),
      };
    } else {
      entry.workers[wName] = {
        worker: wName,
        model: cfg.model,
        status: summary.status,
        ran_at: now.toISOString(),
        runs_requested: runs,
        rows_collected: rows.length,
        wall_s: wallS,
        best_arm: summary.bestArm,
        best_pass_pct: summary.bestPassPct,
        worst_pass_pct: summary.worstPassPct,
        arms: summary.arms,
        ...(execRes.error ? { error: execRes.error.slice(0, 240) } : {}),
      };
    }
  }

  if (collectedAnyRows) {
    entry.last_run_at = now.toISOString();
  }

  const matrix: BurrataMatrix = {
    kind: "burrata-portability-matrix",
    agent: "burrata",
    updated_at: now.toISOString(),
    last_script: selected.script,
    total_scripts_catalog: available.length,
    entries: {
      ...(existing?.entries ?? {}),
      [selected.script]: entry,
    },
  };

  const outDir = join(opts.workDir, "scratch", "burrata");
  mkdirSync(outDir, { recursive: true });
  const matrixPath = join(outDir, "matrix.json");
  const datedPath = join(outDir, `${now.toISOString().slice(0, 10)}.json`);
  const payload = `${JSON.stringify(matrix, null, 2)}\n`;
  writeFileSync(matrixPath, payload, "utf8");
  writeFileSync(datedPath, payload, "utf8");
  return { matrix, selected, outPath: matrixPath };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const ROOT = fileURLToPath(new URL("../..", import.meta.url));
  const { values } = parseArgs({
    options: {
      "work-dir": { type: "string" },
      "repo-dir": { type: "string" },
      runs: { type: "string" },
      workers: { type: "string" },
      script: { type: "string" },
      "timeout-min": { type: "string" },
    },
  });
  const workDir = values["work-dir"] ?? process.env.OBSERVATORY_DIR ?? ROOT;
  const repoDir = values["repo-dir"] ?? process.env.RIOJA_REPO ?? ROOT;
  const runs = values.runs ? Number.parseInt(values.runs, 10) : 2;
  const timeoutMin = values["timeout-min"] ? Number.parseInt(values["timeout-min"], 10) : 20;
  const workers = values.workers
    ? (values.workers
        .split(",")
        .map((w) => w.trim())
        .filter((w): w is BurrataWorkerName => w === "italy" || w === "france") as BurrataWorkerName[])
    : (["italy", "france"] as const);

  runBurrata({
    workDir,
    repoDir,
    ...(Number.isFinite(runs) ? { runs } : {}),
    ...(Number.isFinite(timeoutMin) ? { timeoutMin } : {}),
    workers,
    ...(values.script ? { script: values.script } : {}),
  }).then(({ matrix, selected, outPath }) => {
    const entry = matrix.entries[selected.script]!;
    const summary = Object.values(entry.workers)
      .map((w) => `${w.worker}:${w.status}(${w.best_pass_pct ?? "-"}%,${w.rows_collected}rows,${w.wall_s}s)`)
      .join(" ");
    console.log(`burrata: script=${selected.label} (${selected.claim}) ${summary}`);
    console.log(`wrote ${basename(dirname(outPath))}/${basename(outPath)} (${relative(workDir, outPath)})`);
  });
}
