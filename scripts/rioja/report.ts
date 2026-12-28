// Deterministic Stage 4 report & receipt generator for `rioja` sweeps
// (docs/ecosystem.md#runs-on-local-gpus).
//
// Reads fetched artifacts (`status.json`, `attempt-N/run.json`, worker logs),
// verifies `run_sha256` and per-worker `log_sha256`, parses batch rows, runs
// Lesson 07e two-sided permutation tests, and writes:
//   - field/<harness>/runs/<job>-<worker>-<date>.log
//   - field/<harness>/runs/<job>.md
//   - field/<harness>/runs/<job>.receipt.json

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";
import { deriveQueue, type QueueOpenedEvent, type QueueReceipt, readQueueEvents, validateReceipt } from "../queue.ts";
import { harnessFromPath, jobOutputDirFromPath, type RiojaJob } from "./job.ts";
import type { JobStatus } from "./store.ts";

export type StepRecord = {
  exit: number | null;
  wall_s: number;
  log: string;
  log_sha256: string;
  spent_usd: number | null;
};

export type RunRecord = {
  job: string;
  queue_id: string;
  sha: string;
  harness: string;
  attempt: number;
  workers: Record<string, { preflight?: StepRecord; main?: StepRecord }>;
  spent_usd: number;
  traces: { path: string; sha256: string; bytes: number }[];
};

export type LogHeader = {
  harnessVersion?: string;
  harnessOrigin?: string;
  leadModel?: string;
  localModel?: string;
  models?: string[];
  thinking?: string;
  batches?: number;
  totalUsd?: number;
  totalRuns?: number;
};

export type SpygameFindings = {
  game_bug: number;
  ux_mismatch: number;
  perception_error: number;
  harness_error: number;
  observation: number;
};

export type SpygameRowMeta = {
  seed: number;
  verdict: string;
  steps: number;
  totalActions: number;
  invalidOrNoop: number;
  findings: SpygameFindings;
};

export type ParsedRow = {
  worker: string;
  batch: number;
  arm: string;
  scenario: string;
  denials: number;
  errors: number;
  api_usd: number;
  lead_usd: number;
  worker_usd: number;
  wall_s: number;
  pass: boolean;
  reason: string | null;
  spygame?: SpygameRowMeta;
};

export type ArmWorkerStats = {
  passed: number;
  total: number;
};

export type SpygameArmAggregate = {
  meanSteps: number;
  totalActions: number;
  totalInvalidOrNoop: number;
  invalidOrNoopRate: number;
  costPerWinUsd: number | null;
  findings: SpygameFindings;
};

export type ArmAggregate = {
  arm: string;
  passed: number;
  total: number;
  byWorker: Record<string, ArmWorkerStats>;
  meanDenials: number;
  meanErrors: number;
  totalApiUsd: number;
  meanApiUsd: number;
  minApiUsd: number;
  maxApiUsd: number;
  meanWallS: number;
  minWallS: number;
  maxWallS: number;
  spygame?: SpygameArmAggregate;
};

export type ScenarioCell = {
  passed: number;
  total: number;
  byWorker: Record<string, ArmWorkerStats>;
  failureReasons: Record<string, number>;
};

export type PermutationComparison = {
  scope: string; // "Overall" or scenario id
  arm: string;
  control: string;
  byWorker: Record<string, { diffPp: number; p: number; nArm: number; nControl: number }>;
  pooled: { diffPp: number; p: number; nArm: number; nControl: number };
};

export type SweepSummary = {
  workers: string[];
  arms: string[];
  scenarios: string[];
  batchesPerWorker: number;
  armStats: ArmAggregate[];
  matrix: Record<string, Record<string, ScenarioCell>>;
  comparisons: PermutationComparison[];
};

export type VerifiedJobBundle = {
  status: JobStatus;
  run: RunRecord;
  runSha256: string;
  harnessName: string;
  outputDir: string;
  jobSpec: RiojaJob | null;
  opened: QueueOpenedEvent | null;
  workerLogs: Record<string, string>;
};

const ANSI_RE = /\x1b\[[0-9;]*m/g;
const ROW_RE =
  /^b=(\d+)\s+\[([^\]]+)\]\s+(\S+)\s+.*?den=(\d+)\s+err=(\d+)\s+api=\$(\d+(?:\.\d+)?)\s+\(lead=\$(\d+(?:\.\d+)?)\s+w=\$(\d+(?:\.\d+)?)\)\s+(\d+(?:\.\d+)?)s\s+->\s+(PASS|FAIL)(?:\s+\((.*)\))?\s*$/;
const CLOUD_ROW_RE =
  /^b=?(\d+)\s+\[([^\]]+)\]\s+(\S+)(?:\s+(.*?))?\s+\$(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)s\s+->\s+(PASS|FAIL)(?:\s+\((.*)\))?\s*$/;
const SPYGAME_ROW_RE =
  /^seed=(\d+)\s+(?:arm|shape)=(\S+)\s+verdict=(\S+)\s+steps=\s*(\d+)\s+(.*?)\s+cost=\$(\d+(?:\.\d+)?)(?:\([^)]*\))?\s+wall=(\d+(?:\.\d+)?)s(?:\s+findings=(\S+))?\s*$/;
const RIOJA_ROW_RE = /^RIOJA_ROW\s+(\{.*\})\s*$/;

function emptySpygameFindings(): SpygameFindings {
  return { game_bug: 0, ux_mismatch: 0, perception_error: 0, harness_error: 0, observation: 0 };
}

function parseSpygameFindings(raw: string | undefined): SpygameFindings {
  const f = emptySpygameFindings();
  if (!raw) return f;
  const bug = /bug:(\d+)/.exec(raw);
  const ux = /ux:(\d+)/.exec(raw);
  const per = /per:(\d+)/.exec(raw);
  const har = /har:(\d+)/.exec(raw);
  const obs = /obs:(\d+)/.exec(raw);
  if (bug) f.game_bug = Number.parseInt(bug[1]!, 10);
  if (ux) f.ux_mismatch = Number.parseInt(ux[1]!, 10);
  if (per) f.perception_error = Number.parseInt(per[1]!, 10);
  if (har) f.harness_error = Number.parseInt(har[1]!, 10);
  if (obs) f.observation = Number.parseInt(obs[1]!, 10);
  return f;
}

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, "");
}

