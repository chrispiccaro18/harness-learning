import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { checkNutPower, childEnv, fetchRsyncArgs, gitAuthEnv, redactSecrets, runStep, sanitizeJobEnvForWorktree, sshLockArgs } from "./rioja.ts";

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

  it("strips RIOJA_GITHUB_TOKEN, TASTING_ROOM_CTL_*, GH_TOKEN, and ANTHROPIC_API_KEY from child processes", async () => {
    const env = childEnv(
      {
        PATH: "/usr/bin",
        RIOJA_GITHUB_TOKEN: "ghp_secret",
        RIOJA_HOME: "/srv/chorizo",
        TASTING_ROOM_CTL_GITHUB_TOKEN: "github_pat_secret",
        GH_TOKEN: "ghp_gh",
        GITHUB_TOKEN: "ghp_ci",
        WATCH_GITHUB_TOKEN: "ghp_watch",
        ANTHROPIC_API_KEY: "sk-ant-secret",
      },
      { OLLAMA_HOST: "http://france:11434", RIOJA_JOB: "q-009" },
    );
    assert.equal(env.RIOJA_GITHUB_TOKEN, undefined);
    assert.equal(env.RIOJA_HOME, undefined);
    assert.equal(env.TASTING_ROOM_CTL_GITHUB_TOKEN, undefined);
    assert.equal(env.GH_TOKEN, undefined);
    assert.equal(env.GITHUB_TOKEN, undefined);
    assert.equal(env.WATCH_GITHUB_TOKEN, undefined);
    assert.equal(env.ANTHROPIC_API_KEY, undefined);
    assert.equal(env.RIOJA_JOB, "q-009");
    assert.equal(env.OLLAMA_HOST, "http://france:11434");

    const authEnv = gitAuthEnv("github_pat_example123456", { PATH: "/usr/bin" });
    assert.equal(authEnv.GIT_CONFIG_COUNT, "1");
    assert.equal(authEnv.GIT_CONFIG_KEY_0, "http.https://github.com/.extraheader");
    assert.match(authEnv.GIT_CONFIG_VALUE_0!, /^Authorization: Basic /);

    const scrubbed = redactSecrets(
      "fatal: push failed https://x-access-token:github_pat_abc123456789@github.com/o/r.git sk-ant-api03-1234567890 Authorization: Bearer secret123",
    );
    assert.equal(scrubbed.includes("github_pat_"), false);
    assert.equal(scrubbed.includes("sk-ant-"), false);
    assert.equal(scrubbed.includes("secret123"), false);

    const sanitized = sanitizeJobEnvForWorktree(
      [
        "# job.env",
        "ANTHROPIC_API_KEY=sk-ant-real-secret",
        "RIOJA_GITHUB_TOKEN=ghp_nope",
        "ANTHROPIC_BASE_URL=https://custom.invalid",
        "UNLISTED_CUSTOM_VAR=should_not_pass",
        "SPYGAME_DIR=/srv/spygame",
        "export SPYGAME_LOVE_BIN=/usr/bin/love",
        "MODEL=claude-haiku-5-5",
      ].join("\n"),
    );
    assert.equal(sanitized.includes("ANTHROPIC_API_KEY"), false);
    assert.equal(sanitized.includes("RIOJA_GITHUB_TOKEN"), false);
    assert.equal(sanitized.includes("ANTHROPIC_BASE_URL"), false);
    assert.equal(sanitized.includes("UNLISTED_CUSTOM_VAR"), false);
    assert.match(sanitized, /^SPYGAME_DIR=\/srv\/spygame$/m);
    assert.match(sanitized, /^SPYGAME_LOVE_BIN=\/usr\/bin\/love$/m);
    assert.match(sanitized, /^MODEL=claude-haiku-5-5$/m);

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

  it("supports --from local without SSH host prefix (for running on spain)", () => {
    const args = fetchRsyncArgs("q-016.gemma4-screen", "local", "/srv/chorizo/", "/tmp/out/");
    assert.equal(args[args.length - 2], "/srv/chorizo/jobs/q-016.gemma4-screen/");
    assert.equal(args[args.length - 1], "/tmp/out/");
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

describe("rioja checkNutPower", () => {
  const baseOk = {
    status: "ok" as const,
    ups_name: "ups",
    ups_status: "OL",
    on_battery: false,
    low_battery: false,
    load_pct: 12,
    realpower_nominal_w: 900,
    watts: 108,
    battery_charge_pct: 100,
    battery_runtime_s: 2400,
    input_voltage_v: 120.5,
    checked_at: "2026-12-08T12:00:00Z",
  };

  it("allows sweeps on line power and pauses on OB / LB", async () => {
    assert.equal(await checkNutPower("ups@100.79.55.68", { query: async () => baseOk }), null);
    assert.match(
      (await checkNutPower("ups@100.79.55.68", {
        query: async () => ({ ...baseOk, ups_status: "OB DISCHRG", on_battery: true, battery_charge_pct: 84 }),
      })) ?? "",
      /on battery \(OB DISCHRG, 84%\)/,
    );
    assert.match(
      (await checkNutPower("ups@100.79.55.68", {
        query: async () => ({ ...baseOk, ups_status: "OB LB", on_battery: true, low_battery: true, battery_charge_pct: 12 }),
      })) ?? "",
      /low battery \(OB LB, 12%\)/,
    );
  });

  it("warns and proceeds when unreachable by default, or pauses when failClosed is true", async () => {
    const logs: string[] = [];
    const unreachable = async () => ({
      status: "unreachable" as const,
      ups_name: "ups",
      error: "ECONNREFUSED",
      checked_at: "2026-12-08T12:00:00Z",
    });
    assert.equal(await checkNutPower("ups@100.79.55.68", { query: unreachable, log: (m) => logs.push(m) }), null);
    assert.equal(logs.length, 1);
    assert.match(logs[0]!, /unreachable \(ECONNREFUSED\); proceeding/);

    assert.match(
      (await checkNutPower("ups@100.79.55.68", { query: unreachable, failClosed: true })) ?? "",
      /unreachable \(ECONNREFUSED\)/,
    );
  });
});
