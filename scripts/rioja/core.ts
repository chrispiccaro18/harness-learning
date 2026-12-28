// rioja's logic: find merged jobs, run them against the GPU workers, keep the
// record (docs/ecosystem.md#runs-on-local-gpus). Every side effect except the
// job store goes through `RiojaDeps`, so the tests drive it with fakes and the
// CLI (`scripts/rioja.ts`) wires in git, child processes and Ollama.
//
// rioja never interprets results and never retries on its own: a failed
// attempt waits for `rioja retry`, which you run.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { deriveQueue, parseQueueText } from "../queue.ts";
import { harnessFromPath, jobIdFromPath, jobOutputDirFromPath, type RiojaJob, validateJob } from "./job.ts";
import type { BudgetProxyHandle } from "./proxy.ts";
import {
  ACTIVE_STATES,
  acquireLock,
  attemptDir,
  cancelRequested,
  clearCancel,
  type JobStatus,
  listStatuses,
  type LockOwner,
  readLock,
  readStatus,
  releaseLock,
  requestCancel,
  writeStatus,
} from "./store.ts";

export const MAX_ATTEMPTS = 2;

/** How a job's script reports what it spent: the last matching stdout line wins. */
export const SPEND_RE = /^(?:RIOJA_SPENT_USD|total_anthropic_api_usd)=\$?(\d+(?:\.\d+)?)\b/m;

/** Worker name for cloud/Haiku-only sweeps running directly on spain (no Ollama GPU host or remote SSH lock). */
export const CLOUD_WORKER = "spain" as const;

export function isCloudWorker(worker: string): boolean {
  return worker === CLOUD_WORKER;
}

export type RunResult = { exit: number | null; timedOut: boolean; aborted: boolean; stdout: string; wall_s: number };

export type RunOpts = {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  logFile: string;
  signal: AbortSignal;
};

export type RiojaDeps = {
  /** The job store, e.g. /srv/chorizo. */
  home: string;
  /** Where traces land, e.g. /srv/traces. */
  tracesRoot: string;
  pid: number;
  now(): string;
  pidAlive(pid: number): boolean;
  git: {
    /** Fetch and return origin/master's commit. */
    fetchMaster(): Promise<string>;
    /** A file's text at a commit, or null if it isn't there. */
    show(sha: string, path: string): string | null;
    /** Every file path under `prefix` at a commit. */
    listFiles(sha: string, prefix: string): string[];
    addWorktree(sha: string, dir: string): Promise<void>;
    removeWorktree(dir: string): Promise<void>;
  };
  /** Make a fresh worktree runnable (.env link, npm ci). */
  prepare(worktree: string): Promise<void>;
  /** A worker's Ollama URL, from OLLAMA_<NAME>_URL in spain's .env. */
  workerUrl(name: string): string | undefined;
  /** null when the worker answers, otherwise why it doesn't. */
  checkWorker(url: string): Promise<string | null>;
  /** Optional: auto-requeue attempt 1 once when a worker fails preflight health check. */
  autoRetryPreflight?: boolean;
  /** Optional power preflight (e.g. NUT UPS on portugal). Returns a pause reason, or null to proceed. */
  checkPower?(): Promise<string | null>;
  /** Optional NUT target label for startup logging (e.g. "ups@100.79.55.68"). */
  nutTarget?: string | null;
  /** Optional per-worker remote lock (e.g. /srv/harness-lab/.sweep.lock over SSH). */
  workerLock?: {
    acquire(worker: string, owner: LockOwner): Promise<void>;
    release(worker: string): Promise<void>;
  };
  /** Optional per-job budget-capped Anthropic proxy (injects real key, enforces max_usd mid-step). */
  startProxy?(opts: {
    maxUsd: number;
    onSpend(spentUsd: number): void;
    onBudgetExceeded(spentUsd: number): void;
  }): Promise<BudgetProxyHandle>;
  /** Optional active container sandbox label (e.g. "podman(node:26-slim)"), recorded in startup log and run.json. */
  containerSandbox?: string | null;
  run(opts: RunOpts): Promise<RunResult>;
  /** Called on every state change (slice 3 reports these to GitHub). */
  onState?(status: JobStatus): void | Promise<void>;
  log(msg: string): void;
  cancelPollMs?: number;
};