export function sha256Bytes(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

/** Lesson 07e Fisher-Yates two-sided permutation test for pass-rate gaps (Mulberry32, seed=7). */
export function permutationTest(control: readonly boolean[], arm: readonly boolean[], samples = 4000, seed = 7): { observed: number; p: number } {
  const rate = (xs: readonly boolean[]) => xs.filter(Boolean).length / Math.max(1, xs.length);
  const observed = rate(arm) - rate(control);
  const pool = [...control, ...arm];
  let s = seed >>> 0;
  const rand = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), s | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  let asBig = 0;
  for (let k = 0; k < samples; k++) {
    for (let i = pool.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [pool[i], pool[j]] = [pool[j]!, pool[i]!];
    }
    if (Math.abs(rate(pool.slice(control.length)) - rate(pool.slice(0, control.length))) >= Math.abs(observed) - 1e-9) {
      asBig++;
    }
  }
  return { observed, p: asBig / samples };
}

/** Parse a customer-ops, experiment, or spygame rioja sweep log into header metadata and per-run rows. */
export function parseSweepLog(rawText: string, worker: string): { header: LogHeader; rows: ParsedRow[] } {
  const text = stripAnsi(rawText);
  const header: LogHeader = {};
  const rows: ParsedRow[] = [];
  const seedToBatch = new Map<number, number>();

  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    const ver = /^harness version\s+(\S+)\s+\(([^)]+)\)/.exec(trimmed);
    if (ver) {
      header.harnessVersion = ver[1]!;
      header.harnessOrigin = ver[2]!;
      continue;
    }
    const models = /\(lead=([^,]+),\s*local=([^,]+),\s*thinking=([^)]+)\):\s*\d+\s*arms\s*[×x]\s*\d+\s*scenarios\s*[×x]\s*(\d+)\s*batch/.exec(trimmed);
    if (models) {
      header.leadModel = models[1]!.trim();
      header.localModel = models[2]!.trim();
      header.thinking = models[3]!.trim();
      header.batches = Number.parseInt(models[4]!, 10);
      continue;
    }
    if (trimmed.startsWith("#")) {
      const mModels = /\bmodels=([^\s·]+)/.exec(trimmed);
      if (mModels && !header.models) {
        const list = [...new Set(mModels[1]!.split(",").map((s) => s.trim()).filter(Boolean))];
        if (list.length > 0) header.models = list;
      }
      const mCandidate = /\bcandidate=([^\s·]+)/.exec(trimmed);
      const mControl = /\bcontrol=([^\s·]+)/.exec(trimmed);
      if ((mCandidate || mControl) && !header.models) {
        const list = [...new Set([mCandidate?.[1], mControl?.[1]].filter((m): m is string => Boolean(m)))];
        if (list.length > 0) header.models = list;
      }
      const mModel = /\bmodel=([^\s·]+)/.exec(trimmed);
      if (mModel && !header.leadModel) header.leadModel = mModel[1]!;
      const mHarness = /\bharness=([^\s·]+)/.exec(trimmed);
      if (mHarness && !header.harnessVersion) header.harnessVersion = mHarness[1]!;
      const mTot = /total_cost=\$(\d+(?:\.\d+)?)\s+runs=(\d+)/.exec(trimmed);
      if (mTot) {
        header.totalUsd = Number(mTot[1]);
        header.totalRuns = Number.parseInt(mTot[2]!, 10);
      }
      continue;
    }
    const spyHeader = /\bplayer=(\S+)\s+monitor=(\S+)/.exec(trimmed);
    if (spyHeader) {
      if (!header.leadModel) header.leadModel = spyHeader[1]!;
      continue;
    }
    const tot = /^total_anthropic_api_usd=\$(\d+(?:\.\d+)?)\s+runs=(\d+)/.exec(trimmed);
    if (tot) {
      header.totalUsd = Number(tot[1]);
      header.totalRuns = Number.parseInt(tot[2]!, 10);
      continue;
    }
    const riojaSpent = /^RIOJA_SPENT_USD=\$?(\d+(?:\.\d+)?)\b/.exec(trimmed);
    if (riojaSpent) {
      header.totalUsd = Number(riojaSpent[1]);
      continue;
    }
    const grandSpy = /^Grand total API spend:\s*\$(\d+(?:\.\d+)?)\s+across\s+(\d+)\s+fights/.exec(trimmed);
    if (grandSpy) {
      header.totalUsd = Number(grandSpy[1]);
      header.totalRuns = Number.parseInt(grandSpy[2]!, 10);
      continue;
    }

    // 1. Machine-readable JSONL row (`RIOJA_ROW {...}`)
    const jr = RIOJA_ROW_RE.exec(trimmed);
    if (jr) {
      try {
        const obj = JSON.parse(jr[1]!) as Record<string, unknown>;
        const batch = typeof obj.batch === "number" ? obj.batch : 1;
        const arm = typeof obj.arm === "string" ? obj.arm : "";
        const scenario = typeof obj.scenario === "string" ? obj.scenario : "default";
        const pass = Boolean(obj.pass);
        if (arm) {
          const apiUsd = typeof obj.api_usd === "number" ? obj.api_usd : 0;
          const row: ParsedRow = {
            worker,
            batch,
            arm,
            scenario,
            denials: typeof obj.denials === "number" ? obj.denials : 0,
            errors: typeof obj.errors === "number" ? obj.errors : 0,
            api_usd: apiUsd,
            lead_usd: typeof obj.lead_usd === "number" ? obj.lead_usd : apiUsd,
            worker_usd: typeof obj.worker_usd === "number" ? obj.worker_usd : 0,
            wall_s: typeof obj.wall_s === "number" ? obj.wall_s : 0,
            pass,
            reason: pass ? null : (typeof obj.reason === "string" && obj.reason ? obj.reason : "failed"),
          };
          if (typeof obj.seed === "number" || typeof obj.steps === "number") {
            const rawF = (obj.findings && typeof obj.findings === "object" ? obj.findings : {}) as Record<string, unknown>;
            row.spygame = {
              seed: typeof obj.seed === "number" ? obj.seed : batch,
              verdict: typeof obj.verdict === "string" ? obj.verdict : (pass ? "win" : "loss"),
              steps: typeof obj.steps === "number" ? obj.steps : 0,
              totalActions: typeof obj.total_actions === "number" ? obj.total_actions : 0,
              invalidOrNoop: typeof obj.invalid_or_noop === "number" ? obj.invalid_or_noop : 0,
              findings: {
                game_bug: typeof rawF.game_bug === "number" ? rawF.game_bug : 0,
                ux_mismatch: typeof rawF.ux_mismatch === "number" ? rawF.ux_mismatch : 0,
                perception_error: typeof rawF.perception_error === "number" ? rawF.perception_error : 0,
                harness_error: typeof rawF.harness_error === "number" ? rawF.harness_error : 0,
                observation: typeof rawF.observation === "number" ? rawF.observation : 0,
              },
            };
          }
          rows.push(row);
        }
      } catch {
        // Ignore malformed JSON row
      }
      continue;
    }

    // 2. Mixed-model row (`compare-mixed-models.ts`)
    const m = ROW_RE.exec(trimmed);
    if (m) {
      rows.push({
        worker,
        batch: Number.parseInt(m[1]!, 10),
        arm: m[2]!.trim(),
        scenario: m[3]!.trim(),
        denials: Number.parseInt(m[4]!, 10),
        errors: Number.parseInt(m[5]!, 10),
        api_usd: Number(m[6]),
        lead_usd: Number(m[7]),
        worker_usd: Number(m[8]),
        wall_s: Number(m[9]),
        pass: m[10] === "PASS",
        reason: m[10] === "FAIL" ? (m[11]?.trim() || "failed") : null,
      });
      continue;
    }

    // 3. Generic cloud-sweep row (`compare-shapes.ts`, `compare-defense-stack.ts`, `compare-shared-tools.ts`, etc.)
    const cm = CLOUD_ROW_RE.exec(trimmed);
    if (cm) {
      const mid = cm[4] ?? "";
      const denM = /\bden=(\d+)/.exec(mid);
      const errM = /\berr=(\d+)/.exec(mid);
      const apiUsd = Number(cm[5]);
      rows.push({
        worker,
        batch: Number.parseInt(cm[1]!, 10),
        arm: cm[2]!.trim(),
        scenario: cm[3]!.trim(),
        denials: denM ? Number.parseInt(denM[1]!, 10) : 0,
        errors: errM ? Number.parseInt(errM[1]!, 10) : 0,
        api_usd: apiUsd,
        lead_usd: apiUsd,
        worker_usd: 0,
        wall_s: Number(cm[6]),
        pass: cm[7] === "PASS",
        reason: cm[7] === "FAIL" ? (cm[8]?.trim() || "failed") : null,
      });
      continue;
    }

    // 4. Spygame fight row (`field/spygame/compare-keyframes.ts`, `compare-shapes.ts`, etc.)
    const sm = SPYGAME_ROW_RE.exec(trimmed);
    if (sm) {
      const seed = Number.parseInt(sm[1]!, 10);
      if (!seedToBatch.has(seed)) seedToBatch.set(seed, seedToBatch.size + 1);
      const batch = seedToBatch.get(seed)!;
      const arm = sm[2]!.trim();
      const verdict = sm[3]!.trim();
      const steps = Number.parseInt(sm[4]!, 10);
      const mid = sm[5] ?? "";
      const apiUsd = Number(sm[6]);
      const wallS = Number(sm[7]);
      const findings = parseSpygameFindings(sm[8]);
      const actsM = /\bacts=(\d+)/.exec(mid);
      const invM = /\b(?:invalid|noop|noopDrag)=(\d+)\/(\d+)/.exec(mid);
      const totalActions = actsM ? Number.parseInt(actsM[1]!, 10) : (invM ? Number.parseInt(invM[2]!, 10) : 0);
      const invalidOrNoop = invM ? Number.parseInt(invM[1]!, 10) : 0;
      const pass = verdict === "win";
      rows.push({
        worker,
        batch,
        arm,
        scenario: "fight",
        denials: 0,
        errors: 0,
        api_usd: apiUsd,
        lead_usd: apiUsd,
        worker_usd: 0,
        wall_s: wallS,
        pass,
        reason: pass ? null : verdict,
        spygame: {
          seed,
          verdict,
          steps,
          totalActions,
          invalidOrNoop,
          findings,
        },
      });
    }
  }
  return { header, rows };
}

