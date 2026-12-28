// rioja: the job runner on spain for sweeps on local GPUs
// (docs/ecosystem.md#runs-on-local-gpus). Plain code, not an agent.
//
// It polls origin/master for merged `field/*/runs/*.job.json` files whose
// queue item is open, runs each against the GPU workers named in the job, and
// keeps the record in its job store. Only you retry, cancel or unlock.
//
// Usage (on spain, with its .env loaded, e.g. systemd EnvironmentFile=):
//   ./run scripts/rioja.ts daemon [--poll-sec 300]   # reconcile, then tick forever
//   ./run scripts/rioja.ts tick                      # one poll
//   ./run scripts/rioja.ts status
//   ./run scripts/rioja.ts retry <job>
//   ./run scripts/rioja.ts cancel <job>
//   ./run scripts/rioja.ts unlock [--force]
//   ./run scripts/rioja.ts reconcile                 # crash cleanup; systemd ExecStopPost
//
// Usage (on the daily driver, to plan launches, pull logs and generate Stage 4 report + receipt):
//   npm run rioja -- plan --from <params.json> [--write] [--date YYYY-MM-DD]
//   npm run rioja -- fetch <job> [--from spain] [--out traces/raw/rioja/<job>]
//   npm run rioja -- report <job> [--in traces/raw/rioja/<job>] [--attempt N] [--date YYYY-MM-DD] [--dry-run]
//   npm run rioja -- close-done [--dry-run] [--job <job>] [--from spain] [--keeper-cmd "<cmd>"] [--auto-merge-no-change]
//
// Environment:
//   RIOJA_HOME      job store (default /srv/chorizo)
//   RIOJA_REPO      canonical git clone (default $RIOJA_HOME/repo; on spain: /srv/harness-lab/repo)
//   RIOJA_TRACES    where traces land (default $HARNESS_TRACES_DIR, else /srv/traces)
//   RIOJA_ENV_FILE  the .env each job's worktree links to (default $RIOJA_HOME/job.env if it exists,
//                   else $RIOJA_HOME/.env). Keep RIOJA_GITHUB_TOKEN out of this file.
//   OLLAMA_<NAME>_URL       one per worker, e.g. OLLAMA_FRANCE_URL
//   NUT_UPS                 optional NUT target (<ups>@<host>[:port], e.g. ups@100.79.55.68) to pause
//                           new sweeps while the UPS is on battery (OB) or low battery (LB)
//   RIOJA_NUT_FAIL_CLOSED   set to "1" to also pause sweeps when NUT_UPS is unreachable (default: warn & proceed)
//   RIOJA_WORKER_SSH_<NAME> optional SSH target for per-worker .sweep.lock, e.g. chris@france
//   RIOJA_WORKER_LOCK_PATH  lock file on each worker (default /srv/harness-lab/.sweep.lock)
//   RIOJA_SSH_KEY           optional private key path for worker SSH (e.g. /srv/chorizo/.ssh/id_ed25519)
//   RIOJA_SSH_KNOWN_HOSTS   optional known_hosts path for worker SSH (e.g. /srv/chorizo/.ssh/known_hosts)
//   RIOJA_GITHUB_TOKEN      fine-grained token for this repo only: pull requests write,
//                           commit statuses write, metadata read. Unset: no GitHub reports.
//   RIOJA_GITHUB_REPO       owner/name (default: parsed from the clone's origin URL)
//   RIOJA_SSH_HOST          default --from host for `rioja fetch` (default spain)
//   RIOJA_REMOTE_HOME       remote RIOJA_HOME for `rioja fetch` (default /srv/chorizo)

import { execFileSync, spawn } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { queryNutPower } from "./nut.ts";
import { deriveQueue, parseQueueText } from "./queue.ts";
import { cancel, MAX_ATTEMPTS, type RiojaDeps, reconcile, retry, type RunOpts, type RunResult, statusText, tick, unlock } from "./rioja/core.ts";
import { githubReporter, repoFromRemote } from "./rioja/github.ts";
import { type IssueComment, type OpenPull, type OrchestrateDeps, orchestrateCloseDone } from "./rioja/orchestrate.ts";
import { startBudgetProxy } from "./rioja/proxy.ts";
import { generateReport } from "./rioja/report.ts";
import { buildContainerArgv, type ContainerRuntime } from "./rioja/sandbox.ts";
import { ACTIVE_STATES, listStatuses, type LockOwner, requestCancel } from "./rioja/store.ts";
import { buildLaunchPlan, loadPlanContextFromDisk, writeLaunchPlan } from "./rioja/templates.ts";