class StepFailure extends Error {
  readonly state: "failed" | "cancelled";
  constructor(state: "failed" | "cancelled", message: string) {
    super(message);
    this.state = state;
  }
}

async function setStatus(deps: RiojaDeps, status: JobStatus): Promise<void> {
  writeStatus(deps.home, status);
  deps.log(`${status.job} attempt ${status.attempt}: ${status.state}${status.error ? ` (${status.error})` : ""}`);
  try {
    await deps.onState?.(status);
  } catch (err) {
    deps.log(`onState failed for ${status.job}: ${(err as Error).message}`);
  }
}

/**
 * Clean up after a crash: an active job whose rioja process is gone becomes
 * `failed: crashed`, and a lock whose owner is gone is released. Runs at
 * startup, before each tick, and as systemd's ExecStopPost.
 */
export async function reconcile(deps: RiojaDeps): Promise<string[]> {
  const notes: string[] = [];
  for (const st of listStatuses(deps.home)) {
    if (ACTIVE_STATES.has(st.state) && !(st.pid !== undefined && deps.pidAlive(st.pid))) {
      await setStatus(deps, { ...st, state: "failed", ended_at: deps.now(), error: `crashed (rioja pid ${st.pid ?? "?"} is gone)` });
      notes.push(`${st.job}: marked failed (crashed)`);
    }
  }
  const lock = readLock(deps.home);
  if (lock && !deps.pidAlive(lock.pid)) {
    if (deps.workerLock && lock.workers) {
      for (const w of lock.workers) {
        if (isCloudWorker(w)) continue;
        try {
          await deps.workerLock.release(w);
        } catch (err) {
          deps.log(`reconcile: couldn't release worker lock on ${w}: ${(err as Error).message}`);
        }
      }
    }
    releaseLock(deps.home);
    notes.push(`released a stale lock held by ${lock.job} (pid ${lock.pid})`);
  }
  return notes;
}

type Candidate = { path: string; id: string; job: RiojaJob; sha: string; existing: JobStatus | null };

function loadAt(deps: RiojaDeps, sha: string, path: string): { job?: RiojaJob; problems: string[]; open: boolean } {
  const queueText = deps.git.show(sha, "docs/queue.jsonl") ?? "";
  const derived = deriveQueue(parseQueueText(queueText).events, deps.now().slice(0, 10));
  const harness = harnessFromPath(path);
  const versionsText = harness ? deps.git.show(sha, `field/${harness}/versions.jsonl`) ?? "" : "";
  const harnessVersions = new Set(
    versionsText
      .split(/\r?\n/)
      .filter((l) => l.trim() !== "")
      .map((l) => {
        const obj = JSON.parse(l) as { id?: string; version?: string };
        return obj.id ?? obj.version;
      })
      .filter((id): id is string => typeof id === "string" && id !== ""),
  );
  let raw: unknown;
  try {
    raw = JSON.parse(deps.git.show(sha, path) ?? "");
  } catch (err) {
    return { problems: [`${path}: invalid JSON (${(err as Error).message})`], open: false };
  }
  const { job, problems } = validateJob(raw, path, {
    derived,
    harnessVersions,
    exists: (p) => deps.git.show(sha, p) !== null,
  });
  const open = job ? derived.byId.get(job.queue_id)?.status === "open" : false;
  return { ...(job ? { job } : {}), problems, open };
}

/**
 * One poll: reconcile, then run the first job that is new on master or was
 * queued by `rioja retry`. Returns what happened, for the log.
 */