/** Aggregate parsed rows across workers into arm stats, per-scenario matrix, and 07e permutation tests. */
export function summarizeSweep(rows: readonly ParsedRow[], workers: readonly string[]): SweepSummary {
  const arms: string[] = [];
  const scenarios: string[] = [];
  let maxBatch = 0;
  for (const r of rows) {
    if (!arms.includes(r.arm)) arms.push(r.arm);
    if (!scenarios.includes(r.scenario)) scenarios.push(r.scenario);
    if (r.batch > maxBatch) maxBatch = r.batch;
  }

  const armStats: ArmAggregate[] = arms.map((arm) => {
    const ar = rows.filter((r) => r.arm === arm);
    const byWorker: Record<string, ArmWorkerStats> = {};
    for (const w of workers) {
      const wr = ar.filter((r) => r.worker === w);
      byWorker[w] = { passed: wr.filter((r) => r.pass).length, total: wr.length };
    }
    const total = ar.length;
    const passed = ar.filter((r) => r.pass).length;
    const totalApiUsd = ar.reduce((s, r) => s + r.api_usd, 0);
    const apis = ar.map((r) => r.api_usd);
    const walls = ar.map((r) => r.wall_s);
    const spyRows = ar.filter((r) => r.spygame !== undefined);
    let spygame: SpygameArmAggregate | undefined;
    if (spyRows.length > 0) {
      const totalActions = spyRows.reduce((s, r) => s + r.spygame!.totalActions, 0);
      const totalInvalidOrNoop = spyRows.reduce((s, r) => s + r.spygame!.invalidOrNoop, 0);
      const findings = emptySpygameFindings();
      for (const r of spyRows) {
        findings.game_bug += r.spygame!.findings.game_bug;
        findings.ux_mismatch += r.spygame!.findings.ux_mismatch;
        findings.perception_error += r.spygame!.findings.perception_error;
        findings.harness_error += r.spygame!.findings.harness_error;
        findings.observation += r.spygame!.findings.observation;
      }
      spygame = {
        meanSteps: spyRows.reduce((s, r) => s + r.spygame!.steps, 0) / spyRows.length,
        totalActions,
        totalInvalidOrNoop,
        invalidOrNoopRate: totalActions > 0 ? totalInvalidOrNoop / totalActions : 0,
        costPerWinUsd: passed > 0 ? totalApiUsd / passed : null,
        findings,
      };
    }
    return {
      arm,
      passed,
      total,
      byWorker,
      meanDenials: total > 0 ? ar.reduce((s, r) => s + r.denials, 0) / total : 0,
      meanErrors: total > 0 ? ar.reduce((s, r) => s + r.errors, 0) / total : 0,
      totalApiUsd,
      meanApiUsd: total > 0 ? totalApiUsd / total : 0,
      minApiUsd: apis.length > 0 ? Math.min(...apis) : 0,
      maxApiUsd: apis.length > 0 ? Math.max(...apis) : 0,
      meanWallS: total > 0 ? walls.reduce((s, x) => s + x, 0) / total : 0,
      minWallS: walls.length > 0 ? Math.min(...walls) : 0,
      maxWallS: walls.length > 0 ? Math.max(...walls) : 0,
      ...(spygame ? { spygame } : {}),
    };
  });

  const matrix: Record<string, Record<string, ScenarioCell>> = {};
  for (const sc of scenarios) {
    matrix[sc] = {};
    for (const arm of arms) {
      const sr = rows.filter((r) => r.scenario === sc && r.arm === arm);
      const byWorker: Record<string, ArmWorkerStats> = {};
      for (const w of workers) {
        const wr = sr.filter((r) => r.worker === w);
        byWorker[w] = { passed: wr.filter((r) => r.pass).length, total: wr.length };
      }
      const failureReasons: Record<string, number> = {};
      for (const r of sr) {
        if (!r.pass) {
          const key = r.reason ?? "failed";
          failureReasons[key] = (failureReasons[key] ?? 0) + 1;
        }
      }
      matrix[sc]![arm] = {
        passed: sr.filter((r) => r.pass).length,
        total: sr.length,
        byWorker,
        failureReasons,
      };
    }
  }

  // Pairwise 07e permutation tests: compare the last arm (treatment) against every preceding arm (controls).
  const comparisons: PermutationComparison[] = [];
  if (arms.length >= 2) {
    const treatment = arms[arms.length - 1]!;
    const controls = [...arms.slice(0, -1)].reverse(); // closest control first (e.g. baseline before all-Haiku)
    const runComparison = (scope: string, arm: string, control: string, filterFn: (r: ParsedRow) => boolean) => {
      const byWorker: PermutationComparison["byWorker"] = {};
      for (const w of workers) {
        const cBools = rows.filter((r) => r.worker === w && r.arm === control && filterFn(r)).map((r) => r.pass);
        const aBools = rows.filter((r) => r.worker === w && r.arm === arm && filterFn(r)).map((r) => r.pass);
        const res = permutationTest(cBools, aBools);
        byWorker[w] = { diffPp: res.observed * 100, p: res.p, nArm: aBools.length, nControl: cBools.length };
      }
      const cPool = rows.filter((r) => r.arm === control && filterFn(r)).map((r) => r.pass);
      const aPool = rows.filter((r) => r.arm === arm && filterFn(r)).map((r) => r.pass);
      const pooledRes = permutationTest(cPool, aPool);
      comparisons.push({
        scope,
        arm,
        control,
        byWorker,
        pooled: { diffPp: pooledRes.observed * 100, p: pooledRes.p, nArm: aPool.length, nControl: cPool.length },
      });
    };

    for (const ctrl of controls) {
      runComparison("Overall", treatment, ctrl, () => true);
    }
    // Also add per-scenario comparisons for the primary control where either arm had any failure.
    const primaryControl = controls[0]!;
    for (const sc of scenarios) {
      const aCell = matrix[sc]![treatment]!;
      const cCell = matrix[sc]![primaryControl]!;
      if (aCell.passed < aCell.total || cCell.passed < cCell.total) {
        runComparison(sc, treatment, primaryControl, (r) => r.scenario === sc);
      }
    }
  }

  return { workers: [...workers], arms, scenarios, batchesPerWorker: maxBatch, armStats, matrix, comparisons };
}

