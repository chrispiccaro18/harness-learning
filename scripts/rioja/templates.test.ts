import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { MIXED_ARMS } from "../../field/customer-ops/compare-mixed-models.ts";
import { deriveQueue, parseQueueText, type QueueEvent } from "../queue.ts";
import {
  ALLOWED_MIXED_ARMS,
  buildLaunchPlan,
  loadPlanContextFromDisk,
  loadPlanContextFromRef,
  type MixedModelSweepParams,
  type PlanContext,
  writeLaunchPlan,
} from "./templates.ts";

const VALID_HARNESS = "44680d0b633a";
const SCRIPT = "field/customer-ops/compare-mixed-models.ts";

function validParams(over: Partial<MixedModelSweepParams> = {}): MixedModelSweepParams {
  return {
    template: "mixed-model-sweep",
    ollama_model: "qwen3:8b-lab16k",
    arms: ["haiku+fts5-claims", "qwen3+fts5-prefetch-checked"],
    runs: 5,
    thinking: false,
    workers: ["france", "italy"],
    per_worker: "parallel",
    max_usd: 2,
    timeout_min: 90,
    source: { kind: "field", ref: "customer-ops" },
    claim: "Thinking-enabled qwen3:8b recovers accuracy on mm-01.",
    expect: "qwen3+fts5-prefetch-checked reaches >= 90% pass rate.",
    falsified_if: "Pass rate stays below 80% or wall time exceeds 60s/run.",
    control: "haiku+fts5-claims in the same sweep",
    lands_in: ["docs/guides/providers.md"],
    detail: "Follow-up to q-012 testing thinking mode on qwen3:8b-lab16k.",
    data: "field/customer-ops/compare-mixed-models.ts",
    ...over,
  };
}

function makeCtx(events: QueueEvent[] = []): PlanContext {
  const derived = deriveQueue(events, "2026-12-08");
  return {
    events,
    derived,
    harnessVersions: new Set([VALID_HARNESS]),
    latestHarnessVersion: VALID_HARNESS,
    exists: (p) => p === SCRIPT,
    today: "2026-12-08",
  };
}

