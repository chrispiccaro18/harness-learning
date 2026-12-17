import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { cancel, reconcile, type RiojaDeps, retry, type RunOpts, type RunResult, statusText, tick, unlock } from "./core.ts";
import type { RiojaJob } from "./job.ts";
import { acquireLock, type JobState, readLock, readStatus, writeStatus } from "./store.ts";

const SCRIPT = "field/customer-ops/compare-mixed-models.ts";
const JOB_PATH = "field/customer-ops/runs/q-009.job.json";
const DEAD_PID = 999_999;

function queueLines(id: string, extra: object[] = []): string {
  const opened = {
    ts: "2026-12-06", id, event: "opened", source: { kind: "field", ref: "t" },
    claim: "c", expect: "e", falsified_if: "f", control: "ctl", budget_usd: 5, lands_in: ["docs/lab.md"],
  };
  return [opened, ...extra].map((e) => JSON.stringify(e)).join("\n");
}

function job(over: Partial<RiojaJob> = {}): RiojaJob {
  return {
    queue_id: "q-009", harness: "800395fc10ab", workers: ["france", "italy"], per_worker: "sequential",
    argv: ["./run", SCRIPT, "--runs", "10", "--log", "{out}/{worker}.log"],
    preflight_argv: ["./run", SCRIPT, "--runs", "1"],
    estimate_usd: 0.6, max_usd: 2, timeout_min: 90, ...over,
  };
}

/** A repo at one commit: path -> text. */
function commit(j: RiojaJob | string, queue = queueLines("q-009")): Map<string, string> {
  return new Map([
    ["docs/queue.jsonl", queue],
    ["field/customer-ops/versions.jsonl", JSON.stringify({ id: "800395fc10ab" })],
    [SCRIPT, "// script"],
    [JOB_PATH, typeof j === "string" ? j : JSON.stringify(j)],
  ]);
}

type Step = (opts: RunOpts) => Partial<RunResult> | Promise<Partial<RunResult>>;

type Fake = RiojaDeps & {
  commits: Map<string, Map<string, string>>;
  master: string;
  calls: RunOpts[];
  states: JobState[];
  down: Set<string>;
  alive: Set<number>;
  step: Step;
};

let tmp: string;

