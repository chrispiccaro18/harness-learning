import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { childEnv, fetchRsyncArgs, runStep, sshLockArgs } from "./rioja.ts";

const HANG = "console.log('RIOJA_SPENT_USD=0.5'); console.error('err line'); setInterval(() => {}, 1000)";

describe("rioja runStep (real child processes, no API)", () => {
  it("logs stdout and stderr, and reports a clean exit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rioja-step-"));
    try {
      const logFile = join(dir, "stdout.log");
      const res = await runStep({
        argv: [process.execPath, "-e", "console.log(process.env.OLLAMA_HOST); process.exit(3)"],
        cwd: dir, env: { OLLAMA_HOST: "http://france:11434" }, timeoutMs: 10_000, logFile, signal: new AbortController().signal,
      });
      assert.equal(res.exit, 3);
      assert.equal(res.stdout.trim(), "http://france:11434");
      assert.match(readFileSync(logFile, "utf8"), /france/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("kills a step that runs past its timeout", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rioja-step-"));
    try {
      const res = await runStep({
        argv: [process.execPath, "-e", HANG], cwd: dir, env: {}, timeoutMs: 500,
        logFile: join(dir, "out.log"), signal: new AbortController().signal,
      });
      assert.equal(res.timedOut, true);
      assert.match(res.stdout, /RIOJA_SPENT_USD=0\.5/);
      assert.match(readFileSync(join(dir, "out.log"), "utf8"), /err line/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stops a step when cancelled", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rioja-step-"));
    try {
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 300);
      const res = await runStep({ argv: [process.execPath, "-e", HANG], cwd: dir, env: {}, timeoutMs: 30_000, logFile: join(dir, "o.log"), signal: ac.signal });
      assert.equal(res.aborted, true);
      assert.equal(res.timedOut, false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("strips RIOJA_GITHUB_TOKEN and other daemon RIOJA_* vars from child processes", async () => {
    const env = childEnv(
      { PATH: "/usr/bin", RIOJA_GITHUB_TOKEN: "ghp_secret", RIOJA_HOME: "/srv/chorizo", ANTHROPIC_API_KEY: "sk-ant" },
      { OLLAMA_HOST: "http://france:11434", RIOJA_JOB: "q-009" },
    );
    assert.equal(env.RIOJA_GITHUB_TOKEN, undefined);
    assert.equal(env.RIOJA_HOME, undefined);
    assert.equal(env.RIOJA_JOB, "q-009");
    assert.equal(env.OLLAMA_HOST, "http://france:11434");

    const dir = mkdtempSync(join(tmpdir(), "rioja-step-"));
    const prev = process.env.RIOJA_GITHUB_TOKEN;
    process.env.RIOJA_GITHUB_TOKEN = "ghp_should_not_leak";
    try {
      const res = await runStep({
        argv: [process.execPath, "-e", "console.log(JSON.stringify({ tok: process.env.RIOJA_GITHUB_TOKEN ?? null, job: process.env.RIOJA_JOB }))"],
        cwd: dir, env: { RIOJA_JOB: "q-009" }, timeoutMs: 10_000, logFile: join(dir, "env.log"), signal: new AbortController().signal,
      });
      assert.equal(res.exit, 0);
      assert.deepEqual(JSON.parse(res.stdout.trim()), { tok: null, job: "q-009" });
    } finally {
      if (prev === undefined) delete process.env.RIOJA_GITHUB_TOKEN;
      else process.env.RIOJA_GITHUB_TOKEN = prev;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("rioja fetchRsyncArgs", () => {
  it("pulls status.json, run.json and logs while excluding raw traces", () => {
    const args = fetchRsyncArgs("q-009.italy", "spain", "/srv/chorizo/", "traces/raw/rioja/q-009.italy/");
    assert.deepEqual(args, [
      "-av",
      "--include=*/",
      "--include=status.json",
      "--include=run.json",
      "--include=*.log",
      "--exclude=*",
      "spain:/srv/chorizo/jobs/q-009.italy/",
      "traces/raw/rioja/q-009.italy/",
    ]);
  });

  it("rejects invalid job ids", () => {
    assert.throws(() => fetchRsyncArgs("../etc", "spain", "/srv/chorizo", "out"), /invalid job id/);
  });
});

describe("rioja sshLockArgs", () => {
  it("passes key and known_hosts for non-login service accounts without $HOME/.ssh", () => {
    const args = sshLockArgs("chris@france", "rm -f -- /srv/harness-lab/.sweep.lock", {
      key: "/srv/chorizo/.ssh/id_ed25519",
      knownHosts: "/srv/chorizo/.ssh/known_hosts",
    });
    assert.deepEqual(args, [
      "-o", "BatchMode=yes",
      "-o", "ConnectTimeout=10",
      "-o", "ServerAliveInterval=5",
      "-o", "ServerAliveCountMax=2",
      "-i", "/srv/chorizo/.ssh/id_ed25519",
      "-o", "IdentitiesOnly=yes",
      "-o", "UserKnownHostsFile=/srv/chorizo/.ssh/known_hosts",
      "chris@france",
      "rm -f -- /srv/harness-lab/.sweep.lock",
    ]);
  });
});