export async function tick(deps: RiojaDeps): Promise<string> {
  await reconcile(deps);
  if (readLock(deps.home)) return "busy: the lock is held";

  const master = await deps.git.fetchMaster();
  const rawPaths = [
    ...deps.git.listFiles(master, "field/"),
    ...deps.git.listFiles(master, "experiments/"),
    ...deps.git.listFiles(master, "scripts/sweeps/runs/"),
  ];
  const paths = [...new Set(rawPaths)].filter((p) => jobOutputDirFromPath(p) !== null && p.endsWith(".job.json"));
  const candidates: Candidate[] = [];

  for (const path of paths) {
    const id = jobIdFromPath(path);
    if (!id) continue;
    const existing = readStatus(deps.home, id);
    if (existing && existing.state !== "queued") continue;
    // A retry runs the commit its first attempt ran, so the attempts are comparable.
    const sha = existing?.sha ?? master;
    const { job, problems, open } = loadAt(deps, sha, path);
    if (!job) {
      await setStatus(deps, {
        job: id, queue_id: id.split(".")[0]!, path, sha, attempt: existing?.attempt ?? 1,
        state: "failed", ended_at: deps.now(), error: `invalid job: ${problems.join("; ")}`, spent_usd: existing?.spent_usd ?? 0,
      });
      continue;
    }
    if (!open) {
      // Jobs for closed items stay on master as the record. Only a pending retry gets a status change.
      if (existing) await setStatus(deps, { ...existing, state: "failed", ended_at: deps.now(), error: `${job.queue_id} is no longer open` });
      continue;
    }
    candidates.push({ path, id, job, sha, existing });
  }

  if (candidates.length === 0) return "idle";
  // Greedily pick a batch of queued jobs with disjoint worker sets so spain,
  // france, and italy can execute separate jobs simultaneously.
  const usedWorkers = new Set<string>();
  const batch: Candidate[] = [];
  for (const c of candidates) {
    if (c.job.workers.some((w) => usedWorkers.has(w))) continue;
    for (const w of c.job.workers) usedWorkers.add(w);
    batch.push(c);
  }
  if (deps.checkPower) {
    const powerReason = await deps.checkPower();
    if (powerReason) return `paused (${batch[0]!.id}): ${powerReason}`;
  }
  if (batch.length === 1) {
    const status = await runJob(deps, batch[0]!);
    return `${status.job} attempt ${status.attempt}: ${status.state}${status.error ? ` (${status.error})` : ""}`;
  }

  const batchLock: LockOwner = {
    job: batch.map((c) => c.id).join("+"),
    pid: deps.pid,
    started_at: deps.now(),
    workers: [...usedWorkers],
  };
  if (!acquireLock(deps.home, batchLock)) return "busy: the lock is held";

  // Serialize git worktree add/remove across concurrent jobs so git never hits .git/worktrees lock contention.
  let gitChain: Promise<unknown> = Promise.resolve();
  const serializedGit: RiojaDeps["git"] = {
    ...deps.git,
    addWorktree: (sha: string, dir: string) => {
      const next = gitChain.then(() => deps.git.addWorktree(sha, dir));
      gitChain = next.catch(() => {});
      return next;
    },
    removeWorktree: (dir: string) => {
      const next = gitChain.then(() => deps.git.removeWorktree(dir));
      gitChain = next.catch(() => {});
      return next;
    },
  };
  const batchDeps: RiojaDeps = { ...deps, git: serializedGit };
  try {
    const statuses = await Promise.all(batch.map((c) => runJob(batchDeps, c, { skipLock: true })));
    return statuses
      .map((s) => `${s.job} attempt ${s.attempt}: ${s.state}${s.error ? ` (${s.error})` : ""}`)
      .join("; ");
  } finally {
    releaseLock(deps.home);
  }
}

function fill(argv: string[], out: string, worker: string): string[] {
  return argv.map((a) => a.replaceAll("{out}", out).replaceAll("{worker}", worker));
}

function sha256File(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function walkFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...walkFiles(p));
    else if (e.isFile()) out.push(p);
  }
  return out.sort();
}

/** Move a step's traces out of the worktree, so each worker's traces stay apart. */
function harvestTraces(worktree: string, dest: string): void {
  const raw = join(worktree, "traces", "raw");
  for (const file of walkFiles(raw)) {
    const target = join(dest, relative(raw, file));
    mkdirSync(join(target, ".."), { recursive: true });
    renameSync(file, target);
  }
}

type StepRecord = { exit: number | null; wall_s: number; log: string; log_sha256: string; spent_usd: number | null };

