import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runStep } from "./rioja.ts";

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
});