const MAX_STDOUT = 5_000_000;
const SAFE_LOCK_PATH_RE = /^\/[A-Za-z0-9/_.-]+$/;
const SAFE_JOB_ID_RE = /^q-\d{3,}(?:\.[a-z0-9-]+)?$/;

function workerEnvKey(prefix: string, name: string): string {
  return `${prefix}_${name.toUpperCase().replaceAll("-", "_")}`;
}

const SENSITIVE_ENV_KEYS = new Set([
  "ANTHROPIC_API_KEY",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "WATCH_GITHUB_TOKEN",
]);

/** Build a child step's env: strip daemon-only RIOJA_* and TASTING_ROOM_CTL_* vars plus API/GitHub secrets, then apply step vars. */
export function childEnv(base: NodeJS.ProcessEnv, extra: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (
      v !== undefined &&
      !k.startsWith("RIOJA_") &&
      !k.startsWith("TASTING_ROOM_CTL_") &&
      !SENSITIVE_ENV_KEYS.has(k)
    ) {
      out[k] = v;
    }
  }
  return { ...out, ...extra };
}

/** Build git subprocess env passing GitHub PAT via GIT_CONFIG_* extraheader (never in argv/URL). */
export function gitAuthEnv(token: string, base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const basic = Buffer.from(`x-access-token:${token}`, "utf8").toString("base64");
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (v !== undefined) out[k] = v;
  }
  return {
    ...out,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
  };
}

/** Scrub GitHub PATs, Anthropic API keys, and Basic/Bearer auth tokens from error or log strings. */
export function redactSecrets(text: string): string {
  return text
    .replace(/x-access-token:[^@\s"']+@/gi, "x-access-token:[REDACTED]@")
    .replace(/\b(github_pat_[A-Za-z0-9_]{10,}|ghp_[A-Za-z0-9]{10,}|sk-ant-[A-Za-z0-9_-]{10,})\b/g, "[REDACTED]")
    .replace(/\b(Authorization:\s*(?:Bearer|Basic)\s+)\S+/gi, "$1[REDACTED]");
}

/** Read a single KEY=VALUE entry from a .env file without mutating process.env. */
function readDotEnvKey(filePath: string, key: string): string | undefined {
  if (!existsSync(filePath)) return undefined;
  for (const line of readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    if (trimmed.slice(0, eq).trim() === key) {
      return trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    }
  }
  return undefined;
}

/** Build rsync arguments for `rioja fetch <job>`: pulls status.json, run.json and *.log, never raw traces. */
export function fetchRsyncArgs(job: string, host: string, remoteHome: string, outDir: string): string[] {
  if (!SAFE_JOB_ID_RE.test(job)) throw new Error(`invalid job id "${job}"`);
  const base = `${remoteHome.replace(/\/+$/, "")}/jobs/${job}/`;
  const source = host === "local" || host === "" ? base : `${host}:${base}`;
  return [
    "-av",
    "--include=*/",
    "--include=status.json",
    "--include=run.json",
    "--include=*.log",
    "--exclude=*",
    source,
    `${outDir.replace(/\/+$/, "")}/`,
  ];
}

function git(repo: string, args: string[]): string {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

function run(cmd: string, args: string[], cwd: string, env?: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, ...(env ? { env } : {}), stdio: ["ignore", "inherit", "inherit"] });
    child.on("error", reject);
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} ${args.join(" ")} exited ${code}`))));
  });
}

/** Run a job step in its own process group, so a timeout or cancel stops all of it. */
export function runStep(opts: RunOpts): Promise<RunResult> {
  return new Promise((resolve) => {
    const started = Date.now();
    const log = createWriteStream(opts.logFile);
    let stdout = "";
    let timedOut = false;
    let aborted = false;
    const child = spawn(opts.argv[0]!, opts.argv.slice(1), {
      cwd: opts.cwd,
      env: childEnv(process.env, opts.env),
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stop = () => {
      if (child.pid === undefined || child.exitCode !== null) return;
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {}
      setTimeout(() => {
        try {
          if (child.exitCode === null) process.kill(-child.pid!, "SIGKILL");
        } catch {}
      }, 10_000).unref();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, opts.timeoutMs);
    const onAbort = () => {
      aborted = true;
      stop();
    };
    opts.signal.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (b: Buffer) => {
      log.write(b);
      if (stdout.length < MAX_STDOUT) stdout += b.toString("utf8");
    });
    child.stderr.on("data", (b: Buffer) => log.write(b));
    const finish = (exit: number | null) => {
      clearTimeout(timer);
      opts.signal.removeEventListener("abort", onAbort);
      log.end(() => resolve({ exit, timedOut, aborted, stdout, wall_s: Math.round((Date.now() - started) / 100) / 10 }));
    };
    child.on("error", (err) => {
      log.write(`rioja: couldn't start ${opts.argv[0]}: ${err.message}\n`);
      finish(null);
    });
    child.on("close", (code) => finish(code));
  });
}