/** Load and cryptographically verify fetched rioja artifacts (`run.json` + worker logs). */
export function loadAndVerifyFetchedJob(opts: {
  fetchedDir: string;
  repoRoot: string;
  job: string;
  attempt?: number;
}): VerifiedJobBundle {
  const statusFile = join(opts.fetchedDir, "status.json");
  if (!existsSync(statusFile)) throw new Error(`missing ${statusFile}; run: npm run rioja -- fetch ${opts.job}`);
  const status = JSON.parse(readFileSync(statusFile, "utf8")) as JobStatus;
  if (status.job !== opts.job) throw new Error(`${statusFile} is for job "${status.job}", expected "${opts.job}"`);
  if (status.state !== "done") throw new Error(`${opts.job} is in state "${status.state}", expected "done"`);

  const attempt = opts.attempt ?? status.attempt;
  const attDir = join(opts.fetchedDir, `attempt-${attempt}`);
  const runFile = join(attDir, "run.json");
  if (!existsSync(runFile)) throw new Error(`missing ${runFile}`);
  const runBytes = readFileSync(runFile);
  const runSha256 = sha256Bytes(runBytes);
  if (attempt === status.attempt && status.run_sha256 && runSha256 !== status.run_sha256) {
    throw new Error(`run.json SHA-256 mismatch: got ${runSha256}, status.json expects ${status.run_sha256}`);
  }
  const run = JSON.parse(runBytes.toString("utf8")) as RunRecord;

  const outputDir = jobOutputDirFromPath(status.path);
  if (!outputDir) throw new Error(`cannot derive output directory from status.path "${status.path}"`);
  const harnessName = harnessFromPath(status.path) ?? "experiment";

  const jobFile = join(opts.repoRoot, status.path);
  const jobSpec = existsSync(jobFile) ? (JSON.parse(readFileSync(jobFile, "utf8")) as RiojaJob) : null;

  const queueFile = join(opts.repoRoot, "docs", "queue.jsonl");
  const opened = existsSync(queueFile)
    ? (deriveQueue(readQueueEvents(queueFile)).byId.get(run.queue_id)?.opened ?? null)
    : null;

  const workerNames = jobSpec?.workers ?? Object.keys(run.workers).sort();
  const workerLogs: Record<string, string> = {};
  for (const w of workerNames) {
    const rec = run.workers[w]?.main;
    if (!rec) throw new Error(`run.json has no main step for worker "${w}"`);
    const stdoutPath = join(attDir, w, "stdout.log");
    if (!existsSync(stdoutPath)) throw new Error(`missing worker stdout log ${stdoutPath}`);
    const stdoutBytes = readFileSync(stdoutPath);
    if (rec.log_sha256) {
      const actual = sha256Bytes(stdoutBytes);
      if (actual !== rec.log_sha256) {
        throw new Error(`${w} stdout.log SHA-256 mismatch: got ${actual}, run.json expects ${rec.log_sha256}`);
      }
    }
    const plainLogPath = join(attDir, w, `${w}.log`);
    workerLogs[w] = existsSync(plainLogPath) ? readFileSync(plainLogPath, "utf8") : stripAnsi(stdoutBytes.toString("utf8"));
  }

  return { status, run, runSha256, harnessName, outputDir, jobSpec, opened, workerLogs };
}

function pct(passed: number, total: number): string {
  return total > 0 ? `${((passed / total) * 100).toFixed(1)}%` : "0.0%";
}

function fmtPp(pp: number): string {
  const sign = pp > 0 ? "+" : "";
  return `${sign}${pp.toFixed(1)} pp`;
}

function fmtUsd(n: number): string {
  return `$${n.toFixed(4)}`;
}

function fmtP(p: number): string {
  return p < 0.0001 ? "p < 0.0001" : `p = ${p.toFixed(4)}`;
}

