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
// Environment:
//   RIOJA_HOME      job store (default /srv/chorizo). Needs a clone at $RIOJA_HOME/repo:
//                   git clone --no-checkout <github url> $RIOJA_HOME/repo
//   RIOJA_TRACES    where traces land (default $HARNESS_TRACES_DIR, else /srv/traces)
//   RIOJA_ENV_FILE  the .env each job's worktree links to (default $RIOJA_HOME/.env)
//   OLLAMA_<NAME>_URL  one per worker, e.g. OLLAMA_FRANCE_URL
//   RIOJA_GITHUB_TOKEN  fine-grained token for this repo only: pull requests write,
//                       commit statuses write, metadata read. Unset: no GitHub reports.
//   RIOJA_GITHUB_REPO   owner/name (default: parsed from the clone's origin URL)

import { execFileSync, spawn } from "node:child_process";
import { createWriteStream, existsSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { cancel, MAX_ATTEMPTS, type RiojaDeps, reconcile, retry, type RunOpts, type RunResult, statusText, tick, unlock } from "./rioja/core.ts";
import { githubReporter, repoFromRemote } from "./rioja/github.ts";
import { ACTIVE_STATES, listStatuses, requestCancel } from "./rioja/store.ts";

const MAX_STDOUT = 5_000_000;

function git(repo: string, args: string[]): string {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

function run(cmd: string, args: string[], cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, stdio: ["ignore", "inherit", "inherit"] });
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
      env: { ...process.env, ...opts.env },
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

export function realDeps(): RiojaDeps {
  const home = process.env.RIOJA_HOME ?? "/srv/chorizo";
  const repo = join(home, "repo");
  const envFile = process.env.RIOJA_ENV_FILE ?? join(home, ".env");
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
      if (!existsSync(envFile)) throw new Error(`no env file at ${envFile} (set RIOJA_ENV_FILE)`);
      symlinkSync(envFile, join(worktree, ".env"));
      await run("npm", ["ci", "--no-audit", "--no-fund", "--loglevel=error"], worktree);
    },
    workerUrl: (name) => process.env[`OLLAMA_${name.toUpperCase().replaceAll("-", "_")}_URL`],
    async checkWorker(url) {
      try {
        const res = await fetch(`${url.replace(/\/+$/, "")}/api/tags`, { signal: AbortSignal.timeout(5_000) });
        return res.ok ? null : `${url} answered HTTP ${res.status}`;
      } catch (err) {
        return `${url} didn't answer (${(err as Error).message})`;
      }
    },
    run: runStep,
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
  deps.log(`rioja up: home ${deps.home}, polling every ${pollSec}s, GitHub reports ${deps.onState ? "on" : "off (no RIOJA_GITHUB_TOKEN)"}`);
  while (!stopping) {
    try {
      deps.log(await tick(deps));
    } catch (err) {
      deps.log(`tick failed: ${(err as Error).message}`);
    }
    if (stopping) break;
    await new Promise<void>((resolve) => {
      wake = resolve;
      setTimeout(resolve, pollSec * 1000).unref();
    });
  }
  deps.log("rioja stopped");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { force: { type: "boolean", default: false }, "poll-sec": { type: "string", default: "300" } },
  });
  const [cmd = "status", arg] = positionals;
  const deps = realDeps();
  const needJob = () => {
    if (!arg) throw new Error(`usage: rioja ${cmd} <job>`);
    return arg;
  };
  try {
    if (cmd === "daemon") await daemon(deps, Number(values["poll-sec"]));
    else if (cmd === "tick") console.log(await tick(deps));
    else if (cmd === "status") console.log(statusText(deps));
    else if (cmd === "retry") console.log(await retry(deps, needJob()));
    else if (cmd === "cancel") console.log(await cancel(deps, needJob()));
    else if (cmd === "unlock") console.log(unlock(deps, values.force));
    else if (cmd === "reconcile") console.log((await reconcile(deps)).join("\n") || "nothing to clean up");
    else throw new Error(`unknown command ${cmd}; see the header of scripts/rioja.ts`);
  } catch (err) {
    console.error(`rioja: ${(err as Error).message}`);
    process.exitCode = 1;
  }
}