function pidAlive(pid: number): boolean {
  if (pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Build ssh arguments for per-worker lock commands, supporting non-login service accounts without $HOME/.ssh. */
export function sshLockArgs(
  target: string,
  remoteCmd: string,
  opts: { key?: string; knownHosts?: string } = {},
): string[] {
  const args = [
    "-o", "BatchMode=yes",
    "-o", "ConnectTimeout=10",
    "-o", "ServerAliveInterval=5",
    "-o", "ServerAliveCountMax=2",
  ];
  if (opts.key) args.push("-i", opts.key, "-o", "IdentitiesOnly=yes");
  if (opts.knownHosts) args.push("-o", `UserKnownHostsFile=${opts.knownHosts}`);
  args.push(target, remoteCmd);
  return args;
}

function runSshWithTimeout(args: string[], input?: string, timeoutMs = 20_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("ssh", args, { stdio: ["pipe", "ignore", "pipe"] });
    let stderr = "";
    let timedOut = false;
    child.stderr.on("data", (b: Buffer) => {
      if (stderr.length < 4096) stderr += b.toString("utf8");
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`ssh timed out after ${timeoutMs / 1000}s${stderr.trim() ? `: ${stderr.trim()}` : ""}`));
      } else if (code === 0) {
        resolve();
      } else {
        reject(new Error(`ssh exited ${code}${stderr.trim() ? `: ${stderr.trim()}` : ""}`));
      }
    });
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

function sshWorkerLock(
  lockPath: string,
  sshOpts: { key?: string; knownHosts?: string } = {},
): NonNullable<RiojaDeps["workerLock"]> {
  if (!SAFE_LOCK_PATH_RE.test(lockPath)) {
    throw new Error(`unsafe RIOJA_WORKER_LOCK_PATH "${lockPath}"`);
  }
  const lockDir = dirname(lockPath);
  const sshTarget = (worker: string) => process.env[workerEnvKey("RIOJA_WORKER_SSH", worker)];
  return {
    async acquire(worker: string, owner: LockOwner) {
      const target = sshTarget(worker);
      if (!target) return;
      const payload = `${JSON.stringify({ ...owner, host: "spain" })}\n`;
      await runSshWithTimeout(sshLockArgs(target, `mkdir -p -- ${lockDir} && cat > ${lockPath}`, sshOpts), payload);
    },
    async release(worker: string) {
      const target = sshTarget(worker);
      if (!target) return;
      await runSshWithTimeout(sshLockArgs(target, `rm -f -- ${lockPath}`, sshOpts));
    },
  };
}

/** Check UPS power health via NUT (`upsd`). Returns a pause reason on OB/LB, or null to proceed. */
export async function checkNutPower(
  spec: string,
  opts: { failClosed?: boolean; timeoutMs?: number; query?: typeof queryNutPower; log?: (msg: string) => void } = {},
): Promise<string | null> {
  const query = opts.query ?? queryNutPower;
  const health = await query(spec, { timeoutMs: opts.timeoutMs ?? 2_000 });
  if (health.status === "unreachable") {
    if (opts.failClosed) return `UPS ${spec} unreachable (${health.error})`;
    opts.log?.(`nut preflight warning: ${spec} unreachable (${health.error}); proceeding`);
    return null;
  }
  const charge = health.battery_charge_pct !== null ? `, ${health.battery_charge_pct}%` : "";
  if (health.low_battery) return `UPS ${health.ups_name} low battery (${health.ups_status}${charge})`;
  if (health.on_battery) return `UPS ${health.ups_name} on battery (${health.ups_status}${charge})`;
  return null;
}

/** Explicit allowlist of non-secret runtime vars copied from `job.env` into proxy-managed worktrees. */
export const WORKTREE_ENV_ALLOWLIST: ReadonlySet<string> = new Set([
  "MODEL",
  "SPYGAME_DIR",
  "SPYGAME_LOVE_BIN",
  "SPYGAME_XVFB",
  "LIBGL_ALWAYS_SOFTWARE",
  "SDL_AUDIODRIVER",
  "HARNESS_LUA_DIR",
  "PATHHACK_WIDTH",
  "PATHHACK_HEIGHT",
  "PATHHACK_FULLSCREEN",
]);

