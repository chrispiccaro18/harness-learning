import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { deriveQueue } from "./queue.ts";
import type { LaunchPlan, MixedModelSweepParams, PlanContext } from "./rioja/templates.ts";
import { createTastingRoomCtlServer, readObservatorySummary } from "./tasting-room-ctl.ts";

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

const VALID_LAUNCH: MixedModelSweepParams = {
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
      ghRepo: "example/repo",
      loadPlanContext: makeCtx,
      loadCandidates: (exclude) =>
        exclude.has("Test claim")
          ? []
          : [{ id: "p1", origin: "preset", title: "Preset 1", summary: "Test claim", ready: true, prefill: VALID_LAUNCH }],
      repoFileExists: (p) => p === "field/customer-ops/runs/q-012.r2.md",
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

      const html = await (await fetch(`${base}/`)).text();
      const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
      assert.ok(scriptMatch, "expected inline <script> in GET / HTML");
      assert.doesNotThrow(() => new Function(scriptMatch[1]!), "inline <script> must be valid JS syntax");

      const tpl = await (await fetch(`${base}/api/templates`)).json() as { models: string[] };
      assert.ok(tpl.models.includes("qwen3:8b-lab16k"));

      const cands = await (await fetch(`${base}/api/candidates`)).json() as { candidates: { id: string }[]; pendingLaunches: unknown[] };
      assert.equal(cands.candidates.length, 1);
      assert.equal(cands.pendingLaunches.length, 0);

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

      // Launched candidate disappears from /api/candidates, appears in pendingLaunches, and duplicate launch returns 409.
      const candsAfter = await (await fetch(`${base}/api/candidates`)).json() as { candidates: unknown[]; pendingLaunches: { queueId: string }[] };
      assert.equal(candsAfter.candidates.length, 0);
      assert.equal(candsAfter.pendingLaunches.length, 1);
      assert.equal(candsAfter.pendingLaunches[0]!.queueId, "q-001");

      const dupLaunch = await fetch(`${base}/api/launch`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: base, "sec-fetch-site": "same-origin" },
        body: JSON.stringify(VALID_LAUNCH),
      });
      assert.equal(dupLaunch.status, 409);

      // Seed a job status + worker stdout.log and verify /api/status findings link + /api/logs tail.
      const jobDir = join(tmp, "jobs", "q-012.r2");
      mkdirSync(join(jobDir, "attempt-1", "france"), { recursive: true });
      writeFileSync(
        join(jobDir, "status.json"),
        JSON.stringify({
          job: "q-012.r2",
          queue_id: "q-012",
          path: "field/customer-ops/runs/q-012.r2.job.json",
          sha: "abcdef123456",
          attempt: 1,
          state: "done",
          spent_usd: 0.5481,
        }),
      );
      writeFileSync(join(jobDir, "attempt-1", "france", "stdout.log"), "\x1b[36mline 1\x1b[0m\nline 2\nline 3\n");

      const st = await (await fetch(`${base}/api/status`)).json() as {
        jobs: { job: string; reportUrl?: string; workers: { worker: string }[] }[];
      };
      assert.equal(st.jobs[0]!.reportUrl, "https://github.com/example/repo/blob/master/field/customer-ops/runs/q-012.r2.md");
      assert.deepEqual(st.jobs[0]!.workers.map((w) => w.worker), ["france"]);

      const logRes = await fetch(`${base}/api/logs?job=q-012.r2&worker=france&lines=2`);
      assert.equal(logRes.status, 200);
      const logBody = (await logRes.json()) as { text: string };
      assert.doesNotMatch(logBody.text, /\x1b\[/);
      assert.match(logBody.text, /line 3/);

      const badLog = await fetch(`${base}/api/logs?job=../etc&worker=france`);
      assert.equal(badLog.status, 400);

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

  it("reads latest Observatory meta brief, digest, and shadow comparison JSON", () => {
    const tmp = mkdtempSync(join(tmpdir(), "tasting-obs-"));
    try {
      const empty = readObservatorySummary(tmp);
      assert.equal(empty.latestMeta, null);
      assert.equal(empty.latestDigest, null);
      assert.equal(empty.latestComparison, null);

      mkdirSync(join(tmp, "scratch", "meta"), { recursive: true });
      mkdirSync(join(tmp, "scratch", "comparisons"), { recursive: true });
      writeFileSync(join(tmp, "scratch", "meta", "2026-12-08.json"), JSON.stringify({ generated_at: "2026-12-08T06:00:00Z" }));
      writeFileSync(join(tmp, "scratch", "meta", "2026-12-09.json"), JSON.stringify({ generated_at: "2026-12-09T06:00:00Z", synthesis: { top_track_b_candidates: [] } }));
      writeFileSync(join(tmp, "scratch", "comparisons", "2026-12-09.json"), JSON.stringify({ comparisons: [{ repo: "openai/codex" }] }));

      const res = readObservatorySummary(tmp) as {
        latestMeta: { file: string; generated_at: string } | null;
        latestComparison: { file: string; comparisons: { repo: string }[] } | null;
      };
      assert.equal(res.latestMeta?.file, "2026-12-09.json");
      assert.equal(res.latestComparison?.comparisons[0]?.repo, "openai/codex");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("supports batch launch with sequential q-NNN IDs, blocks concurrent unmerged Launch PRs (409), and allows dismiss", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "tasting-batch-"));
    const openedBatches: LaunchPlan[][] = [];
    const server = createTastingRoomCtlServer({
      home: tmp,
      repo: tmp,
      loadPlanContext: makeCtx,
      openLaunchPr: async (plan) => ({ prUrl: `https://github.com/example/repo/pull/200`, prNumber: 200 }),
      openBatchLaunchPr: async (plans) => {
        openedBatches.push(plans);
        return { prUrl: `https://github.com/example/repo/pull/201`, prNumber: 201 };
      },
      retryJob: async () => "ok",
      cancelJob: async () => "ok",
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;
    try {
      const item2 = { ...VALID_LAUNCH, slug: "r2", claim: "Second distinct claim for batch launch." };
      const batchRes = await fetch(`${base}/api/launch-batch`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ items: [VALID_LAUNCH, item2] }),
      });
      assert.equal(batchRes.status, 201);
      const batchBody = (await batchRes.json()) as { queueIds: string[]; prNumber: number };
      assert.deepEqual(batchBody.queueIds, ["q-001", "q-002"]);
      assert.equal(openedBatches.length, 1);
      assert.equal(openedBatches[0]!.length, 2);

      // Guardrail: concurrent launch while PR #201 is pending must return 409
      const blocked = await fetch(`${base}/api/launch`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...VALID_LAUNCH, slug: "r3", claim: "Third distinct claim." }),
      });
      assert.equal(blocked.status, 409);

      // Dismiss clears the pending guard
      const clear = await fetch(`${base}/api/pending/clear`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(clear.status, 200);

      const afterClear = await fetch(`${base}/api/launch`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...VALID_LAUNCH, slug: "r3", claim: "Third distinct claim." }),
      });
      assert.equal(afterClear.status, 201);
    } finally {
      server.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("renders unscripted cloud-sweep guardrails (placeholder option, warning banner, needs-script pill)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "tasting-guard-"));
    const server = createTastingRoomCtlServer({
      home: tmp,
      repo: tmp,
      loadPlanContext: makeCtx,
      openLaunchPr: async () => ({ prUrl: "https://github.com/example/repo/pull/1", prNumber: 1 }),
      retryJob: async () => "ok",
      cancelJob: async () => "ok",
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      const html = await fetch(`http://127.0.0.1:${port}/`).then((r) => r.text());
      assert.match(html, /id="unscripted-warn"/);
      assert.match(html, /— select a sweep script —/);
      assert.match(html, /needs script/);
      assert.match(html, /getElementById\("cloud_script"\)\.required = isCloud/);
      assert.match(html, /getElementById\("cloud_script"\)\.value = ""/);
      assert.match(html, /Request Sweep PR/);
      assert.match(html, /\/api\/request-sweep/);
    } finally {
      server.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("handles POST /api/request-sweep with validation, deduplication, and /api/candidates state", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "tasting-req-sweep-"));
    const opened: unknown[] = [];
    const server = createTastingRoomCtlServer({
      home: tmp,
      repo: tmp,
      loadPlanContext: makeCtx,
      loadCandidates: () => [
        {
          id: "source-claim:sc-012",
          origin: "source-claim",
          title: "Source claim sc-012 (lab)",
          summary: "Zero-schema retrieve-before-use gate",
          ready: false,
          prefill: {
            template: "cloud-sweep",
            claim: "Zero-schema retrieve-before-use gate",
            detail: "Untested claim from source.",
          },
        },
      ],
      openLaunchPr: async () => ({ prUrl: "https://github.com/example/repo/pull/1", prNumber: 1 }),
      openSweepRequestIssue: async (req) => {
        opened.push(req);
        return { issueUrl: "https://github.com/example/repo/issues/301", issueNumber: 301 };
      },
      retryJob: async () => "ok",
      cancelJob: async () => "ok",
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      // Cross-site blocked
      const csrf = await fetch(`${base}/api/request-sweep`, {
        method: "POST",
        headers: { "content-type": "application/json", "sec-fetch-site": "cross-site" },
        body: JSON.stringify({ candidateId: "source-claim:sc-012", title: "t", claim: "c" }),
      });
      assert.equal(csrf.status, 403);

      // Invalid claimId rejected
      const bad = await fetch(`${base}/api/request-sweep`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ candidateId: "source-claim:sc-012", claimId: "bad;id", title: "t", claim: "c" }),
      });
      assert.equal(bad.status, 400);

      // Valid request succeeds with 201
      const ok = await fetch(`${base}/api/request-sweep`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: base, "sec-fetch-site": "same-origin" },
        body: JSON.stringify({
          candidateId: "source-claim:sc-012",
          claimId: "sc-012",
          title: "Source claim sc-012 (lab)",
          claim: "Zero-schema retrieve-before-use gate",
          notes: "Include decoy tools with similar names",
        }),
      });
      assert.equal(ok.status, 201);
      const okJson = (await ok.json()) as { ok: boolean; issueNumber: number; issueUrl: string };
      assert.equal(okJson.ok, true);
      assert.equal(okJson.issueNumber, 301);
      assert.equal(opened.length, 1);

      // Duplicate request returns 409
      const dup = await fetch(`${base}/api/request-sweep`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: base, "sec-fetch-site": "same-origin" },
        body: JSON.stringify({
          candidateId: "source-claim:sc-012",
          claimId: "sc-012",
          title: "Source claim sc-012 (lab)",
          claim: "Zero-schema retrieve-before-use gate",
        }),
      });
      assert.equal(dup.status, 409);

      // /api/candidates surfaces requestedSweeps
      const cands = (await fetch(`${base}/api/candidates`).then((r) => r.json())) as {
        requestedSweeps: { candidateId: string; issueNumber: number }[];
      };
      assert.equal(cands.requestedSweeps.length, 1);
      assert.equal(cands.requestedSweeps[0]!.candidateId, "source-claim:sc-012");
      assert.equal(cands.requestedSweeps[0]!.issueNumber, 301);

      // Dashboard HTML includes candidate search, filter, sort, and pagination controls
      const html = await fetch(`${base}/`).then((r) => r.text());
      for (const id of ["cand-search", "cand-origin", "cand-status", "cand-sort", "cand-page-size", "candidates-pager", "panel-studio", "studio-fleet"]) {
        assert.ok(html.includes(`id="${id}"`), `expected UI control #${id} in dashboard HTML`);
      }

      // Harness Studio endpoints: GET /api/studio & POST /api/studio/evaluate
      const studioRes = await fetch(`${base}/api/studio`);
      assert.equal(studioRes.status, 200);
      const studioJson = (await studioRes.json()) as { card_count: number; harnesses: unknown[] };
      assert.ok(studioJson.card_count >= 13);
      assert.ok(Array.isArray(studioJson.harnesses));

      const evalRes = await fetch(`${base}/api/studio/evaluate`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: base, "sec-fetch-site": "same-origin" },
        body: JSON.stringify({
          model: "claude-sonnet-5-6",
          modality: "text",
          tool_count: 12,
          max_turns: 12,
          glossary_terms: 30,
          trust_scope: "untrusted",
          world_lifetime: "in-memory",
          has_side_effects: true,
        }),
      });
      assert.equal(evalRes.status, 200);
      const evalJson = (await evalRes.json()) as {
        ok: boolean;
        report: { template: string; gaps: { card_id: string }[] };
        queue_drafts: Record<string, { claim: string }>;
      };
      assert.equal(evalJson.ok, true);
      assert.equal(evalJson.report.template, "templates/gated-agent");
      assert.ok(evalJson.report.gaps.length > 0);
      assert.ok(evalJson.queue_drafts[evalJson.report.gaps[0]!.card_id]?.claim);
    } finally {
      server.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
