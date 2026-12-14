// rioja's job file: the hand-off from a runner session to the spain job runner
// (docs/ecosystem.md#runs-on-local-gpus).
//
// A runner commits `field/<harness>/runs/<queue_id>[.<slug>].job.json` in its
// code PR. Once that PR merges, rioja runs the job against the GPU workers.
// This file only defines and checks the job. `npm run queue -- check` runs
// `checkJobFiles` so a malformed job fails CI before it reaches master.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import type { DerivedQueue } from "../queue.ts";

export type RiojaJob = {
  queue_id: string;
  /** A version id logged in field/<harness>/versions.jsonl. */
  harness: string;
  /** Worker names. rioja resolves each to an Ollama host through spain's .env. */
  workers: string[];
  /** "sequential" isolates wall times and budget checks; "parallel" runs workers concurrently in separate worktrees. */
  per_worker: "sequential" | "parallel";
  /** Run once per worker. `{out}` is that worker's output dir, `{worker}` its name. */
  argv: string[];
  /** Run once per worker before the lock is taken. Its results are kept apart, its cost counted. */
  preflight_argv?: string[];
  estimate_usd: number;
  max_usd: number;
  timeout_min: number;
};

export const JOB_PLACEHOLDERS = ["{out}", "{worker}"] as const;
const PLACEHOLDER_RE = /\{[^}]*\}/g;
const WORKER_RE = /^[a-z][a-z0-9-]*$/;
const ID_RE = /^q-\d{3,}$/;
const JOB_FILE_RE = /^(q-\d{3,})(?:\.([a-z0-9-]+))?\.job\.json$/;
const MAX_TIMEOUT_MIN = 24 * 60;

/** Job id from a job file's name: `q-009.job.json` -> `q-009`, `q-009.italy-only.job.json` -> `q-009.italy-only`. */
export function jobIdFromPath(relPath: string): string | null {
  const m = JOB_FILE_RE.exec(posix.basename(relPath));
  if (!m) return null;
  return m[2] ? `${m[1]}.${m[2]}` : m[1]!;
}

export const EXPERIMENT_HARNESS_ID = "experiment" as const;
export const LAB_SWEEP_DIR = "scripts/sweeps/runs" as const;

/** Harness name from `field/<harness>/runs/...`, or null for any other path. */
export function harnessFromPath(relPath: string): string | null {
  const parts = relPath.split("/");
  return parts.length === 4 && parts[0] === "field" && parts[2] === "runs" ? parts[1]! : null;
}

/** Experiment folder (`experiments/<slug>`) from `experiments/<slug>/<file>`, or null for any other path. */
export function experimentDirFromPath(relPath: string): string | null {
  const parts = relPath.split("/");
  return parts.length === 3 && parts[0] === "experiments" && parts[1] !== "" ? `${parts[0]}/${parts[1]}` : null;
}

/** Lab sweep runs directory (`scripts/sweeps/runs`) from `scripts/sweeps/runs/<file>`, or null. */
export function labSweepDirFromPath(relPath: string): string | null {
  const parts = relPath.split("/");
  return parts.length === 4 && parts[0] === "scripts" && parts[1] === "sweeps" && parts[2] === "runs"
    ? LAB_SWEEP_DIR
    : null;
}

/** Output directory (`field/<harness>/runs`, `experiments/<slug>`, or `scripts/sweeps/runs`) for a job file, or null. */
export function jobOutputDirFromPath(relPath: string): string | null {
  const harness = harnessFromPath(relPath);
  if (harness) return posix.join("field", harness, "runs");
  return experimentDirFromPath(relPath) ?? labSweepDirFromPath(relPath);
}

export type JobContext = {
  derived: DerivedQueue;
  /** Version ids logged for the job's harness. */
  harnessVersions: ReadonlySet<string>;
  /** Whether a repo-relative path exists. */
  exists: (relPath: string) => boolean;
};