/**
 * Filter a `job.env` file for proxy-managed worktrees using a strict allowlist:
 * only explicitly permitted non-secret runtime vars are copied; everything else
 * (including `ANTHROPIC_API_KEY` and any unlisted vars) is dropped by default.
 */
export function sanitizeJobEnvForWorktree(raw: string): string {
  const kept: string[] = [
    "# Managed by rioja budget proxy (allowlisted non-secret runtime vars only)",
  ];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=/.exec(trimmed);
    if (!m) continue;
    if (!WORKTREE_ENV_ALLOWLIST.has(m[1]!)) continue;
    kept.push(trimmed.replace(/^export\s+/, ""));
  }
  return `${kept.join("\n")}\n`;
}

export function realDeps(): RiojaDeps {
  const home = process.env.RIOJA_HOME ?? "/srv/chorizo";
  const repo = process.env.RIOJA_REPO ?? join(home, "repo");
  const defaultJobEnv = existsSync(join(home, "job.env")) ? join(home, "job.env") : join(home, ".env");
  const envFile = process.env.RIOJA_ENV_FILE ?? defaultJobEnv;
  const workerLockPath = process.env.RIOJA_WORKER_LOCK_PATH ?? "/srv/harness-lab/.sweep.lock";
  const ensureRepo = () => {
    if (!existsSync(join(repo, ".git"))) {
      throw new Error(`no clone at ${repo}; run: git clone --no-checkout <github url> ${repo}`);
    }
  };
  const log = (msg: string) => console.log(`${new Date().toISOString()} ${msg}`);
  const token = process.env.RIOJA_GITHUB_TOKEN;
  let report: RiojaDeps["onState"];
  if (token) {
    let send: ReturnType<typeof githubReporter> | null = null;
    report = async (s) => {
      if (!send) {
        const ghRepo = process.env.RIOJA_GITHUB_REPO ?? repoFromRemote(git(repo, ["remote", "get-url", "origin"]));
        if (!ghRepo) throw new Error("can't tell the GitHub repo; set RIOJA_GITHUB_REPO=owner/name");
        send = githubReporter({
          repo: ghRepo, token, log, maxAttempts: MAX_ATTEMPTS,
          addedIn: (sha, path) => git(repo, ["log", "--diff-filter=A", "--format=%H", "-1", sha, "--", path]).trim() || null,
        });
      }
      await send(s);
    };
  }
  const proxyOff = process.env.RIOJA_PROXY_MODE === "off";
  const proxyApiKey = proxyOff
    ? undefined
    : process.env.RIOJA_ANTHROPIC_API_KEY ?? process.env.ANTHROPIC_API_KEY ?? readDotEnvKey(envFile, "ANTHROPIC_API_KEY");
  const proxyOpenAiKey = proxyOff
    ? undefined
    : process.env.RIOJA_OPENAI_API_KEY ?? process.env.OPENAI_API_KEY ?? readDotEnvKey(envFile, "OPENAI_API_KEY");
  const rawRuntime = process.env.RIOJA_CONTAINER_RUNTIME;
  const containerRuntime: ContainerRuntime | undefined =
    rawRuntime === "podman" || rawRuntime === "docker" ? rawRuntime : undefined;
  const containerImage = process.env.RIOJA_CONTAINER_IMAGE ?? "node:26-slim";
  const proxyBindHost = process.env.RIOJA_PROXY_BIND ?? "127.0.0.1";
  const nutUps = process.env.NUT_UPS?.trim() || undefined;
  const nutFailClosed = process.env.RIOJA_NUT_FAIL_CLOSED === "1" || process.env.RIOJA_NUT_FAIL_CLOSED === "true";

  return {
    home,
    tracesRoot: process.env.RIOJA_TRACES ?? process.env.HARNESS_TRACES_DIR ?? "/srv/traces",
    pid: process.pid,
    now: () => new Date().toISOString(),
    pidAlive,
    git: {
      async fetchMaster() {
        ensureRepo();
        git(repo, ["fetch", "--quiet", "--prune", "origin", "master"]);
        return git(repo, ["rev-parse", "origin/master"]).trim();
      },
      show(sha, path) {
        try {
          return execFileSync("git", ["-C", repo, "show", `${sha}:${path}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });
        } catch {
          return null;
        }
      },
      listFiles(sha, prefix) {
        return git(repo, ["ls-tree", "-r", "--name-only", sha, "--", prefix]).split("\n").filter(Boolean);
      },
      async addWorktree(sha, dir) {
        git(repo, ["worktree", "add", "--detach", "--force", dir, sha]);
      },
      async removeWorktree(dir) {
        if (existsSync(dir)) git(repo, ["worktree", "remove", "--force", dir]);
        git(repo, ["worktree", "prune"]);
      },
    },
    async prepare(worktree) {
      if (proxyApiKey) {
        // When the budget proxy is active, keep the real ANTHROPIC_API_KEY (and any other secrets)
        // out of the worktree .env while preserving non-secret runtime vars (e.g. SPYGAME_DIR).
        const body = existsSync(envFile)
          ? sanitizeJobEnvForWorktree(readFileSync(envFile, "utf8"))
          : "# Managed by rioja budget proxy (real ANTHROPIC_API_KEY is not mounted here)\n";
        writeFileSync(join(worktree, ".env"), body);
      } else {
        if (!existsSync(envFile)) throw new Error(`no env file at ${envFile} (set RIOJA_ENV_FILE)`);
        symlinkSync(envFile, join(worktree, ".env"));
      }
      await run("npm", ["ci", "--no-audit", "--no-fund", "--loglevel=error"], worktree);
    },
    workerUrl: (name) => process.env[`${workerEnvKey("OLLAMA", name)}_URL`],
    async checkWorker(url) {
      try {
        const res = await fetch(`${url.replace(/\/+$/, "")}/api/tags`, { signal: AbortSignal.timeout(5_000) });
        return res.ok ? null : `${url} answered HTTP ${res.status}`;
      } catch (err) {
        return `${url} didn't answer (${(err as Error).message})`;
      }
    },
    autoRetryPreflight: true,
    ...(nutUps ? { checkPower: () => checkNutPower(nutUps, { failClosed: nutFailClosed, log }), nutTarget: nutUps } : { nutTarget: null }),
    workerLock: sshWorkerLock(workerLockPath, {
      ...(process.env.RIOJA_SSH_KEY ? { key: process.env.RIOJA_SSH_KEY } : {}),
      ...(process.env.RIOJA_SSH_KNOWN_HOSTS ? { knownHosts: process.env.RIOJA_SSH_KNOWN_HOSTS } : {}),
    }),
    ...(proxyApiKey
      ? {
          startProxy: (opts) =>
            startBudgetProxy({
              apiKey: proxyApiKey,
              ...(proxyOpenAiKey ? { openaiApiKey: proxyOpenAiKey } : {}),
              maxUsd: opts.maxUsd,
              bindHost: proxyBindHost,
              onSpend: opts.onSpend,
              onBudgetExceeded: opts.onBudgetExceeded,
            }),
        }
      : {}),
    containerSandbox: containerRuntime ? `${containerRuntime}(${containerImage})` : null,
    run: containerRuntime
      ? (opts) =>
          runStep({
            ...opts,
            argv: buildContainerArgv({
              runtime: containerRuntime,
              image: containerImage,
              worktree: opts.cwd,
              outDir: opts.env.RIOJA_OUT ?? opts.cwd,
              argv: opts.argv,
              env: opts.env,
            }),
          })
      : runStep,
    ...(report ? { onState: report } : {}),
    log,
  };
}

async function daemon(deps: RiojaDeps, pollSec: number): Promise<void> {
  let stopping = false;
  let wake: (() => void) | undefined;
  const onSignal = () => {
    stopping = true;
    for (const s of listStatuses(deps.home)) {
      if (ACTIVE_STATES.has(s.state) && s.pid === deps.pid) requestCancel(deps.home, s.job);
    }
    wake?.();
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);
  for (const note of await reconcile(deps)) deps.log(note);
  deps.log(
    `rioja up: home ${deps.home}, polling every ${pollSec}s, ` +
      `GitHub reports ${deps.onState ? "on" : "off (no RIOJA_GITHUB_TOKEN)"}, ` +
      `budget proxy ${deps.startProxy ? "on" : "off"}, ` +
      `sandbox ${deps.containerSandbox ?? "host"}, ` +
      `nut ${deps.nutTarget ?? "off"}`,
  );
  while (!stopping) {
    let outcome = "";
    try {
      outcome = await tick(deps);
      deps.log(outcome);
    } catch (err) {
      deps.log(`tick failed: ${(err as Error).message}`);
    }
    if (stopping) break;
    // Immediately check for the next queued job after finishing one, rather
    // than sleeping pollSec (e.g. 5 min) between jobs in a batch.
    if (outcome && !outcome.startsWith("idle") && !outcome.startsWith("busy") && !outcome.startsWith("paused")) {
      continue;
    }
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        wake = undefined;
        resolve();
      };
      wake = done;
      const timer = setTimeout(done, pollSec * 1000);
    });
  }
  deps.log("rioja stopped");
}