export async function runJob(deps: RiojaDeps, c: Candidate, opts: { skipLock?: boolean } = {}): Promise<JobStatus> {
  const { job, id } = c;
  const attempt = c.existing?.attempt ?? 1;
  const priorSpend = c.existing?.spent_usd ?? 0;
  let status: JobStatus = {
    job: id, queue_id: job.queue_id, path: c.path, sha: c.sha, attempt,
    state: "preflight", pid: deps.pid, started_at: deps.now(), spent_usd: priorSpend,
  };
  clearCancel(deps.home, id);
  await setStatus(deps, status);

  // Health checks come before the lock, so a worker that's down fails in seconds.
  // Cloud-only worker ("spain") runs without an Ollama host, so skip Ollama health checks for it.
  const urls = new Map<string, string>();
  for (const w of job.workers) {
    if (isCloudWorker(w)) continue;
    const url = deps.workerUrl(w);
    const why = url ? await deps.checkWorker(url) : `no OLLAMA_${w.toUpperCase().replaceAll("-", "_")}_URL in .env`;
    if (why || !url) {
      const canAutoRetry = Boolean(deps.autoRetryPreflight && url && attempt === 1);
      status = {
        ...status,
        state: canAutoRetry ? "queued" : "failed",
        ended_at: deps.now(),
        error: canAutoRetry ? `transient preflight retry pending (worker ${w}: ${why})` : `worker ${w}: ${why}`,
      };
      await setStatus(deps, status);
      return status;
    }
    urls.set(w, url);
  }

  if (!opts.skipLock) {
    const lockOwner: LockOwner = { job: id, pid: deps.pid, started_at: deps.now(), workers: job.workers };
    if (!acquireLock(deps.home, lockOwner)) {
      status = { ...status, state: "queued" };
      await setStatus(deps, status);
      return status;
    }
  }

  const dir = attemptDir(deps.home, id, attempt);
  const worktrees: string[] = [];
  const tracesDir = join(deps.tracesRoot, job.queue_id, id, `attempt-${attempt}`);
  const deadline = Date.now() + job.timeout_min * 60_000;
  const abort = new AbortController();
  const poll = setInterval(() => {
    if (cancelRequested(deps.home, id)) abort.abort();
  }, deps.cancelPollMs ?? 5_000);
  let spent = 0;
  let proxy: BudgetProxyHandle | null = null;
  let budgetExceededMsg: string | null = null;
  const workers: Record<string, { main?: StepRecord; preflight?: StepRecord }> = {};

  const totalAttemptSpend = () => (proxy ? Math.max(spent, proxy.spentUsd()) : spent);

  const step = async (worker: string, phase: "preflight" | "main", argv: string[], cwd: string): Promise<void> => {
    const out = phase === "main" ? join(dir, worker) : join(dir, worker, "preflight");
    mkdirSync(out, { recursive: true });
    const timeoutMs = deadline - Date.now();
    if (timeoutMs <= 0) throw new StepFailure("failed", `timed out after ${job.timeout_min} min`);
    const logFile = join(out, "stdout.log");
    const res = await deps.run({
      argv: fill(argv, out, worker), cwd, logFile, timeoutMs, signal: abort.signal,
      env: {
        ...(urls.has(worker) ? { OLLAMA_HOST: urls.get(worker)! } : {}),
        RIOJA_JOB: id,
        RIOJA_ATTEMPT: String(attempt),
        RIOJA_WORKER: worker,
        RIOJA_OUT: out,
        ...(proxy ? { ANTHROPIC_BASE_URL: proxy.url, ANTHROPIC_API_KEY: proxy.placeholderToken } : {}),
        ...(proxy?.openaiUrl ? { OPENAI_BASE_URL: proxy.openaiUrl, OPENAI_API_KEY: proxy.placeholderToken } : {}),
      },
    });
    harvestTraces(cwd, join(tracesDir, worker, phase));
    const matches = [...res.stdout.matchAll(new RegExp(SPEND_RE.source, "gm"))];
    const stepSpend = matches.length > 0 ? Number(matches.at(-1)![1]) : null;
    if (stepSpend !== null) spent += stepSpend;
    workers[worker] = {
      ...workers[worker],
      [phase]: { exit: res.exit, wall_s: res.wall_s, log: relative(deps.home, logFile), log_sha256: existsSync(logFile) ? sha256File(logFile) : "", spent_usd: stepSpend },
    };
    const effective = totalAttemptSpend();
    status = { ...status, spent_usd: Math.round((priorSpend + effective) * 1e4) / 1e4 };
    writeStatus(deps.home, status);
    const where = `${worker} ${phase}`;
    if (budgetExceededMsg) throw new StepFailure("failed", budgetExceededMsg);
    if (res.aborted) throw new StepFailure("cancelled", `cancelled during ${where}`);
    if (res.timedOut) throw new StepFailure("failed", `timed out during ${where} (${job.timeout_min} min for the whole job)`);
    if (res.exit !== 0) {
      throw new StepFailure("failed", `${where} exited ${res.exit}${stepSpend === null && !proxy ? "; spend for this step unknown, check the Anthropic console" : ""}`);
    }
    if (stepSpend === null && !proxy) deps.log(`${id}: ${where} printed no spend line; spend may be undercounted`);
    if (effective > job.max_usd) throw new StepFailure("failed", `spent $${effective.toFixed(4)}, over max_usd $${job.max_usd}`);
  };

  const runWorker = async (w: string, cwd: string): Promise<void> => {
    if (abort.signal.aborted) throw new StepFailure("cancelled", `cancelled before ${w}`);
    let workerLocked = false;
    if (deps.workerLock && !isCloudWorker(w)) {
      await deps.workerLock.acquire(w, { job: id, pid: deps.pid, started_at: status.started_at! });
      workerLocked = true;
    }
    try {
      if (job.preflight_argv) await step(w, "preflight", job.preflight_argv, cwd);
      await step(w, "main", job.argv, cwd);
    } finally {
      if (workerLocked && deps.workerLock) {
        try {
          await deps.workerLock.release(w);
        } catch (err) {
          deps.log(`${id}: couldn't release worker lock on ${w}: ${(err as Error).message}`);
        }
      }
    }
  };

  try {
    if (deps.startProxy) {
      proxy = await deps.startProxy({
        maxUsd: job.max_usd,
        onSpend: (proxySpent) => {
          const live = Math.round((priorSpend + Math.max(spent, proxySpent)) * 1e4) / 1e4;
          if (live !== status.spent_usd) {
            status = { ...status, spent_usd: live };
            writeStatus(deps.home, status);
          }
        },
        onBudgetExceeded: (proxySpent) => {
          budgetExceededMsg = `proxy budget cap $${job.max_usd} reached mid-step (spent $${proxySpent.toFixed(4)})`;
          abort.abort();
        },
      });
    }
    status = { ...status, state: "running" };
    await setStatus(deps, status);
    if (job.per_worker === "parallel") {
      // Create and prepare each worker's worktree sequentially to avoid git lock contention,
      // then run all workers concurrently so traces/raw stay isolated per worker.
      const workerCwds = new Map<string, string>();
      for (const w of job.workers) {
        const wt = join(dir, `worktree-${w}`);
        worktrees.push(wt);
        await deps.git.addWorktree(c.sha, wt);
        await deps.prepare(wt);
        workerCwds.set(w, wt);
      }
      const results = await Promise.allSettled(
        job.workers.map((w) =>
          runWorker(w, workerCwds.get(w)!).catch((err) => {
            // Stop sibling workers immediately: partial sweeps are never kept.
            abort.abort();
            throw err;
          }),
        ),
      );
      const failures = results.filter((r): r is PromiseRejectedResult => r.status === "rejected").map((r) => r.reason);
      if (failures.length > 0) {
        const rootCause = failures.find((e) => !(e instanceof StepFailure && e.state === "cancelled")) ?? failures[0];
        throw rootCause;
      }
    } else {
      const worktree = join(dir, "worktree");
      worktrees.push(worktree);
      await deps.git.addWorktree(c.sha, worktree);
      await deps.prepare(worktree);
      for (const w of job.workers) {
        await runWorker(w, worktree);
      }
    }
    const traces = walkFiles(tracesDir).map((f) => ({ path: f, sha256: sha256File(f), bytes: statSync(f).size }));
    const run = {
      job: id, queue_id: job.queue_id, sha: c.sha, harness: job.harness, attempt,
      isolation: { proxy: Boolean(proxy), container: deps.containerSandbox ?? null },
      workers, spent_usd: Math.round(totalAttemptSpend() * 1e4) / 1e4, traces,
    };
    const runFile = join(dir, "run.json");
    writeFileSync(runFile, `${JSON.stringify(run, null, 2)}\n`);
    status = { ...status, state: "done", ended_at: deps.now(), run_sha256: sha256File(runFile) };
  } catch (err) {
    const state = err instanceof StepFailure ? err.state : "failed";
    status = { ...status, state, ended_at: deps.now(), error: (err as Error).message };
  } finally {
    clearInterval(poll);
    if (proxy) {
      try {
        await proxy.close();
      } catch (err) {
        deps.log(`${id}: couldn't close budget proxy: ${(err as Error).message}`);
      }
    }
    for (const wt of worktrees) {
      try {
        await deps.git.removeWorktree(wt);
      } catch (err) {
        deps.log(`${id}: couldn't remove worktree ${wt}: ${(err as Error).message}`);
      }
    }
    if (!opts.skipLock) releaseLock(deps.home);
    clearCancel(deps.home, id);
  }
  await setStatus(deps, status);
  return status;
}

