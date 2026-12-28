import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  buildLocalSweepEnv,
  BURRATA_SWEEP_SCRIPTS,
  loadBurrataCatalog,
  loadBurrataMatrix,
  parseRiojaRows,
  pickNextBurrataScript,
  runBurrata,
  summarizeBurrataRows,
} from "./burrata.ts";

describe("burrata round-robin local-model portability runner", () => {
  it("parses RIOJA_ROW lines and computes per-arm portability status", () => {
    const stdout = [
      "# header line",
      'RIOJA_ROW {"batch":1,"arm":"baseline","scenario":"s1","pass":false,"wall_s":4.2,"errors":1}',
      'RIOJA_ROW {"batch":2,"arm":"baseline","scenario":"s1","pass":true,"wall_s":3.8,"errors":0}',
      'RIOJA_ROW {"batch":1,"arm":"gated","scenario":"s1","pass":true,"wall_s":3.1,"errors":0}',
      'RIOJA_ROW {"batch":2,"arm":"gated","scenario":"s1","pass":true,"wall_s":2.9,"errors":0}',
      "RIOJA_SPENT_USD=0.000000",
    ].join("\n");

    const rows = parseRiojaRows(stdout);
    assert.equal(rows.length, 4);
    const sum = summarizeBurrataRows(rows);
    assert.equal(sum.status, "portable");
    assert.equal(sum.bestArm, "gated");
    assert.equal(sum.bestPassPct, 100);
    assert.equal(sum.worstPassPct, 50);
  });

  it("strips cloud API keys from child env and injects local Ollama base URL", () => {
    const prevKey = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = "sk-ant-real-secret";
    try {
      const env = buildLocalSweepEnv({
        worker: "italy",
        model: "gemma4:e4b-lab16k",
        ollamaHost: "http://100.98.166.20:11434",
      });
      assert.equal(env.ANTHROPIC_API_KEY, "ollama-local");
      assert.equal(env.ANTHROPIC_BASE_URL, "http://100.98.166.20:11434");
      assert.equal(env.MODEL, "gemma4:e4b-lab16k");
      assert.equal(env.OPENAI_API_KEY, undefined);
    } finally {
      if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prevKey;
    }
  });

  it("rotates round-robin across scripts and yields cleanly when rioja locks a worker", async () => {
    const dir = mkdtempSync(join(tmpdir(), "burrata-"));
    try {
      const riojaHome = join(dir, "chorizo");
      mkdirSync(join(riojaHome, "lock"), { recursive: true });
      // Lock italy, leave france free
      writeFileSync(
        join(riojaHome, "lock", "owner.json"),
        JSON.stringify({ job: "q-095.sweep", pid: 42, started_at: "2026-12-24T02:00:00Z", workers: ["italy"] }),
        "utf8",
      );

      const fakeExec = async () => ({
        stdout: [
          'RIOJA_ROW {"batch":1,"arm":"prose","scenario":"s1","pass":false,"wall_s":5.0,"errors":0}',
          'RIOJA_ROW {"batch":1,"arm":"hooks","scenario":"s1","pass":true,"wall_s":4.5,"errors":0}',
        ].join("\n"),
        exitCode: 0,
      });

      const first = await runBurrata({
        workDir: dir,
        repoDir: dir,
        runs: 1,
        workers: ["italy", "france"],
        executor: fakeExec,
        guardOpts: { checkLock: false, riojaHome, nutUps: "" },
        now: new Date("2026-12-24T02:00:00Z"),
      });

      assert.equal(first.selected.script, BURRATA_SWEEP_SCRIPTS[0]!.script);
      const entry = first.matrix.entries[first.selected.script]!;
      assert.equal(entry.workers.italy?.status, "yielded");
      assert.match(entry.workers.italy?.yielded_reason ?? "", /sweep_lock/);
      assert.equal(entry.workers.france?.status, "portable");
      assert.equal(entry.workers.france?.best_pass_pct, 100);

      // Next round-robin pick should advance to the second script
      const reloaded = loadBurrataMatrix(dir);
      const next = pickNextBurrataScript(reloaded, BURRATA_SWEEP_SCRIPTS);
      assert.equal(next.script, BURRATA_SWEEP_SCRIPTS[1]!.script);

      // A fully yielded run with 0 rows should not advance last_run_at
      writeFileSync(
        join(riojaHome, "lock", "owner.json"),
        JSON.stringify({ job: "q-096.sweep", pid: 43, started_at: "2026-12-25T02:00:00Z", workers: ["italy", "france"] }),
        "utf8",
      );
      const yielded = await runBurrata({
        workDir: dir,
        repoDir: dir,
        runs: 1,
        workers: ["italy", "france"],
        executor: fakeExec,
        guardOpts: { checkLock: false, riojaHome, nutUps: "" },
        now: new Date("2026-12-25T02:00:00Z"),
      });
      assert.equal(yielded.selected.script, BURRATA_SWEEP_SCRIPTS[1]!.script);
      assert.equal(yielded.matrix.entries[yielded.selected.script]!.last_run_at, "");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("loads eligible lab scripts dynamically from docs/cloud-sweep-scripts.json", () => {
    const dir = mkdtempSync(join(tmpdir(), "burrata-cat-"));
    try {
      mkdirSync(join(dir, "docs"), { recursive: true });
      writeFileSync(
        join(dir, "docs", "cloud-sweep-scripts.json"),
        JSON.stringify({
          "field/customer-ops/compare-shapes.ts": { harnessDir: "customer-ops" },
          "scripts/sweeps/compare-alpha.ts": { harnessDir: "lab", claims: ["sc-099"] },
        }),
        "utf8",
      );
      const cat = loadBurrataCatalog(dir);
      assert.equal(cat.length, 1);
      assert.equal(cat[0]!.script, "scripts/sweeps/compare-alpha.ts");
      assert.equal(cat[0]!.claim, "sc-099");
      assert.equal(cat[0]!.label, "alpha");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