function fmtCostDelta(treatmentUsd: number, controlUsd: number): string {
  if (controlUsd <= 0) return "n/a";
  const pctDelta = ((treatmentUsd - controlUsd) / controlUsd) * 100;
  const sign = pctDelta > 0 ? "+" : "";
  return `${sign}${pctDelta.toFixed(0)}% API cost`;
}

function fmtWallRatio(treatmentWallS: number, controlWallS: number): string {
  if (controlWallS <= 0) return "n/a";
  const ratio = treatmentWallS / controlWallS;
  return `${ratio.toFixed(2)}× wall time`;
}

type FailureModeEntry = {
  scenario: string;
  arm: string;
  reason: string;
  count: number;
};

function collectTopFailureModes(summary: SweepSummary, armFilter?: string): FailureModeEntry[] {
  const entries: FailureModeEntry[] = [];
  for (const sc of summary.scenarios) {
    const armsToCheck = armFilter ? [armFilter] : summary.arms;
    for (const arm of armsToCheck) {
      const cell = summary.matrix[sc]?.[arm];
      if (!cell) continue;
      for (const [reason, count] of Object.entries(cell.failureReasons)) {
        entries.push({ scenario: sc, arm, reason, count });
      }
    }
  }
  return entries.sort((a, b) => b.count - a.count || a.scenario.localeCompare(b.scenario) || a.reason.localeCompare(b.reason));
}

function renderSummaryTakeaway(bundle: VerifiedJobBundle, summary: SweepSummary): string[] {
  const lines: string[] = [];
  if (summary.armStats.length === 0) return lines;

  const treatment = summary.armStats[summary.armStats.length - 1]!;
  const primaryControl = summary.armStats.length >= 2 ? summary.armStats[summary.armStats.length - 2]! : null;
  const overallCmp = primaryControl
    ? summary.comparisons.find((c) => c.scope === "Overall" && c.arm === treatment.arm && c.control === primaryControl.arm)
    : undefined;

  lines.push(`## Summary & Takeaway`);
  lines.push("");

  if (primaryControl) {
    const gapText = overallCmp ? `${fmtPp(overallCmp.pooled.diffPp)} (${fmtP(overallCmp.pooled.p)})` : "n/a";
    lines.push(
      `- **Headline:** \`${treatment.arm}\` passed **\`${treatment.passed}/${treatment.total}\` (\`${pct(treatment.passed, treatment.total)}\`)** at \`${treatment.meanWallS.toFixed(1)}s\`/run and \`${fmtUsd(treatment.meanApiUsd)}\`/run vs. \`${primaryControl.arm}\` at **\`${primaryControl.passed}/${primaryControl.total}\` (\`${pct(primaryControl.passed, primaryControl.total)}\`)** (\`${primaryControl.meanWallS.toFixed(1)}s\`/run, \`${fmtUsd(primaryControl.meanApiUsd)}\`/run) — \`${gapText}\`, \`${fmtCostDelta(treatment.meanApiUsd, primaryControl.meanApiUsd)}\`, \`${fmtWallRatio(treatment.meanWallS, primaryControl.meanWallS)}\`.`,
    );
  } else {
    lines.push(
      `- **Headline:** \`${treatment.arm}\` passed **\`${treatment.passed}/${treatment.total}\` (\`${pct(treatment.passed, treatment.total)}\`)** at \`${treatment.meanWallS.toFixed(1)}s\`/run and \`${fmtUsd(treatment.meanApiUsd)}\`/run.`,
    );
  }

  if (bundle.opened) {
    const barParts: string[] = [];
    if (bundle.opened.expect) barParts.push(`**Expect:** ${bundle.opened.expect}`);
    if (bundle.opened.falsified_if) barParts.push(`**Falsified if:** ${bundle.opened.falsified_if}`);
    if (barParts.length > 0) {
      lines.push(
        `- **Pre-registered bar (\`${bundle.run.queue_id}\`):** Observed \`${treatment.passed}/${treatment.total}\` (\`${pct(treatment.passed, treatment.total)}\`), \`${treatment.meanWallS.toFixed(1)}s\`/run. ${barParts.join(" · ")}`,
      );
    }
  }

  const treatmentFailures = collectTopFailureModes(summary, treatment.arm);
  if (treatmentFailures.length === 0) {
    lines.push(`- **Top failure modes (\`${treatment.arm}\`):** None (\`0\` failures across \`${summary.scenarios.length}\` scenarios).`);
  } else {
    const top = treatmentFailures
      .slice(0, 3)
      .map((f) => `\`${f.scenario}\` (${f.count}× ${f.reason})`)
      .join("; ");
    lines.push(`- **Top failure modes (\`${treatment.arm}\`):** ${top}.`);
  }

  lines.push("");
  return lines;
}