function isNum(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function checkArgv(argv: unknown, field: string, where: string, ctx: JobContext): string[] {
  if (!Array.isArray(argv) || argv.length < 2 || !argv.every((a) => typeof a === "string" && a !== "")) {
    return [`${where}: ${field} must be a list of non-empty strings, starting with "./run" and a script path`];
  }
  const problems: string[] = [];
  if (argv[0] !== "./run") problems.push(`${where}: ${field}[0] must be "./run" (rioja runs repo scripts, not a shell)`);
  const script = argv[1] as string;
  if (script.includes("{") || script.startsWith("/") || script.split("/").includes("..")) {
    problems.push(`${where}: ${field}[1] must be a plain repo-relative script path`);
  } else if (!ctx.exists(script)) {
    problems.push(`${where}: ${field}[1] "${script}" doesn't exist in the repo`);
  }
  for (const arg of argv as string[]) {
    for (const ph of arg.match(PLACEHOLDER_RE) ?? []) {
      if (!(JOB_PLACEHOLDERS as readonly string[]).includes(ph)) {
        problems.push(`${where}: ${field} uses unknown placeholder ${ph} (allowed: ${JOB_PLACEHOLDERS.join(", ")})`);
      }
    }
  }
  return problems;
}

/**
 * Check a parsed job file. Jobs for closed or dropped items stay valid, since
 * they're the record of what ran. rioja itself refuses to start one.
 */
export function validateJob(raw: unknown, relPath: string, ctx: JobContext): { job?: RiojaJob; problems: string[] } {
  const where = relPath;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { problems: [`${where}: job must be a JSON object`] };
  const j = raw as RiojaJob;
  const problems: string[] = [];

  const fileId = jobIdFromPath(relPath);
  const fieldHarness = harnessFromPath(relPath);
  const expDir = experimentDirFromPath(relPath) ?? labSweepDirFromPath(relPath);
  if (!fileId) problems.push(`${where}: name the file <queue_id>[.<slug>].job.json, e.g. q-009.job.json`);
  if (!fieldHarness && !expDir) problems.push(`${where}: job files live in field/<harness>/runs/, experiments/<slug>/, or scripts/sweeps/runs/`);

  if (!ID_RE.test(String(j.queue_id ?? ""))) {
    problems.push(`${where}: queue_id must look like q-NNN`);
  } else {
    if (fileId && fileId !== j.queue_id && !fileId.startsWith(`${j.queue_id}.`)) {
      problems.push(`${where}: file name must start with its queue_id ${j.queue_id}`);
    }
    const item = ctx.derived.byId.get(j.queue_id);
    if (!item) {
      problems.push(`${where}: ${j.queue_id} isn't in docs/queue.jsonl; the keeper opens it in Pass 1 first`);
    } else if (item.status === "open" && isNum(j.max_usd)) {
      const alreadyRan = Boolean(fileId && item.runs.some((r) => r.sweep?.job === fileId));
      if (!alreadyRan) {
        const left = Math.round((item.opened.budget_usd - item.spent_usd) * 1e4) / 1e4;
        if (j.max_usd > left) problems.push(`${where}: max_usd $${j.max_usd} exceeds ${j.queue_id}'s remaining budget $${left}`);
      }
    }
  }

  if (typeof j.harness !== "string" || j.harness === "") {
    problems.push(`${where}: harness (a version id) is required`);
  } else if (expDir) {
    if (j.harness !== EXPERIMENT_HARNESS_ID) {
      problems.push(`${where}: experiment jobs must set harness to "${EXPERIMENT_HARNESS_ID}"`);
    }
  } else if (!ctx.harnessVersions.has(j.harness)) {
    problems.push(`${where}: harness ${j.harness} isn't logged in this harness's versions.jsonl`);
  }

  if (!Array.isArray(j.workers) || j.workers.length === 0) {
    problems.push(`${where}: workers must be a non-empty list of worker names`);
  } else {
    for (const w of j.workers) {
      if (typeof w !== "string" || !WORKER_RE.test(w)) problems.push(`${where}: worker "${String(w)}" must be a lowercase name like france`);
    }
    if (new Set(j.workers).size !== j.workers.length) problems.push(`${where}: workers must not repeat`);
  }
  if (j.per_worker !== "sequential" && j.per_worker !== "parallel") {
    problems.push(`${where}: per_worker must be "sequential" or "parallel"`);
  }

  problems.push(...checkArgv(j.argv, "argv", where, ctx));
  if (j.preflight_argv !== undefined) problems.push(...checkArgv(j.preflight_argv, "preflight_argv", where, ctx));

  if (!isNum(j.estimate_usd) || j.estimate_usd < 0) problems.push(`${where}: estimate_usd must be a non-negative number`);
  if (!isNum(j.max_usd) || j.max_usd <= 0) problems.push(`${where}: max_usd must be a positive number`);
  else if (isNum(j.estimate_usd) && j.estimate_usd > j.max_usd) problems.push(`${where}: estimate_usd exceeds max_usd`);
  if (!isNum(j.timeout_min) || !Number.isInteger(j.timeout_min) || j.timeout_min < 1 || j.timeout_min > MAX_TIMEOUT_MIN) {
    problems.push(`${where}: timeout_min must be a whole number of minutes from 1 to ${MAX_TIMEOUT_MIN}`);
  }

  return problems.length === 0 ? { job: j, problems } : { problems };
}

/** Repo-relative paths of every `field/*\/runs/*.job.json` and `experiments/*\/*.job.json`, sorted. */
export function collectJobPaths(root: string): string[] {
  const out: string[] = [];
  const fieldDir = join(root, "field");
  if (existsSync(fieldDir)) {
    for (const h of readdirSync(fieldDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort()) {
      const runsDir = join(fieldDir, h, "runs");
      if (!existsSync(runsDir)) continue;
      for (const f of readdirSync(runsDir).filter((n) => n.endsWith(".job.json")).sort()) {
        out.push(posix.join("field", h, "runs", f));
      }
    }
  }
  const expDir = join(root, "experiments");
  if (existsSync(expDir)) {
    for (const slug of readdirSync(expDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort()) {
      const dir = join(expDir, slug);
      for (const f of readdirSync(dir).filter((n) => n.endsWith(".job.json")).sort()) {
        out.push(posix.join("experiments", slug, f));
      }
    }
  }
  const labRunsDir = join(root, "scripts", "sweeps", "runs");
  if (existsSync(labRunsDir)) {
    for (const f of readdirSync(labRunsDir).filter((n) => n.endsWith(".job.json")).sort()) {
      out.push(posix.join(LAB_SWEEP_DIR, f));
    }
  }
  return out.sort();
}

function loggedVersions(root: string, harness: string): Set<string> {
  const file = join(root, "field", harness, "versions.jsonl");
  if (!existsSync(file)) return new Set();
  const ids = readFileSync(file, "utf8")
    .split(/\r?\n/)
    .filter((l) => l.trim() !== "")
    .map((l) => {
      const obj = JSON.parse(l) as { id?: string; version?: string };
      return obj.id ?? obj.version;
    })
    .filter((id): id is string => typeof id === "string" && id !== "");
  return new Set(ids);
}

/** Problems across every job file in the repo (empty when all are valid). */
export function checkJobFiles(root: string, derived: DerivedQueue): string[] {
  const problems: string[] = [];
  for (const rel of collectJobPaths(root)) {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(join(root, rel), "utf8"));
    } catch (err) {
      problems.push(`${rel}: invalid JSON (${(err as Error).message})`);
      continue;
    }
    const harness = harnessFromPath(rel);
    problems.push(
      ...validateJob(raw, rel, {
        derived,
        harnessVersions: harness ? loggedVersions(root, harness) : new Set(),
        exists: (p) => existsSync(join(root, p)),
      }).problems,
    );
  }
  return problems;
}