function realOrchestrateDeps(opts: { host: string; remoteHome: string; keeperCmd?: string }): OrchestrateDeps {
  const repoRoot = process.env.RIOJA_REPO ?? process.cwd();
  const ghRepo = process.env.RIOJA_GITHUB_REPO ?? repoFromRemote(git(repoRoot, ["remote", "get-url", "origin"]));
  if (!ghRepo) throw new Error("can't tell the GitHub repo; set RIOJA_GITHUB_REPO=owner/name");
  const token = process.env.RIOJA_CLOSE_GITHUB_TOKEN?.trim() || process.env.TASTING_ROOM_CTL_GITHUB_TOKEN?.trim() || undefined;
  const gh = (args: string[]) => execFileSync("gh", args, { cwd: repoRoot, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  const ghFetch = async <T>(path: string, init: RequestInit = {}): Promise<T> => {
    const res = await fetch(`https://api.github.com${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "user-agent": "harness-lab-rioja-close-done",
        ...(init.body ? { "content-type": "application/json" } : {}),
        ...(init.headers as Record<string, string> | undefined),
      },
    });
    if (!res.ok) throw new Error(`GitHub API ${init.method ?? "GET"} ${path} failed (HTTP ${res.status}): ${await res.text()}`);
    return (await res.json()) as T;
  };
  return {
    repoRoot,
    readMasterQueue() {
      git(repoRoot, ["fetch", "--quiet", "origin", "master"]);
      return git(repoRoot, ["show", "origin/master:docs/queue.jsonl"]);
    },
    listMasterReceipts() {
      const files = git(repoRoot, ["ls-tree", "-r", "--name-only", "origin/master", "field", "experiments", "scripts/sweeps/runs"])
        .split(/\r?\n/)
        .filter((p) => p.endsWith(".receipt.json") || p.endsWith("/receipt.json"));
      const refs: { job: string; runSha256?: string }[] = [];
      for (const path of files) {
        try {
          const parsed = JSON.parse(git(repoRoot, ["show", `origin/master:${path}`])) as {
            sweep?: { job?: string; run_sha256?: string };
          };
          if (parsed.sweep?.job) {
            refs.push({
              job: parsed.sweep.job,
              ...(parsed.sweep.run_sha256 ? { runSha256: parsed.sweep.run_sha256 } : {}),
            });
          }
        } catch {
          // Ignore malformed or non-sweep receipts.
        }
      }
      return refs;
    },
    listMasterOpenJobs() {
      const queueText = git(repoRoot, ["show", "origin/master:docs/queue.jsonl"]);
      const derived = deriveQueue(parseQueueText(queueText).events);
      const openIds = new Set([...derived.byId.values()].filter((i) => i.status === "open").map((i) => i.id));
      if (openIds.size === 0) return [];
      const files = git(repoRoot, ["ls-tree", "-r", "--name-only", "origin/master", "field", "experiments", "scripts/sweeps/runs"])
        .split(/\r?\n/)
        .filter((p) => p.endsWith(".job.json"));
      const jobs: { job: string; queueId: string }[] = [];
      for (const path of files) {
        try {
          const parsed = JSON.parse(git(repoRoot, ["show", `origin/master:${path}`])) as {
            job?: string;
            queue_id?: string;
          };
          const job = parsed.job ?? basename(path, ".job.json");
          if (job && parsed.queue_id && openIds.has(parsed.queue_id)) {
            jobs.push({ job, queueId: parsed.queue_id });
          }
        } catch {
          // Ignore malformed job files.
        }
      }
      return jobs;
    },
    async listRepoComments(): Promise<IssueComment[]> {
      const all: IssueComment[] = [];
      const maxPages = 5;
      for (let page = 1; page <= maxPages; page += 1) {
        const path = `/repos/${ghRepo}/issues/comments?sort=updated&direction=desc&per_page=100&page=${page}`;
        const chunk = token
          ? await ghFetch<IssueComment[]>(path)
          : (JSON.parse(gh(["api", path])) as IssueComment[]);
        all.push(...chunk);
        if (chunk.length < 100) break;
      }
      return all;
    },
    async listOpenPulls(): Promise<OpenPull[]> {
      type RawPull = { number: number; head: { ref: string }; body: string | null; html_url: string };
      const raw = token
        ? await ghFetch<RawPull[]>(`/repos/${ghRepo}/pulls?state=open&per_page=100`)
        : (JSON.parse(gh(["api", `/repos/${ghRepo}/pulls?state=open&per_page=100`])) as RawPull[]);
      return raw.map((p) => ({ number: p.number, headRef: p.head.ref, body: p.body ?? "", html_url: p.html_url }));
    },
    async fetchJob(job, outDir) {
      mkdirSync(outDir, { recursive: true });
      await run("rsync", fetchRsyncArgs(job, opts.host, opts.remoteHome, outDir), repoRoot);
    },
    async createBranchWorktree(branch, dir) {
      git(repoRoot, ["worktree", "add", "-B", branch, dir, "origin/master"]);
      const nm = join(repoRoot, "node_modules");
      if (existsSync(nm) && !existsSync(join(dir, "node_modules"))) {
        symlinkSync(nm, join(dir, "node_modules"));
      }
    },
    async removeWorktree(dir) {
      if (existsSync(dir)) git(repoRoot, ["worktree", "remove", "--force", dir]);
      git(repoRoot, ["worktree", "prune"]);
    },
    async logRanFromReceipt(worktree, receiptRelPath) {
      await run("./run", ["scripts/queue.ts", "ran", "--from-receipt", receiptRelPath], worktree);
    },
    ...(opts.keeperCmd
      ? {
          async runKeeperPass2(ctx) {
            await new Promise<void>((resolve, reject) => {
              const child = spawn("bash", ["-lc", opts.keeperCmd!], {
                cwd: ctx.worktree,
                env: childEnv(process.env, {
                  RIOJA_JOB: ctx.job,
                  RIOJA_QUEUE_ID: ctx.queueId,
                  RIOJA_REPORT_MD: ctx.mdPath,
                  RIOJA_RECEIPT_JSON: ctx.receiptPath,
                }),
                stdio: "inherit",
              });
              child.on("error", reject);
              child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`keeper-cmd exited ${code}`))));
            });
          },
        }
      : {}),
    async verifyWorktree(worktree) {
      await run("npm", ["run", "check"], worktree, childEnv(process.env, {}));
      await run("npm", ["run", "walls"], worktree, childEnv(process.env, {}));
    },
    async changedFiles(worktree) {
      const out = git(worktree, ["status", "--porcelain"]);
      return out
        .split(/\r?\n/)
        .filter((l) => l.trim() !== "")
        .map((l) => l.slice(3).trim().replace(/^.* -> /, ""));
    },
    async commitAndPush(worktree, branch, message) {
      git(worktree, ["add", "-A"]);
      const isRiojaCloseBranch = branch.startsWith("rioja/close-");
      if (token) {
        git(worktree, ["-c", "user.name=rioja-close-done", "-c", "user.email=rioja-close-done@users.noreply.github.com", "commit", "-m", message]);
        const cleanUrl = `https://github.com/${ghRepo}.git`;
        const pushArgs = ["push", ...(isRiojaCloseBranch ? ["--force-with-lease"] : []), cleanUrl, `HEAD:refs/heads/${branch}`];
        try {
          execFileSync("git", pushArgs, {
            cwd: worktree,
            encoding: "utf8",
            env: gitAuthEnv(token, process.env),
          });
        } catch (err) {
          throw new Error(redactSecrets(err instanceof Error ? err.message : String(err)));
        }
      } else {
        git(worktree, ["commit", "-m", message]);
        git(worktree, ["push", ...(isRiojaCloseBranch ? ["--force-with-lease"] : []), "-u", "origin", branch]);
      }
    },
    async createPull(input) {
      if (token) {
        const pr = await ghFetch<{ number: number; html_url: string }>(`/repos/${ghRepo}/pulls`, {
          method: "POST",
          body: JSON.stringify({ title: input.title, head: input.branch, base: "master", body: input.body }),
        });
        return { number: pr.number, url: pr.html_url };
      }
      const url = gh(["pr", "create", "--repo", ghRepo, "--base", "master", "--head", input.branch, "--title", input.title, "--body", input.body]).trim();
      const num = Number.parseInt(url.split("/").at(-1) ?? "0", 10);
      return { number: num, url };
    },
    async enableAutoMerge(prNumber) {
      if (token) {
        const pr = await ghFetch<{ node_id: string }>(`/repos/${ghRepo}/pulls/${prNumber}`);
        await ghFetch("/graphql", {
          method: "POST",
          body: JSON.stringify({
            query: `mutation($id: ID!) { enablePullRequestAutoMerge(input: { pullRequestId: $id, mergeMethod: SQUASH }) { pullRequest { number } } }`,
            variables: { id: pr.node_id },
          }),
        });
        return;
      }
      gh(["pr", "merge", String(prNumber), "--repo", ghRepo, "--auto", "--squash"]);
    },
    tempDir: (prefix) => mkdtempSync(join(tmpdir(), prefix)),
    log: (msg) => console.log(msg),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      force: { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      write: { type: "boolean", default: false },
      "auto-merge-no-change": { type: "boolean", default: false },
      "no-wait": { type: "boolean", default: false },
      "poll-sec": { type: "string", default: "300" },
      from: { type: "string" },
      out: { type: "string" },
      in: { type: "string" },
      attempt: { type: "string" },
      date: { type: "string" },
      job: { type: "string" },
      "keeper-cmd": { type: "string" },
    },
  });
  const [cmd = "status", arg] = positionals;
  const needJob = () => {
    if (!arg) throw new Error(`usage: rioja ${cmd} <job>`);
    return arg;
  };
  try {
    if (cmd === "plan") {
      const fromPath = values.from ?? arg;
      if (!fromPath) throw new Error("usage: rioja plan --from <params.json> [--write] [--date YYYY-MM-DD]");
      const raw = JSON.parse(readFileSync(fromPath, "utf8")) as unknown;
      const ctx = loadPlanContextFromDisk(process.cwd(), values.date);
      const { plan, problems } = buildLaunchPlan(raw, ctx);
      if (!plan) throw new Error(`invalid sweep plan:\n  - ${problems.join("\n  - ")}`);
      if (values.write) {
        const { queuePath, jobFullPath } = writeLaunchPlan(process.cwd(), plan);
        console.log(`appended ${plan.queueId} to ${queuePath}`);
        console.log(`wrote ${jobFullPath}`);
        console.log(`suggested branch: ${plan.branch}`);
        console.log(`suggested PR title: ${plan.prTitle}`);
      } else {
        console.log(JSON.stringify(plan, null, 2));
      }
    } else if (cmd === "fetch") {
      const job = needJob();
      const host = values.from ?? process.env.RIOJA_SSH_HOST ?? "spain";
      const remoteHome = process.env.RIOJA_REMOTE_HOME ?? "/srv/chorizo";
      const outDir = values.out ?? join("traces", "raw", "rioja", job);
      mkdirSync(outDir, { recursive: true });
      await run("rsync", fetchRsyncArgs(job, host, remoteHome, outDir), process.cwd());
      console.log(`fetched ${job} logs and run.json into ${outDir}`);
    } else if (cmd === "report") {
      const job = needJob();
      const fetchedDir = values.in ?? join("traces", "raw", "rioja", job);
      const res = generateReport({
        fetchedDir,
        repoRoot: process.cwd(),
        job,
        ...(values.attempt ? { attempt: Number.parseInt(values.attempt, 10) } : {}),
        ...(values.date ? { date: values.date } : {}),
        write: !values["dry-run"],
      });
      if (values["dry-run"]) {
        console.log(res.markdown);
      } else {
        console.log(`wrote ${res.mdPath}`);
        console.log(`wrote ${res.receiptPath}`);
        for (const p of res.logPaths) console.log(`wrote ${p}`);
      }
    } else if (cmd === "close-done") {
      const host = values.from ?? process.env.RIOJA_SSH_HOST ?? "spain";
      const remoteHome = process.env.RIOJA_REMOTE_HOME ?? process.env.RIOJA_HOME ?? "/srv/chorizo";
      const deps = realOrchestrateDeps({ host, remoteHome, ...(values["keeper-cmd"] ? { keeperCmd: values["keeper-cmd"] } : {}) });
      await orchestrateCloseDone(deps, {
        dryRun: Boolean(values["dry-run"]),
        autoMergeNoChange: Boolean(values["auto-merge-no-change"]),
        waitForBatch: !values["no-wait"],
        ...(values.job ?? arg ? { jobFilter: values.job ?? arg } : {}),
      });
    } else {
      const deps = realDeps();
      if (cmd === "daemon") await daemon(deps, Number(values["poll-sec"]));
      else if (cmd === "tick") console.log(await tick(deps));
      else if (cmd === "status") console.log(statusText(deps));
      else if (cmd === "retry") console.log(await retry(deps, needJob()));
      else if (cmd === "cancel") console.log(await cancel(deps, needJob()));
      else if (cmd === "unlock") console.log(unlock(deps, values.force));
      else if (cmd === "reconcile") console.log((await reconcile(deps)).join("\n") || "nothing to clean up");
      else throw new Error(`unknown command ${cmd}; see the header of scripts/rioja.ts`);
    }
  } catch (err) {
    console.error(`rioja: ${(err as Error).message}`);
    process.exitCode = 1;
  }
}