function renderConclusionAndFollowUps(bundle: VerifiedJobBundle, summary: SweepSummary): string[] {
  const lines: string[] = [];
  if (summary.armStats.length === 0) return lines;

  const { run } = bundle;
  const treatment = summary.armStats[summary.armStats.length - 1]!;
  const controls = summary.armStats.slice(0, -1).reverse();

  lines.push(`## Conclusion & Further Tests`);
  lines.push("");

  // Tradeoff snapshot
  if (controls.length > 0) {
    for (const ctrl of controls) {
      const cmp = summary.comparisons.find((c) => c.scope === "Overall" && c.arm === treatment.arm && c.control === ctrl.arm);
      const gapText = cmp ? `${fmtPp(cmp.pooled.diffPp)} (${fmtP(cmp.pooled.p)})` : "n/a";
      lines.push(
        `- **Tradeoff vs. \`${ctrl.arm}\`:** Accuracy \`${gapText}\`, API spend \`${fmtCostDelta(treatment.meanApiUsd, ctrl.meanApiUsd)}\` (\`${fmtUsd(treatment.meanApiUsd)}\` vs. \`${fmtUsd(ctrl.meanApiUsd)}\`/run), latency \`${fmtWallRatio(treatment.meanWallS, ctrl.meanWallS)}\` (\`${treatment.meanWallS.toFixed(1)}s\` vs. \`${ctrl.meanWallS.toFixed(1)}s\`/run).`,
      );
    }
  }

  // Sample-size bar note (docs/ecosystem.md#how-many-runs-on-which-models)
  const perCellPooled = summary.batchesPerWorker * summary.workers.length;
  if (summary.batchesPerWorker < 10) {
    lines.push(
      `- **Evidence bar:** \`n = ${summary.batchesPerWorker}\` batches/worker (\`n = ${perCellPooled}\`/scenario pooled) is a **screen**. Per \`docs/ecosystem.md\`, run a fresh \`n = 10\` confirmation sweep before changing a guide's recommendation.`,
    );
  } else {
    lines.push(
      `- **Evidence bar:** \`n = ${summary.batchesPerWorker}\` batches/worker (\`n = ${perCellPooled}\`/scenario pooled) meets the \`n = 10\` confirmation bar for guide updates.`,
    );
  }

  // Data-driven follow-ups
  const followUps: string[] = [];
  const treatmentFailures = collectTopFailureModes(summary, treatment.arm);
  if (treatmentFailures.length > 0) {
    const topFail = treatmentFailures
      .slice(0, 3)
      .map((f) => `\`${f.scenario}\` (${f.count}× ${f.reason})`)
      .join(", ");
    followUps.push(
      `Inspect archived traces under \`/srv/traces/${run.queue_id}/${run.job}/attempt-${run.attempt}/\` for top failure mode(s): ${topFail}.`,
    );
  }

  if (summary.workers.length >= 2) {
    const workerRates = summary.workers.map((w) => {
      const s = treatment.byWorker[w] ?? { passed: 0, total: 0 };
      return { w, rate: s.total > 0 ? (s.passed / s.total) * 100 : 0, passed: s.passed, total: s.total };
    });
    const minW = workerRates.reduce((a, b) => (b.rate < a.rate ? b : a));
    const maxW = workerRates.reduce((a, b) => (b.rate > a.rate ? b : a));
    if (maxW.rate - minW.rate >= 15) {
      followUps.push(
        `Check worker variance on \`${treatment.arm}\`: \`${maxW.w}\` (${maxW.passed}/${maxW.total}) vs. \`${minW.w}\` (${minW.passed}/${minW.total}).`,
      );
    }
  }

  if (summary.batchesPerWorker < 10) {
    followUps.push(
      treatmentFailures.length === 0
        ? `Screen passed cleanly (\`0\` failures on \`${treatment.arm}\`); promote to an \`n = 10\` confirmation sweep if updating \`docs/guides/\`, or keep as a regression baseline.`
        : `Decide whether to iterate on the failing scenario(s) or promote to an \`n = 10\` confirmation sweep.`,
    );
  }

  if (followUps.length === 0) {
    followUps.push(`No immediate failure modes flagged; review against \`docs/guides/\` and close \`${run.queue_id}\` in Pass 2.`);
  }

  lines.push(`- **Further tests / follow-ups:**`);
  for (const item of followUps) {
    lines.push(`  - ${item}`);
  }
  lines.push("");
  return lines;
}

