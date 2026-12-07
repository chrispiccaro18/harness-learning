// rioja's job store on spain (`/srv/chorizo`, docs/ecosystem.md#runs-on-local-gpus).
//
//   <home>/lock/owner.json              the one lock: { job, pid, started_at }
//   <home>/jobs/<job>/status.json       written only by rioja
//   <home>/jobs/<job>/cancel            present when `rioja cancel` asked
//   <home>/jobs/<job>/attempt-N/        per-worker output dirs and run.json
//
// Plain files on purpose: you can read and repair the state with ls and cat.

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type JobState = "queued" | "preflight" | "running" | "done" | "failed" | "cancelled";

export type JobStatus = {
  job: string;
  queue_id: string;
  /** Path of the job file in the repo. */
  path: string;
  sha: string;
  attempt: number;
  state: JobState;
  pid?: number;
  started_at?: string;
  ended_at?: string;
  error?: string;
  /** Total across attempts, since a failed attempt's spend still counts. */
  spent_usd: number;
  run_sha256?: string;
};

export type LockOwner = { job: string; pid: number; started_at: string; workers?: string[] };

export const ACTIVE_STATES: ReadonlySet<JobState> = new Set(["preflight", "running"]);

export function jobDir(home: string, job: string): string {
  return join(home, "jobs", job);
}

export function attemptDir(home: string, job: string, attempt: number): string {
  return join(jobDir(home, job), `attempt-${attempt}`);
}

function writeJsonAtomic(file: string, value: unknown): void {
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, file);
}

export function readStatus(home: string, job: string): JobStatus | null {
  const file = join(jobDir(home, job), "status.json");
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as JobStatus) : null;
}

export function writeStatus(home: string, status: JobStatus): void {
  mkdirSync(jobDir(home, status.job), { recursive: true });
  writeJsonAtomic(join(jobDir(home, status.job), "status.json"), status);
}

export function listStatuses(home: string): JobStatus[] {
  const dir = join(home, "jobs");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .sort()
    .map((job) => readStatus(home, job))
    .filter((s): s is JobStatus => s !== null);
}

/** Take the lock with an atomic mkdir. Returns false if someone holds it. */
export function acquireLock(home: string, owner: LockOwner): boolean {
  mkdirSync(home, { recursive: true });
  try {
    mkdirSync(join(home, "lock"));
  } catch {
    return false;
  }
  writeJsonAtomic(join(home, "lock", "owner.json"), owner);
  return true;
}

export function readLock(home: string): LockOwner | null {
  const dir = join(home, "lock");
  if (!existsSync(dir)) return null;
  const file = join(dir, "owner.json");
  // A lock dir without an owner means a crash between mkdir and write: report pid 0, which is never alive.
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as LockOwner) : { job: "?", pid: 0, started_at: "?" };
}

export function releaseLock(home: string): void {
  rmSync(join(home, "lock"), { recursive: true, force: true });
}

export function requestCancel(home: string, job: string): void {
  writeFileSync(join(jobDir(home, job), "cancel"), "");
}

export function cancelRequested(home: string, job: string): boolean {
  return existsSync(join(jobDir(home, job), "cancel"));
}

export function clearCancel(home: string, job: string): void {
  rmSync(join(jobDir(home, job), "cancel"), { force: true });
}