describe("rioja parameterized sweep templates", () => {
  it("keeps ALLOWED_MIXED_ARMS in sync with field/customer-ops/compare-mixed-models.ts", () => {
    assert.deepEqual([...ALLOWED_MIXED_ARMS], [...MIXED_ARMS]);
  });

  it("builds a validated Combined Launch Plan with deterministic argv, preflight, and Ground Rule 8 event", () => {
    const res = buildLaunchPlan(validParams({ thinking: true, slug: "thinking" }), makeCtx());
    assert.deepEqual(res.problems, []);
    assert.ok(res.plan);
    assert.equal(res.plan.queueId, "q-001");
    assert.equal(res.plan.jobPath, "field/customer-ops/runs/q-001.thinking.job.json");
    assert.equal(res.plan.branch, "launch-q-001-thinking");
    assert.equal(res.plan.job.harness, VALID_HARNESS);
    assert.ok(res.plan.job.argv.includes("--thinking"));
    assert.ok(res.plan.job.preflight_argv?.includes("qwen3+fts5-prefetch-checked"));
    assert.ok(res.plan.job.preflight_argv?.includes("--thinking"));
    assert.equal(res.plan.openedEvent.id, "q-001");
    assert.equal(res.plan.openedEvent.budget_usd, 2);
    assert.ok(res.plan.job.estimate_usd > 0 && res.plan.job.estimate_usd <= 2);
  });

  it("rejects non-allowlisted models, arms, workers, run counts, and budgets", () => {
    const bad = buildLaunchPlan(
      {
        ...validParams(),
        ollama_model: "llama3:70b; rm -rf /",
        arms: ["haiku+fts5-claims"],
        workers: ["france", "mars"],
        runs: 25,
        max_usd: 99,
        timeout_min: 999,
        slug: "../escape",
      },
      makeCtx(),
    );
    assert.equal(bad.plan, undefined);
    const joined = bad.problems.join("\n");
    assert.match(joined, /ollama_model.*not allowlisted/);
    assert.match(joined, /at least 2 allowlisted arms/);
    assert.match(joined, /worker "mars" is not allowlisted/);
    assert.match(joined, /runs must be one of 5 or 10/);
    assert.match(joined, /max_usd must be a number between 0\.5 and 10/);
    assert.match(joined, /timeout_min must be an integer between 15 and 180/);
    assert.match(joined, /slug.*must match/);
  });

  it("enforces Ground Rule 8 and the 3-open-item queue limit", () => {
    const missingGr8 = buildLaunchPlan(validParams({ falsified_if: "", control: "" }), makeCtx());
    assert.equal(missingGr8.plan, undefined);
    assert.match(missingGr8.problems.join("\n"), /falsified_if/);
    assert.match(missingGr8.problems.join("\n"), /control/);

    const openEvents: QueueEvent[] = [1, 2, 3].map((n) => ({
      ts: "2026-12-08",
      id: `q-00${n}`,
      event: "opened",
      source: { kind: "field", ref: "customer-ops" },
      claim: "c",
      expect: "e",
      falsified_if: "f",
      control: "ctl",
      budget_usd: 2,
      lands_in: ["docs/lab.md"],
      detail: "d",
      data: SCRIPT,
    }));
    const full = buildLaunchPlan(validParams(), makeCtx(openEvents));
    assert.equal(full.plan, undefined);
    assert.match(full.problems.join("\n"), /3\/3 open items/);
  });

  it("appends to docs/queue.jsonl and writes the job file cleanly on disk", () => {
    const tmp = mkdtempSync(join(tmpdir(), "rioja-templates-"));
    try {
      mkdirSync(join(tmp, "docs"), { recursive: true });
      mkdirSync(join(tmp, "field", "customer-ops", "runs"), { recursive: true });
      writeFileSync(join(tmp, "docs", "queue.jsonl"), "", "utf8");
      writeFileSync(join(tmp, "field", "customer-ops", "versions.jsonl"), `${JSON.stringify({ id: VALID_HARNESS })}\n`, "utf8");
      writeFileSync(join(tmp, SCRIPT), "// script\n", "utf8");

      const ctx = loadPlanContextFromDisk(tmp, "2026-12-08");
      const { plan, problems } = buildLaunchPlan(validParams(), ctx);
      assert.deepEqual(problems, []);
      assert.ok(plan);

      const { queuePath, jobFullPath } = writeLaunchPlan(tmp, plan);
      assert.ok(existsSync(jobFullPath));
      const { events } = parseQueueText(readFileSync(queuePath, "utf8"));
      assert.equal(events.length, 1);
      assert.equal(events[0]!.id, "q-001");
      assert.throws(() => writeLaunchPlan(tmp, plan), /job file already exists/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("builds a valid cloud-sweep plan on spain and rejects non-allowlisted scripts", () => {
    const cloudCtx = makeCtx();
    cloudCtx.exists = (rel) => rel === "field/customer-ops/compare-shapes.ts" || rel === SCRIPT;
    const res = buildLaunchPlan(
      {
        template: "cloud-sweep",
        script: "field/customer-ops/compare-shapes.ts",
        runs: 5,
        max_usd: 1.5,
        timeout_min: 60,
        slug: "shapes-screen",
        source: { kind: "field", ref: "customer-ops" },
        claim: "single-gated matches orchestrator-v2 on Haiku at lower cost.",
        expect: "single-gated passes >= 52/55 at >= 40% lower cost.",
        falsified_if: "single-gated trails orchestrator-v2 at p < 0.05.",
        control: "v1-spine and orchestrator-v2 in the same sweep",
        detail: "Cloud-only Haiku sweep of customer-ops shapes on spain.",
        lands_in: ["docs/guides/composition.md"],
      },
      cloudCtx,
    );
    assert.deepEqual(res.problems, []);
    assert.ok(res.plan);
    assert.equal(res.plan.template, "cloud-sweep");
    assert.deepEqual(res.plan.job.workers, ["spain"]);
    assert.equal(res.plan.job.per_worker, "sequential");
    assert.equal(res.plan.job.preflight_argv, undefined);
    assert.deepEqual(res.plan.job.argv, [
      "./run",
      "field/customer-ops/compare-shapes.ts",
      "--runs",
      "5",
      "--log",
      "{out}/{worker}.log",
    ]);

    const bad = buildLaunchPlan(
      {
        template: "cloud-sweep",
        script: "scripts/evil.ts",
        runs: 5,
        max_usd: 1.5,
        source: { kind: "field", ref: "customer-ops" },
        claim: "c",
        expect: "e",
        falsified_if: "f",
        control: "ctrl",
        lands_in: ["docs/guides/composition.md"],
      },
      cloudCtx,
    );
    assert.equal(bad.plan, undefined);
    assert.match(bad.problems.join("\n"), /not allowlisted/);
  });

  it("builds a validated canary-sweep plan on spain and rejects unknown models or canaries", () => {
    const canaryCtx = makeCtx();
    canaryCtx.exists = (rel) => rel === "scripts/sweeps/run-canaries.ts" || rel === SCRIPT;
    const res = buildLaunchPlan(
      {
        template: "canary-sweep",
        candidate_model: "claude-sonnet-5-5",
        control_model: "claude-haiku-5-5",
        canaries: ["canary-06a-gates", "canary-07h-tool-count"],
        runs: 5,
        max_usd: 2.5,
        timeout_min: 90,
        slug: "sonnet-canary",
        source: { kind: "lab", ref: "observatory:canaries" },
        claim: "Core harness guide picks hold when transferring from Haiku 5.5 to Sonnet 5.5.",
        expect: "Behavior canaries stay within 15 pp (p >= 0.05) of Haiku 5.5 control.",
        falsified_if: "Any canary clears >= 15 pp & p < 0.05, reopening its guarded guide.",
        control: "claude-haiku-5-5 running the same pinned canary scripts in the same sweep",
        lands_in: ["docs/guides/control.md", "docs/guides/tool-design.md"],
        detail: "First cross-tier frontier model canary sweep on spain.",
      },
      canaryCtx,
    );
    assert.deepEqual(res.problems, []);
    assert.ok(res.plan);
    assert.equal(res.plan.template, "canary-sweep");
    assert.equal(res.plan.jobPath, "scripts/sweeps/runs/q-001.sonnet-canary.job.json");
    assert.deepEqual(res.plan.job.workers, ["spain"]);
    assert.equal(res.plan.job.harness, "experiment");
    assert.deepEqual(res.plan.job.argv, [
      "./run",
      "scripts/sweeps/run-canaries.ts",
      "--candidate",
      "claude-sonnet-5-5",
      "--control",
      "claude-haiku-5-5",
      "--runs",
      "5",
      "--canaries",
      "canary-06a-gates,canary-07h-tool-count",
      "--max-usd",
      "2.5",
      "--log",
      "{out}/{worker}.log",
    ]);

    const bad = buildLaunchPlan(
      {
        template: "canary-sweep",
        candidate_model: "gpt-99; rm -rf /",
        canaries: ["canary-does-not-exist"],
        runs: 5,
        max_usd: 2,
        source: { kind: "lab", ref: "observatory:canaries" },
        claim: "c",
        expect: "e",
        falsified_if: "f",
        control: "ctrl",
        lands_in: ["docs/guides/control.md"],
      },
      canaryCtx,
    );
    assert.equal(bad.plan, undefined);
    const joined = bad.problems.join("\n");
    assert.match(joined, /candidate_model.*not allowlisted/);
    assert.match(joined, /canary.*not allowlisted/);
  });

  it("loads per-harness versions.jsonl for both customer-ops and spygame from disk", () => {
    const tmp = mkdtempSync(join(tmpdir(), "rioja-multi-harness-"));
    try {
      mkdirSync(join(tmp, "docs"), { recursive: true });
      mkdirSync(join(tmp, "field", "customer-ops"), { recursive: true });
      mkdirSync(join(tmp, "field", "spygame"), { recursive: true });
      writeFileSync(join(tmp, "docs", "queue.jsonl"), "", "utf8");
      writeFileSync(join(tmp, "field", "customer-ops", "versions.jsonl"), `${JSON.stringify({ id: "cust1111" })}\n`, "utf8");
      writeFileSync(join(tmp, "field", "spygame", "versions.jsonl"), `${JSON.stringify({ id: "spyg2222" })}\n`, "utf8");

      const ctx = loadPlanContextFromDisk(tmp, "2026-12-11");
      assert.equal(ctx.latestHarnessVersion, "cust1111");
      assert.equal(ctx.latestHarnessVersionByDir?.["customer-ops"], "cust1111");
      assert.equal(ctx.latestHarnessVersionByDir?.spygame, "spyg2222");
      assert.ok(ctx.harnessVersionsByDir?.spygame?.has("spyg2222"));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("loadPlanContextFromRef reads fresh queue & versions from origin/master even when local working tree is stale", () => {
    const tmp = mkdtempSync(join(tmpdir(), "rioja-ref-ctx-"));
    const runGit = (args: string[]) => execFileSync("git", ["-C", tmp, ...args], { stdio: "ignore" });
    try {
      runGit(["init", "-q", "-b", "master"]);
      runGit(["config", "user.name", "test"]);
      runGit(["config", "user.email", "test@example.com"]);

      mkdirSync(join(tmp, "docs"), { recursive: true });
      mkdirSync(join(tmp, "field", "customer-ops"), { recursive: true });
      mkdirSync(join(tmp, "field", "spygame"), { recursive: true });
      const openLine = JSON.stringify({
        ts: "2026-12-11",
        id: "q-001",
        event: "opened",
        source: { kind: "field", ref: "customer-ops" },
        claim: "c",
        expect: "e",
        falsified_if: "f",
        control: "ctl",
        budget_usd: 1,
        lands_in: ["docs/lab.md"],
      });
      writeFileSync(join(tmp, "docs", "queue.jsonl"), `${openLine}\n`, "utf8");
      writeFileSync(join(tmp, "field", "customer-ops", "versions.jsonl"), `${JSON.stringify({ id: "cust1111" })}\n`, "utf8");
      writeFileSync(join(tmp, "field", "spygame", "versions.jsonl"), `${JSON.stringify({ id: "spyg2222" })}\n`, "utf8");
      runGit(["add", "."]);
      runGit(["commit", "-q", "-m", "open q-001"]);
      const staleSha = execFileSync("git", ["-C", tmp, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();

      // Advance commit on origin/master closing q-001, then reset local working tree back to staleSha.
      const closeLine = JSON.stringify({ ts: "2026-12-12", id: "q-001", event: "closed", outcome: "no-change", changed: [] });
      writeFileSync(join(tmp, "docs", "queue.jsonl"), `${openLine}\n${closeLine}\n`, "utf8");
      runGit(["add", "docs/queue.jsonl"]);
      runGit(["commit", "-q", "-m", "close q-001"]);
      runGit(["update-ref", "refs/remotes/origin/master", "HEAD"]);
      runGit(["reset", "--hard", "-q", staleSha]);

      // Disk still sees 1 open; origin/master sees 0 open.
      assert.equal(loadPlanContextFromDisk(tmp, "2026-12-12").derived.open.length, 1);
      const refCtx = loadPlanContextFromRef(tmp, "origin/master", "2026-12-12");
      assert.equal(refCtx.derived.open.length, 0);
      assert.equal(refCtx.derived.nextId, "q-002");
      assert.equal(refCtx.latestHarnessVersionByDir?.spygame, "spyg2222");
      assert.equal(refCtx.exists("docs/queue.jsonl"), true);
      assert.equal(refCtx.exists("does-not-exist.ts"), false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