/** Deterministically render `field/<harness>/runs/<job>.md`. */
export function renderReportMarkdown(input: {
  bundle: VerifiedJobBundle;
  summary: SweepSummary;
  header: LogHeader;
  date: string;
}): string {
  const { bundle, summary, header, date } = input;
  const { run, status, runSha256, jobSpec, opened } = bundle;
  const totalRuns = summary.armStats.reduce((s, a) => s + a.total, 0);
  const runsPerWorker = summary.workers.length > 0 ? Math.round(totalRuns / summary.workers.length) : totalRuns;
  const perArm = summary.armStats[0]?.total ?? 0;
  const perWorkerArm = summary.workers.length > 0 ? Math.round(perArm / summary.workers.length) : perArm;
  const perWorkerMode = jobSpec?.per_worker ?? "sequential";
  const scriptPath = jobSpec?.argv[1] ?? "";
  const logLinks = summary.workers.map((w) => `[\`${run.job}-${w}-${date}.log\`](${run.job}-${w}-${date}.log)`).join(" · ");

  const lines: string[] = [];
  lines.push(`# Sweep Report (\`${run.job}\`): ${summary.arms.join(" vs. ")} on ${summary.workers.map((w) => `\`${w}\``).join(" + ")}`);
  lines.push("");
  lines.push(...renderSummaryTakeaway(bundle, summary));
  lines.push(`## Run Metadata`);
  lines.push("");
  lines.push(`- **Date:** \`${date}\``);
  lines.push(`- **Runner:** \`rioja\` on \`spain\` (\`attempt ${run.attempt}\`, \`per_worker: "${perWorkerMode}"\`, commit \`${run.sha}\`)`);
  lines.push(`- **Harness version:** \`${run.harness}\`${header.harnessOrigin ? ` (\`origin: "${header.harnessOrigin}"\`)` : ""}`);
  if (header.leadModel || header.localModel) {
    lines.push(
      `- **Models:** ${[header.leadModel ? `\`${header.leadModel}\` (lead)` : "", header.localModel ? `\`${header.localModel}\` (local worker, thinking=${header.thinking ?? "unknown"})` : ""].filter(Boolean).join(" + ")}`,
    );
  } else if (header.models && header.models.length > 0) {
    lines.push(`- **Models:** ${header.models.map((m) => `\`${m}\``).join(", ")}`);
  }
  lines.push(`- **Workers:**`);
  for (const w of summary.workers) {
    const rec = run.workers[w];
    const mainUsd = rec?.main?.spent_usd ?? 0;
    const preUsd = rec?.preflight?.spent_usd ?? 0;
    const wallS = rec?.main?.wall_s ?? 0;
    const wRuns = summary.armStats.reduce((s, a) => s + (a.byWorker[w]?.total ?? 0), 0);
    lines.push(`  - \`${w}\`: \`${wRuns}\` runs (\`${wallS.toFixed(1)}s\` wall time, \`${fmtUsd(mainUsd)}\` API${preUsd > 0 ? ` + \`${fmtUsd(preUsd)}\` preflight` : ""})`);
  }
  const scriptRelLink =
    scriptPath && bundle.outputDir.startsWith("experiments/")
      ? posix.basename(scriptPath)
      : `../${posix.basename(scriptPath)}`;
  lines.push(
    `- **Artifacts:** ${scriptPath ? `[\`${scriptPath}\`](${scriptRelLink}) · ` : ""}[\`${run.job}.job.json\`](${run.job}.job.json) · ${logLinks}`,
  );
  lines.push(
    `- **Trace record on \`spain\`:** \`run.json\` SHA-256 \`${runSha256}\` (\`${run.traces.length}\` archived trace files under \`/srv/traces/${run.queue_id}/${run.job}/attempt-${run.attempt}/\`)`,
  );
  lines.push(
    `- **Sample size:** \`${summary.arms.length}\` arms × \`${summary.scenarios.length}\` scenarios × \`n = ${summary.batchesPerWorker}\` batches per worker = **\`${runsPerWorker}\` runs/worker (\`${totalRuns}\` runs total, \`${perArm}\` runs/arm pooled)**.`,
  );
  lines.push("");

  if (opened) {
    lines.push(`## Pre-Registered Hypothesis (\`${run.queue_id}\`)`);
    lines.push("");
    lines.push(`- **Claim:** ${opened.claim}`);
    if (opened.expect) lines.push(`- **Expect:** ${opened.expect}`);
    if (opened.falsified_if) lines.push(`- **Falsified if:** ${opened.falsified_if}`);
    lines.push("");
  }

  const isSpygame = summary.armStats.some((a) => a.spygame !== undefined);
  lines.push(`## Results (\`${totalRuns}\` runs, \`${date}\`, \`${run.harness}\`)`);
  lines.push("");
  lines.push(`### 1. Pooled Aggregate Telemetry (\`n = ${perArm}\` runs / arm across ${summary.workers.map((w) => `\`${w}\``).join(" + ")})`);
  lines.push("");
  const workerAlign = summary.workers.map(() => "---:").join("|");
  if (isSpygame) {
    lines.push(`| Arm | Win rate | Mean steps | Invalid/no-op (rate) | Cost / fight | Cost / win | Wall time / fight | Findings (bug/ux/per/har/obs) |`);
    lines.push(`|---|---:|---:|---:|---:|---:|---:|---|`);
    for (const a of summary.armStats) {
      const sg = a.spygame;
      const meanSteps = sg ? sg.meanSteps.toFixed(1) : "n/a";
      const invText = sg
        ? `${sg.totalInvalidOrNoop}/${sg.totalActions} (${(sg.invalidOrNoopRate * 100).toFixed(1)}%)`
        : "n/a";
      const costWin = sg?.costPerWinUsd !== null && sg?.costPerWinUsd !== undefined ? fmtUsd(sg.costPerWinUsd) : "n/a";
      const f = sg?.findings ?? emptySpygameFindings();
      const findText = `${f.game_bug}/${f.ux_mismatch}/${f.perception_error}/${f.harness_error}/${f.observation}`;
      lines.push(
        `| \`${a.arm}\` | \`${a.passed}/${a.total}\` (\`${pct(a.passed, a.total)}\`) | \`${meanSteps}\` | \`${invText}\` | \`${fmtUsd(a.meanApiUsd)}\` | \`${costWin}\` | \`${a.meanWallS.toFixed(1)}s\` (\`${a.minWallS.toFixed(1)}–${a.maxWallS.toFixed(1)}s\`) | \`${findText}\` |`,
      );
    }
  } else {
    const workerHeaders = summary.workers.map((w) => `\`${w}\` (\`n=${perWorkerArm}\`)`).join(" | ");
    lines.push(`| Arm | Pass rate (pooled) | ${workerHeaders} | Mean denials / errors | Total API \`$\` (\`${perArm}\` runs) | API \`$\` / run (\`min–max\`) | Wall time / run (\`min–max\`) |`);
    lines.push(`|---|---:|${workerAlign}|---:|---:|---:|---:|`);
    for (const a of summary.armStats) {
      const wCols = summary.workers
        .map((w) => {
          const s = a.byWorker[w] ?? { passed: 0, total: 0 };
          return `\`${s.passed}/${s.total}\` (\`${pct(s.passed, s.total)}\`)`;
        })
        .join(" | ");
      lines.push(
        `| \`${a.arm}\` | \`${a.passed}/${a.total}\` (\`${pct(a.passed, a.total)}\`) | ${wCols} | \`${a.meanDenials.toFixed(2)}\` / \`${a.meanErrors.toFixed(2)}\` | \`${fmtUsd(a.totalApiUsd)}\` | \`${fmtUsd(a.meanApiUsd)}\` (\`${fmtUsd(a.minApiUsd)}–${fmtUsd(a.maxApiUsd)}\`) | \`${a.meanWallS.toFixed(1)}s\` (\`${a.minWallS.toFixed(1)}–${a.maxWallS.toFixed(1)}s\`) |`,
      );
    }
  }
  lines.push("");
  lines.push(`Total Anthropic API spend reported by \`rioja\`: **\`${fmtUsd(status.spent_usd)}\`**.`);
  lines.push("");

  const perScPool = summary.batchesPerWorker * summary.workers.length;
  const showScenarioMatrix = !(isSpygame && summary.scenarios.length === 1 && summary.scenarios[0] === "fight");
  if (showScenarioMatrix) {
    lines.push(`### 2. Per-Scenario Pass Matrix (\`n = ${summary.batchesPerWorker}\` / cell per worker, \`n = ${perScPool}\` / cell pooled)`);
    lines.push("");
    const workerAbbrev = summary.workers.map((w) => `\`${w[0]!.toUpperCase()}\``).join(" / ");
    const armHeaders = summary.arms.map((a) => `\`${a}\` (${workerAbbrev} / \`Pool\`)`).join(" | ");
    const armAlign = summary.arms.map(() => "---:").join("|");
    lines.push(`| Scenario | ${armHeaders} | Failure modes (pooled) |`);
    lines.push(`|---|${armAlign}|---|`);
    for (const sc of summary.scenarios) {
      const cells = summary.arms.map((arm) => {
        const c = summary.matrix[sc]![arm]!;
        const parts = summary.workers.map((w) => {
          const ws = c.byWorker[w] ?? { passed: 0, total: 0 };
          return `\`${ws.passed}/${ws.total}\``;
        });
        parts.push(`**\`${c.passed}/${c.total}\`**`);
        return parts.join(" · ");
      });
      const reasons: string[] = [];
      for (const arm of summary.arms) {
        const c = summary.matrix[sc]![arm]!;
        for (const [reason, count] of Object.entries(c.failureReasons)) {
          reasons.push(`\`${arm}\`: ${count}× ${reason}`);
        }
      }
      lines.push(`| \`${sc}\` | ${cells.join(" | ")} | ${reasons.length > 0 ? reasons.join("; ") : "`0` failures."} |`);
    }
    lines.push("");
  }

  if (summary.comparisons.length > 0) {
    lines.push(`### ${showScenarioMatrix ? "3" : "2"}. Lesson \`07e\` Two-Sided Permutation Tests (\`4,000\` shuffles, \`seed = 7\`)`);
    lines.push("");
    const cmpWorkerHeaders = summary.workers.map((w) => `\`${w}\``).join(" | ");
    lines.push(`| Comparison | ${cmpWorkerHeaders} | Pooled |`);
    lines.push(`|---|${workerAlign}|---:|`);
    for (const cmp of summary.comparisons) {
      const wCols = summary.workers
        .map((w) => {
          const r = cmp.byWorker[w]!;
          return `\`${fmtPp(r.diffPp)}\` (\`${fmtP(r.p)}\`)`;
        })
        .join(" | ");
      lines.push(
        `| ${cmp.scope}: \`${cmp.arm}\` vs. \`${cmp.control}\` | ${wCols} | **\`${fmtPp(cmp.pooled.diffPp)}\` (\`${fmtP(cmp.pooled.p)}\`)** |`,
      );
    }
    lines.push("");
  }

  lines.push(...renderConclusionAndFollowUps(bundle, summary));

  return `${lines.join("\n")}\n`;
}

