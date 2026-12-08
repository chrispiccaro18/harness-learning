import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { deriveQueue } from "./queue.ts";
import type { LaunchPlan, PlanContext } from "./rioja/templates.ts";
import { createTastingRoomCtlServer } from "./tasting-room-ctl.ts";

const VALID_HARNESS = "44680d0b633a";
const SCRIPT = "field/customer-ops/compare-mixed-models.ts";

function makeCtx(): PlanContext {
  return {
    events: [],
    derived: deriveQueue([], "2026-12-08"),
    harnessVersions: new Set([VALID_HARNESS]),
    latestHarnessVersion: VALID_HARNESS,
    exists: (p) => p === SCRIPT,
    today: "2026-12-08",
  };
}

const VALID_LAUNCH = {
  template: "mixed-model-sweep",
  ollama_model: "qwen3:8b-lab16k",
  arms: ["haiku+fts5-claims", "qwen3+fts5-prefetch-checked"],
  runs: 5,
  workers: ["france", "italy"],
  max_usd: 2,
  timeout_min: 90,
  source: { kind: "field", ref: "customer-ops" },
  claim: "Test claim",
  expect: "Pass >= 90%",
  falsified_if: "Pass < 80%",
  control: "haiku+fts5-claims in same sweep",
  lands_in: ["docs/guides/providers.md"],
  detail: "detail",
  data: SCRIPT,
};

describe("tasting-room-ctl private HTTP control plane", () => {
  it("validates launch params, opens a PR via deps, handles retry/cancel, and enforces CSRF/origin guards", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "tasting-ctl-"));
    const launched: LaunchPlan[] = [];
    const actions: string[] = [];
    const server = createTastingRoomCtlServer({
      home: tmp,
      repo: tmp,
      loadPlanContext: makeCtx,
      openLaunchPr: async (plan) => {
        launched.push(plan);
        return { prUrl: "https://github.com/example/repo/pull/200", prNumber: 200 };
      },
      retryJob: async (job) => {
        actions.push(`retry:${job}`);
        return `${job}: attempt 2 queued`;
      },
      cancelJob: async (job) => {
        actions.push(`cancel:${job}`);
        return `${job}: cancelled`;
      },
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    try {
      const health = await fetch(`${base}/healthz`);
      assert.equal(health.status, 200);
      assert.deepEqual(await health.json(), { ok: true, service: "tasting-room-ctl" });

      const tpl = await (await fetch(`${base}/api/templates`)).json() as { models: string[] };
      assert.ok(tpl.models.includes("qwen3:8b-lab16k"));

      const cands = await (await fetch(`${base}/api/candidates`)).json() as { candidates: unknown[] };
      assert.ok(Array.isArray(cands.candidates));

      // Cross-site POST must be blocked with 403.
      const csrf = await fetch(`${base}/api/launch`, {
        method: "POST",
        headers: { "content-type": "application/json", "sec-fetch-site": "cross-site" },
        body: JSON.stringify(VALID_LAUNCH),
      });
      assert.equal(csrf.status, 403);

      // Mismatched Origin must be blocked with 403.
      const badOrigin = await fetch(`${base}/api/launch`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://evil.example" },
        body: JSON.stringify(VALID_LAUNCH),
      });
      assert.equal(badOrigin.status, 403);

      // Invalid template params must be rejected with 400.
      const badLaunch = await fetch(`${base}/api/launch`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...VALID_LAUNCH, ollama_model: "evil; rm -rf /" }),
      });
      assert.equal(badLaunch.status, 400);
      assert.equal(launched.length, 0);

      // Valid launch succeeds with 201 and returns PR URL.
      const okLaunch = await fetch(`${base}/api/launch`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: base, "sec-fetch-site": "same-origin" },
        body: JSON.stringify(VALID_LAUNCH),
      });
      assert.equal(okLaunch.status, 201);
      const okBody = (await okLaunch.json()) as { ok: boolean; queueId: string; prUrl: string };
      assert.equal(okBody.ok, true);
      assert.equal(okBody.queueId, "q-001");
      assert.equal(okBody.prUrl, "https://github.com/example/repo/pull/200");
      assert.equal(launched.length, 1);

      // Retry / cancel reject shell-like job IDs and accept valid ones.
      const badRetry = await fetch(`${base}/api/retry`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ job: "q-001; id" }),
      });
      assert.equal(badRetry.status, 400);

      const okRetry = await fetch(`${base}/api/retry`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ job: "q-012.r2" }),
      });
      assert.equal(okRetry.status, 200);

      const okCancel = await fetch(`${base}/api/cancel`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ job: "q-012.r2" }),
      });
      assert.equal(okCancel.status, 200);
      assert.deepEqual(actions, ["retry:q-012.r2", "cancel:q-012.r2"]);
    } finally {
      server.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