/** `rioja retry <job>`: queue the next attempt of a failed or cancelled job. */
export async function retry(deps: RiojaDeps, job: string): Promise<string> {
  const st = readStatus(deps.home, job);
  if (!st) throw new Error(`no job ${job} in ${deps.home}`);
  if (st.state !== "failed" && st.state !== "cancelled") throw new Error(`${job} is ${st.state}; only failed or cancelled jobs can be retried`);
  if (st.attempt >= MAX_ATTEMPTS) {
    throw new Error(`${job} has used ${st.attempt} of ${MAX_ATTEMPTS} attempts; it goes back to the keeper (drop it, or re-scope with a new job file)`);
  }
  const { error: _e, ended_at: _t, run_sha256: _r, pid: _p, ...rest } = st;
  await setStatus(deps, { ...rest, attempt: st.attempt + 1, state: "queued" });
  return `${job}: attempt ${st.attempt + 1} queued`;
}

/** `rioja cancel <job>`: cancel a queued job now, or ask a running one to stop. */
export async function cancel(deps: RiojaDeps, job: string): Promise<string> {
  const st = readStatus(deps.home, job);
  if (!st) throw new Error(`no job ${job} in ${deps.home}`);
  if (st.state === "queued") {
    await setStatus(deps, { ...st, state: "cancelled", ended_at: deps.now(), error: "cancelled before it started" });
    return `${job}: cancelled`;
  }
  if (ACTIVE_STATES.has(st.state)) {
    requestCancel(deps.home, job);
    return `${job}: cancel requested; rioja stops it within a few seconds`;
  }
  throw new Error(`${job} is already ${st.state}`);
}

/** `rioja unlock [--force]`: remove the lock. Refuses while its owner is alive unless forced. */
export function unlock(deps: RiojaDeps, force = false): string {
  const lock = readLock(deps.home);
  if (!lock) return "no lock held";
  if (deps.pidAlive(lock.pid) && !force) {
    throw new Error(`the lock is held by ${lock.job} (pid ${lock.pid}, alive since ${lock.started_at}); use rioja cancel, or --force if you're sure`);
  }
  releaseLock(deps.home);
  return `released the lock held by ${lock.job} (pid ${lock.pid})`;
}

/** `rioja status`: one line per job, plus the lock. */
export function statusText(deps: RiojaDeps): string {
  const lines = listStatuses(deps.home).map(
    (s) => `${s.job}  attempt ${s.attempt}/${MAX_ATTEMPTS}  ${s.state}  $${s.spent_usd}  ${s.sha.slice(0, 7)}${s.error ? `  ${s.error}` : ""}`,
  );
  const lock = readLock(deps.home);
  lines.push(lock ? `lock: ${lock.job} (pid ${lock.pid}${deps.pidAlive(lock.pid) ? "" : ", gone"}) since ${lock.started_at}` : "lock: free");
  return lines.join("\n");
}