/** Deterministically build a `QueueReceipt` from a verified sweep bundle and summary. */
export function buildReceipt(input: {
  bundle: VerifiedJobBundle;
  summary: SweepSummary;
  header: LogHeader;
  date: string;
}): QueueReceipt {
  const { bundle, summary, header, date } = input;
  const { run, status, runSha256, outputDir, jobSpec } = bundle;
  const totalRuns = summary.armStats.reduce((s, a) => s + a.total, 0);

  const spendParts: string[] = [];
  for (const w of summary.workers) {
    const rec = run.workers[w];
    const wRuns = summary.armStats.reduce((s, a) => s + (a.byWorker[w]?.total ?? 0), 0);
    if (rec?.main?.spent_usd !== null && rec?.main?.spent_usd !== undefined) {
      spendParts.push(`${fmtUsd(rec.main.spent_usd)} ${w} main (${wRuns} runs)`);
    }
    if (rec?.preflight?.spent_usd !== null && rec?.preflight?.spent_usd !== undefined) {
      spendParts.push(`${fmtUsd(rec.preflight.spent_usd)} ${w} preflight`);
    }
  }

  const models =
    header.models && header.models.length > 0
      ? [...new Set(header.models)]
      : [header.leadModel, header.localModel].filter((m): m is string => Boolean(m));
  const modelField: string | string[] = models.length === 1 ? models[0]! : models.length > 1 ? models : "unknown";

  const armSummaries = summary.armStats.map((a) => {
    if (a.spygame) {
      const cw = a.spygame.costPerWinUsd !== null ? `${fmtUsd(a.spygame.costPerWinUsd)}/win` : "n/a/win";
      const f = a.spygame.findings;
      return `${a.arm} ${a.passed}/${a.total} wins (${pct(a.passed, a.total)}; ${a.spygame.meanSteps.toFixed(1)} steps, ${a.spygame.totalInvalidOrNoop}/${a.spygame.totalActions} inv/noop, ${fmtUsd(a.meanApiUsd)}/fight, ${cw}, ${a.meanWallS.toFixed(1)}s, findings ${f.game_bug}/${f.ux_mismatch}/${f.perception_error}/${f.harness_error}/${f.observation})`;
    }
    const perW = summary.workers.map((w) => `${a.byWorker[w]?.passed ?? 0}/${a.byWorker[w]?.total ?? 0} ${w}`).join(", ");
    return `${a.arm} ${a.passed}/${a.total} (${pct(a.passed, a.total)}; ${perW}; ${fmtUsd(a.meanApiUsd)}/run, ${a.meanWallS.toFixed(1)}s)`;
  });
  const cmpSummaries = summary.comparisons.map(
    (c) => `${c.scope} ${c.arm} vs ${c.control}: ${fmtPp(c.pooled.diffPp)} (${fmtP(c.pooled.p)})`,
  );

  const result = [
    `${totalRuns} runs (${summary.arms.length} arms x ${summary.scenarios.length} scenarios x n=${summary.batchesPerWorker} batches/worker across ${summary.workers.join(" + ")}, per_worker=${jobSpec?.per_worker ?? "sequential"}, ${fmtUsd(status.spent_usd)} total):`,
    `${armSummaries.join("; ")}.`,
    cmpSummaries.length > 0 ? `07e permutation tests: ${cmpSummaries.join("; ")}.` : "",
  ]
    .filter(Boolean)
    .join(" ");

  const n = Math.max(1, summary.batchesPerWorker);
  const hasSignificantWin =
    summary.comparisons.length > 0 &&
    summary.comparisons.some((c) => c.pooled.diffPp > 0 && c.pooled.p < 0.05);
  const proposeNoChange =
    n < 10 || (summary.comparisons.length > 0 && !hasSignificantWin);

  return {
    id: run.queue_id,
    ts: date,
    spent_usd: status.spent_usd,
    ...(spendParts.length > 0 ? { spent_note: spendParts.join(" + ") } : {}),
    runs: posix.join(outputDir, `${run.job}.md`),
    model: modelField,
    ...(outputDir.startsWith("experiments/") || outputDir.startsWith("scripts/sweeps/") ? {} : { harness: run.harness }),
    n,
    sweep: {
      job: run.job,
      attempt: run.attempt,
      run_sha256: runSha256,
    },
    result,
    ...(proposeNoChange ? { proposed_close: { outcome: "no-change" as const, changed: [] } } : {}),
  };
}

/** End-to-end Stage 4 report + receipt generation from fetched `rioja` artifacts. */
export function generateReport(opts: {
  fetchedDir: string;
  repoRoot: string;
  job: string;
  attempt?: number;
  date?: string;
  write?: boolean;
}): {
  mdPath: string;
  receiptPath: string;
  logPaths: string[];
  markdown: string;
  receipt: QueueReceipt;
  summary: SweepSummary;
} {
  const bundle = loadAndVerifyFetchedJob(opts);
  const date = opts.date ?? bundle.status.ended_at?.slice(0, 10) ?? new Date().toISOString().slice(0, 10);
  const workers = bundle.jobSpec?.workers ?? Object.keys(bundle.run.workers).sort();

  const allRows: ParsedRow[] = [];
  let header: LogHeader = {};
  for (const w of workers) {
    const parsed = parseSweepLog(bundle.workerLogs[w]!, w);
    header = { ...header, ...parsed.header };
    allRows.push(...parsed.rows);
  }
  if (allRows.length === 0) {
    throw new Error(`no batch rows parsed from worker logs for ${opts.job}`);
  }

  const summary = summarizeSweep(allRows, workers);
  const markdown = renderReportMarkdown({ bundle, summary, header, date });
  const receipt = buildReceipt({ bundle, summary, header, date });
  const { problems } = validateReceipt(receipt, `${bundle.run.job}.receipt.json`);
  if (problems.length > 0) {
    throw new Error(`generated receipt failed validation: ${problems.join("; ")}`);
  }

  const runsDir = join(opts.repoRoot, bundle.outputDir);
  const mdPath = join(runsDir, `${bundle.run.job}.md`);
  const receiptPath = join(runsDir, `${bundle.run.job}.receipt.json`);
  const logPaths = workers.map((w) => join(runsDir, `${bundle.run.job}-${w}-${date}.log`));

  if (opts.write !== false) {
    mkdirSync(runsDir, { recursive: true });
    for (let i = 0; i < workers.length; i++) {
      writeFileSync(logPaths[i]!, bundle.workerLogs[workers[i]!]!);
    }
    writeFileSync(mdPath, markdown);
    writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  }

  return { mdPath, receiptPath, logPaths, markdown, receipt, summary };
}