function fake(name = "a"): Fake {
  const f: Fake = {
    home: join(tmp, name, "chorizo"),
    tracesRoot: join(tmp, name, "traces"),
    pid: 4242,
    commits: new Map([["sha1", commit(job())]]),
    master: "sha1",
    calls: [],
    states: [],
    down: new Set(),
    alive: new Set([4242]),
    // Default step: write one trace, print a spend line, exit 0.
    step: (o) => {
      mkdirSync(join(o.cwd, "traces", "raw"), { recursive: true });
      writeFileSync(join(o.cwd, "traces", "raw", `${o.env.RIOJA_WORKER}.jsonl`), `{"w":"${o.env.RIOJA_WORKER}"}\n`);
      return { exit: 0, stdout: "summary ...\ntotal_anthropic_api_usd=$0.1000 runs=60\n" };
    },
    now: () => "2026-12-06T12:00:00.000Z",
    pidAlive: (pid) => f.alive.has(pid),
    git: {
      fetchMaster: async () => f.master,
      show: (sha, path) => f.commits.get(sha)?.get(path) ?? null,
      listFiles: (sha, prefix) => [...(f.commits.get(sha)?.keys() ?? [])].filter((p) => p.startsWith(prefix)),
      addWorktree: async (_sha, dir) => void mkdirSync(dir, { recursive: true }),
      removeWorktree: async (dir) => rmSync(dir, { recursive: true, force: true }),
    },
    prepare: async () => {},
    workerUrl: (name) => (name === "france" || name === "italy" ? `http://${name}:11434` : undefined),
    checkWorker: async (url) => ([...f.down].some((w) => url.includes(w)) ? `${url} didn't answer` : null),
    run: async (o) => {
      f.calls.push(o);
      writeFileSync(o.logFile, "log\n");
      return { exit: 0, timedOut: false, aborted: false, stdout: "", wall_s: 1, ...(await f.step(o)) };
    },
    onState: (s) => void f.states.push(s.state),
    log: () => {},
    cancelPollMs: 5,
  };
  return f;
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "rioja-core-"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

describe("rioja tick: the happy path", () => {
  it("runs a merged job on each worker in order and keeps the record", async () => {
    const f = fake();
    assert.equal(await tick(f), "q-009 attempt 1: done");
    assert.deepEqual(f.states, ["preflight", "running", "done"]);

    // preflight then main, france before italy, placeholders filled, worker host set
    assert.deepEqual(f.calls.map((c) => `${c.env.RIOJA_WORKER}:${c.argv.includes("10") ? "main" : "preflight"}`), [
      "france:preflight", "france:main", "italy:preflight", "italy:main",
    ]);
    const franceMain = f.calls[1]!;
    assert.equal(franceMain.env.OLLAMA_HOST, "http://france:11434");
    assert.equal(franceMain.argv.at(-1), join(f.home, "jobs", "q-009", "attempt-1", "france", "france.log"));

    const st = readStatus(f.home, "q-009")!;
    assert.equal(st.state, "done");
    assert.equal(st.spent_usd, 0.4);
    const runFile = join(f.home, "jobs", "q-009", "attempt-1", "run.json");
    assert.equal(st.run_sha256, createHash("sha256").update(readFileSync(runFile)).digest("hex"));
    const run = JSON.parse(readFileSync(runFile, "utf8"));
    assert.equal(run.sha, "sha1");
    assert.deepEqual(run.isolation, { proxy: false, container: null });
    assert.equal(run.workers.italy.main.spent_usd, 0.1);
    assert.equal(run.traces.length, 4);
    assert.ok(existsSync(join(f.tracesRoot, "q-009", "q-009", "attempt-1", "italy", "main", "italy.jsonl")));

    assert.equal(readLock(f.home), null, "lock released");
    assert.equal(existsSync(join(f.home, "jobs", "q-009", "attempt-1", "worktree")), false, "worktree removed");
    assert.equal(await tick(f), "idle", "a done job never runs again");
  });

  it("ignores a job whose item is closed: it's the record of what ran", async () => {
    const f = fake();
    const closed = { ts: "2026-12-07", id: "q-009", event: "closed", outcome: "no-change", changed: [] };
    f.commits.set("sha1", commit(job(), queueLines("q-009", [closed])));
    assert.equal(await tick(f), "idle");
    assert.equal(readStatus(f.home, "q-009"), null);
  });

  it("records an invalid job as failed without running it", async () => {
    const f = fake();
    f.commits.set("sha1", commit(job({ argv: ["bash", "-c", "x"] })));
    assert.equal(await tick(f), "idle");
    assert.match(readStatus(f.home, "q-009")!.error!, /invalid job: .*argv\[0\] must be "\.\/run"/);
    assert.equal(f.calls.length, 0);
  });
});

describe("rioja failures and recovery", () => {
  it("fails fast on a worker that's down, before taking the lock", async () => {
    const f = fake();
    f.down.add("italy");
    assert.match(await tick(f), /failed \(worker italy: http:\/\/italy:11434 didn't answer\)/);
    assert.equal(f.calls.length, 0);
    assert.equal(readLock(f.home), null);
  });

  it("fails on a non-zero exit, keeps spend, and retries the same commit once", async () => {
    const f = fake();
    const ok = f.step;
    f.step = (o) => (o.env.RIOJA_WORKER === "italy" && o.argv.includes("10") ? { exit: 1, stdout: "" } : ok(o));
    assert.match(await tick(f), /attempt 1: failed \(italy main exited 1; spend for this step unknown/);
    assert.equal(readStatus(f.home, "q-009")!.spent_usd, 0.3);
    assert.equal(readLock(f.home), null);
    assert.equal(await tick(f), "idle", "no automatic retry");

    f.commits.set("sha2", commit(job({ max_usd: 3 })));
    f.master = "sha2";
    assert.equal(await retry(f, "q-009"), "q-009: attempt 2 queued");
    f.calls = [];
    assert.match(await tick(f), /attempt 2: failed/);
    assert.ok(f.calls.every((c) => c.cwd.includes("attempt-2")));
    assert.equal(readStatus(f.home, "q-009")!.sha, "sha1", "a retry runs its first attempt's commit");
    assert.equal(readStatus(f.home, "q-009")!.spent_usd, 0.6, "spend adds up across attempts");
    await assert.rejects(retry(f, "q-009"), /used 2 of 2 attempts; it goes back to the keeper/);
  });

  it("stops when spend passes max_usd", async () => {
    const f = fake();
    f.commits.set("sha1", commit(job({ max_usd: 0.25, estimate_usd: 0.2 })));
    assert.match(await tick(f), /failed \(spent \$0\.3000, over max_usd \$0\.25\)/);
  });

  it("reconciles a crash: the job fails and a dead owner's lock is released", async () => {
    const f = fake();
    writeStatus(f.home, { job: "q-009", queue_id: "q-009", path: JOB_PATH, sha: "sha1", attempt: 1, state: "running", pid: DEAD_PID, spent_usd: 0 });
    acquireLock(f.home, { job: "q-009", pid: DEAD_PID, started_at: "t" });
    const notes = await reconcile(f);
    assert.equal(notes.length, 2);
    assert.match(readStatus(f.home, "q-009")!.error!, /crashed \(rioja pid 999999 is gone\)/);
    assert.equal(readLock(f.home), null);
  });

  it("waits while another live process holds the lock, and unlock refuses it without --force", async () => {
    const f = fake();
    f.alive.add(777);
    acquireLock(f.home, { job: "manual", pid: 777, started_at: "t" });
    assert.equal(await tick(f), "busy: the lock is held");
    assert.throws(() => unlock(f), /held by manual \(pid 777/);
    assert.match(unlock(f, true), /released the lock held by manual/);
    assert.match(statusText(f), /lock: free/);
  });

  it("cancels a queued job at once and a running one through its step", async () => {
    const f = fake();
    writeStatus(f.home, { job: "q-009", queue_id: "q-009", path: JOB_PATH, sha: "sha1", attempt: 1, state: "queued", spent_usd: 0 });
    assert.equal(await cancel(f, "q-009"), "q-009: cancelled");

    const g = fake("b");
    g.step = (o) =>
      new Promise((resolve) => {
        void cancel(g, "q-009");
        o.signal.addEventListener("abort", () => resolve({ exit: null, aborted: true }), { once: true });
      });
    assert.match(await tick(g), /attempt 1: cancelled \(cancelled during france preflight\)/);
    assert.equal(readLock(g.home), null);
    assert.equal(g.calls.length, 1);
  });

  it("acquires and releases per-worker locks sequentially, including on failure and reconcile", async () => {
    const f = fake();
    const lockEvents: string[] = [];
    f.workerLock = {
      acquire: async (w) => void lockEvents.push(`+:${w}`),
      release: async (w) => void lockEvents.push(`-:${w}`),
    };
    assert.equal(await tick(f), "q-009 attempt 1: done");
    assert.deepEqual(lockEvents, ["+:france", "-:france", "+:italy", "-:italy"]);

    // Failure on france releases france's lock and never locks italy.
    const g = fake("b");
    const gEvents: string[] = [];
    g.workerLock = {
      acquire: async (w) => void gEvents.push(`+:${w}`),
      release: async (w) => void gEvents.push(`-:${w}`),
    };
    g.step = () => ({ exit: 1, stdout: "" });
    assert.match(await tick(g), /attempt 1: failed \(france preflight exited 1/);
    assert.deepEqual(gEvents, ["+:france", "-:france"]);

    // Stale lock reconcile releases locks on all recorded workers.
    const h = fake("c");
    const hEvents: string[] = [];
    h.workerLock = {
      acquire: async (w) => void hEvents.push(`+:${w}`),
      release: async (w) => void hEvents.push(`-:${w}`),
    };
    acquireLock(h.home, { job: "q-009", pid: DEAD_PID, started_at: "t", workers: ["france", "italy"] });
    await reconcile(h);
    assert.deepEqual(hEvents, ["-:france", "-:italy"]);
  });

  it("runs per_worker: parallel concurrently in isolated worktrees and aborts siblings on failure", async () => {
    const f = fake("par-ok");
    f.commits.set("sha1", commit(job({ per_worker: "parallel" })));
    const active = new Set<string>();
    let maxConcurrent = 0;
    const lockEvents: string[] = [];
    f.workerLock = {
      acquire: async (w) => void lockEvents.push(`+:${w}`),
      release: async (w) => void lockEvents.push(`-:${w}`),
    };
    const baseStep = f.step;
    f.step = async (o) => {
      active.add(o.env.RIOJA_WORKER!);
      maxConcurrent = Math.max(maxConcurrent, active.size);
      await new Promise((r) => setTimeout(r, 20));
      const res = await baseStep(o);
      active.delete(o.env.RIOJA_WORKER!);
      return res;
    };
    assert.equal(await tick(f), "q-009 attempt 1: done");
    assert.equal(maxConcurrent, 2, "france and italy ran concurrently");
    assert.ok(f.calls.some((c) => c.cwd.endsWith("worktree-france")));
    assert.ok(f.calls.some((c) => c.cwd.endsWith("worktree-italy")));
    assert.equal(existsSync(join(f.home, "jobs", "q-009", "attempt-1", "worktree-france")), false);
    assert.equal(existsSync(join(f.home, "jobs", "q-009", "attempt-1", "worktree-italy")), false);
    assert.equal(lockEvents.filter((e) => e.startsWith("+:")).length, 2);
    assert.equal(lockEvents.filter((e) => e.startsWith("-:")).length, 2);
    assert.ok(existsSync(join(f.tracesRoot, "q-009", "q-009", "attempt-1", "france", "main", "france.jsonl")));
    assert.ok(existsSync(join(f.tracesRoot, "q-009", "q-009", "attempt-1", "italy", "main", "italy.jsonl")));

    // Failure on france aborts italy and reports france's root cause (not italy's cancel).
    const g = fake("par-fail");
    g.commits.set("sha1", commit(job({ per_worker: "parallel" })));
    let italyAborted = false;
    g.step = (o) => {
      if (o.env.RIOJA_WORKER === "france") return { exit: 1, stdout: "" };
      return new Promise((resolve) => {
        o.signal.addEventListener("abort", () => {
          italyAborted = true;
          resolve({ exit: null, aborted: true });
        }, { once: true });
      });
    };
    assert.match(await tick(g), /attempt 1: failed \(france preflight exited 1/);
    assert.equal(italyAborted, true);
    assert.equal(readLock(g.home), null);
  });

  it("aborts a step mid-flight and marks failed when the budget proxy hits max_usd", async () => {
    const f = fake("proxy-cap");
    f.commits.set("sha1", commit(job({ workers: ["france"], max_usd: 1.5, estimate_usd: 0.5, preflight_argv: undefined })));
    let proxyClosed = false;
    let triggerExceeded: ((spent: number) => void) | undefined;
    let triggerSpend: ((spent: number) => void) | undefined;
    let proxySpent = 0;
    f.startProxy = async (opts) => {
      triggerSpend = opts.onSpend;
      triggerExceeded = opts.onBudgetExceeded;
      return {
        url: "http://127.0.0.1:49999",
        port: 49999,
        placeholderToken: "rioja-proxy-fake",
        spentUsd: () => proxySpent,
        calls: () => 2,
        exceeded: () => proxySpent > opts.maxUsd,
        close: async () => {
          proxyClosed = true;
        },
      };
    };
    f.step = (o) => {
      assert.equal(o.env.ANTHROPIC_BASE_URL, "http://127.0.0.1:49999");
      assert.equal(o.env.ANTHROPIC_API_KEY, "rioja-proxy-fake");
      return new Promise((resolve) => {
        o.signal.addEventListener("abort", () => resolve({ exit: null, aborted: true, stdout: "" }), { once: true });
        proxySpent = 1.62;
        triggerSpend?.(1.62);
        triggerExceeded?.(1.62);
      });
    };

    const summary = await tick(f);
    assert.match(summary, /attempt 1: failed \(proxy budget cap \$1\.5 reached mid-step \(spent \$1\.6200\)\)/);
    assert.equal(proxyClosed, true);
    const st = readStatus(f.home, "q-009")!;
    assert.equal(st.state, "failed");
    assert.equal(st.spent_usd, 1.62);
  });

  it("pauses without burning an attempt or lock when checkPower reports on-battery", async () => {
    const f = fake("nut-pause");
    let powerReason: string | null = "UPS ups on battery (OB DISCHRG, 82%)";
    f.checkPower = async () => powerReason;

    const paused = await tick(f);
    assert.match(paused, /^paused \(q-009\): UPS ups on battery/);
    assert.equal(f.calls.length, 0);
    assert.equal(readStatus(f.home, "q-009"), null);
    assert.equal(readLock(f.home), null);

    // Once line power returns, the next tick starts attempt 1 normally.
    powerReason = null;
    const resumed = await tick(f);
    assert.match(resumed, /^q-009 attempt 1: done$/);
    assert.equal(readStatus(f.home, "q-009")?.attempt, 1);
  });

  it("runs cloud-only worker 'spain' without Ollama URL/health check or remote SSH workerLock", async () => {
    const lockedWorkers: string[] = [];
    const checkedWorkers: string[] = [];
    const f = fake("cloud-spain");
    f.commits.set("sha1", commit(job({ workers: ["spain"], per_worker: "sequential", preflight_argv: undefined })));
    f.workerUrl = (w) => {
      checkedWorkers.push(w);
      return undefined;
    };
    f.checkWorker = async (url) => {
      checkedWorkers.push(url);
      return "should not be called for spain";
    };
    f.workerLock = {
      acquire: async (w) => {
        lockedWorkers.push(`acquire:${w}`);
      },
      release: async (w) => {
        lockedWorkers.push(`release:${w}`);
      },
    };
    const out = await tick(f);
    assert.match(out, /^q-009 attempt 1: done$/);
    assert.deepEqual(checkedWorkers, []);
    assert.deepEqual(lockedWorkers, []);
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0]!.env.RIOJA_WORKER, "spain");
    assert.equal("OLLAMA_HOST" in f.calls[0]!.env, false);
  });

  it("runs multiple queued jobs concurrently in one tick when their worker sets are disjoint", async () => {
    const f = fake("disjoint-parallel");
    const j1 = job({ queue_id: "q-010", workers: ["spain"], per_worker: "sequential", preflight_argv: undefined });
    const j2 = job({ queue_id: "q-011", workers: ["france"], per_worker: "sequential", preflight_argv: undefined });
    const c = commit(j1);
    c.set(
      "docs/queue.jsonl",
      [
        JSON.stringify({ id: "q-010", event: "opened", budget_usd: 5 }),
        JSON.stringify({ id: "q-011", event: "opened", budget_usd: 5 }),
      ].join("\n"),
    );
    c.delete("field/customer-ops/runs/q-009.job.json");
    c.set("field/customer-ops/runs/q-010.job.json", JSON.stringify(j1));
    c.set("field/customer-ops/runs/q-011.job.json", JSON.stringify(j2));
    f.commits.set("sha1", c);
    let inFlight = 0;
    let maxInFlight = 0;
    const origRun = f.run;
    f.run = async (opts) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 25));
      try {
        return await origRun(opts);
      } finally {
        inFlight -= 1;
      }
    };
    const out = await tick(f);
    assert.match(out, /q-010 attempt 1: done/);
    assert.match(out, /q-011 attempt 1: done/);
    assert.equal(maxInFlight, 2);
    assert.equal(readLock(f.home), null);
  });
});
