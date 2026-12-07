import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { commentBody, githubReporter, LABEL_FAILED, LABEL_RUNNING, parseMarker, repoFromRemote } from "./github.ts";
import type { JobStatus } from "./store.ts";

const SHA = "abc1234def5678abc1234def5678abc1234def56";

function status(over: Partial<JobStatus> = {}): JobStatus {
  return {
    job: "q-009", queue_id: "q-009", path: "field/customer-ops/runs/q-009.job.json", sha: SHA,
    attempt: 1, state: "running", spent_usd: 0, ...over,
  };
}

type Call = { method: string; url: string; body?: Record<string, unknown> };

function fakeGithub(opts: { fail?: RegExp; pulls?: object[] } = {}) {
  const calls: Call[] = [];
  const logs: string[] = [];
  const fetchFake = (async (url: string, init: RequestInit) => {
    const call: Call = { method: init.method ?? "GET", url, ...(init.body ? { body: JSON.parse(init.body as string) } : {}) };
    calls.push(call);
    assert.equal((init.headers as Record<string, string>).authorization, "Bearer tok");
    if (opts.fail?.test(url)) return new Response("boom", { status: 500 });
    if (url.endsWith("/pulls")) return Response.json(opts.pulls ?? [{ number: 41, merged_at: null }, { number: 42, merged_at: "2026-12-06" }]);
    return Response.json({});
  }) as typeof fetch;
  let addedInCalls = 0;
  const send = githubReporter({
    repo: "o/r", token: "tok", maxAttempts: 2, fetch: fetchFake, log: (m) => logs.push(m),
    addedIn: () => {
      addedInCalls++;
      return "feedc0de";
    },
  });
  return { send, calls, logs, addedInCalls: () => addedInCalls };
}

describe("rioja GitHub reports", () => {
  it("sets a commit status, comments on the merged PR with a marker, and updates labels", async () => {
    const g = fakeGithub();
    await g.send(status());
    assert.deepEqual(g.calls.map((c) => `${c.method} ${c.url.replace("https://api.github.com", "")}`), [
      `POST /repos/o/r/statuses/${SHA}`,
      "GET /repos/o/r/commits/feedc0de/pulls",
      "POST /repos/o/r/issues/42/comments",
      "POST /repos/o/r/issues/42/labels",
      `DELETE /repos/o/r/issues/42/labels/${encodeURIComponent(LABEL_FAILED)}`,
    ]);
    assert.deepEqual(g.calls[0]!.body, { state: "pending", context: "rioja/q-009", description: "attempt 1/2 running" });
    const marker = parseMarker(g.calls[2]!.body!.body as string);
    assert.deepEqual(marker, { job: "q-009", queue_id: "q-009", state: "running", attempt: 1, sha: SHA, spent_usd: 0 });
    assert.deepEqual(g.calls[3]!.body, { labels: [LABEL_RUNNING] });
  });

  it("only sets the commit status for preflight, looks the PR up once, and clears labels on done", async () => {
    const g = fakeGithub();
    await g.send(status({ state: "preflight" }));
    assert.equal(g.calls.length, 1);
    await g.send(status({ state: "running" }));
    await g.send(status({ state: "done", spent_usd: 0.41, run_sha256: "f".repeat(64) }));
    assert.equal(g.addedInCalls(), 1);
    assert.equal(g.calls.filter((c) => c.url.endsWith("/pulls")).length, 1);
    const comments = g.calls.filter((c) => c.url.endsWith("/comments"));
    const done = comments.at(-1)!.body!.body as string;
    assert.match(done, /attempt 1\/2 done, \$0\.41/);
    assert.equal(parseMarker(done)?.run_sha256, "f".repeat(64));
    const statuses = g.calls.filter((c) => c.url.includes("/statuses/"));
    assert.equal(statuses.at(-1)!.body!.state, "success");
    const deletes = g.calls.filter((c) => c.method === "DELETE").map((c) => c.url);
    assert.ok(deletes.some((u) => u.endsWith(`/labels/${encodeURIComponent(LABEL_RUNNING)}`)));
  });

  it("swaps rioja:running to rioja:failed on failure and logs without throwing if labels fail", async () => {
    const g = fakeGithub();
    await g.send(status({ state: "failed", error: "boom" }));
    const labelCalls = g.calls.filter((c) => c.url.includes("/labels"));
    assert.deepEqual(labelCalls.map((c) => `${c.method} ${c.url.split("/issues/42")[1]}`), [
      `DELETE /labels/${encodeURIComponent(LABEL_RUNNING)}`,
      "POST /labels",
    ]);
    assert.deepEqual(labelCalls[1]!.body, { labels: [LABEL_FAILED] });

    const f = fakeGithub({ fail: /labels/ });
    await f.send(status({ state: "running" }));
    assert.match(f.logs.join("\n"), /labels for q-009 failed: POST .* HTTP 500/);
    assert.ok(f.calls.some((c) => c.url.endsWith("/comments")));
  });

  it("tells you to retry, or that the keeper has it after the last attempt", () => {
    assert.match(commentBody(status({ state: "failed", error: "italy main exited 1" }), 2), /run `rioja retry q-009` on spain/);
    const last = commentBody(status({ state: "failed", attempt: 2, error: "x" }), 2);
    assert.match(last, /last attempt\. It goes back to the keeper/);
    assert.equal(parseMarker(last)?.error, "x");
  });

  it("never throws: a failed call is logged and the rest still goes out", async () => {
    const g = fakeGithub({ fail: /statuses/ });
    await g.send(status({ state: "failed", error: "e" }));
    assert.match(g.logs.join("\n"), /commit status for q-009 failed: POST .* HTTP 500/);
    assert.ok(g.calls.some((c) => c.url.endsWith("/comments")));
  });

  it("skips the comment when no PR is found", async () => {
    const g = fakeGithub({ pulls: [] });
    await g.send(status());
    assert.match(g.logs.join("\n"), /no PR found for field\/customer-ops\/runs\/q-009\.job\.json/);
    assert.ok(!g.calls.some((c) => c.url.endsWith("/comments")));
  });

  it("reads the repo from https and ssh remotes", () => {
    assert.equal(repoFromRemote("https://github.com/o/r.git"), "o/r");
    assert.equal(repoFromRemote("git@github.com:o/r.git"), "o/r");
    assert.equal(repoFromRemote("https://gitlab.com/o/r"), null);
    assert.equal(parseMarker("no marker here"), null);
  });
});
