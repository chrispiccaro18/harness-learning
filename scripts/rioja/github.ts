// rioja's reports to GitHub (docs/ecosystem.md#runs-on-local-gpus).
//
// On each state change rioja sets a commit status `rioja/<job>` on the commit
// it runs. On the states a person or a session acts on (started, queued for
// retry, done, failed, cancelled) it also comments on the PR that added the
// job file. Each comment ends in a machine-readable marker:
//
//   <!-- rioja {"job":"q-009","queue_id":"q-009","state":"done","attempt":1,...} -->
//
// so a session or routine watching the PR can act on a fixed schema rather
// than on prose. The token needs only pull requests write, commit statuses
// write and metadata read on this repo. Reporting never stops a sweep: a
// failed call is logged and the job carries on.

import type { JobState, JobStatus } from "./store.ts";

export type RiojaMarker = {
  job: string;
  queue_id: string;
  state: JobState;
  attempt: number;
  sha: string;
  spent_usd: number;
  run_sha256?: string;
  error?: string;
};

const MARKER_RE = /<!-- rioja (\{.*?\}) -->/;

export function markerFor(s: JobStatus): RiojaMarker {
  return {
    job: s.job, queue_id: s.queue_id, state: s.state, attempt: s.attempt, sha: s.sha, spent_usd: s.spent_usd,
    ...(s.run_sha256 ? { run_sha256: s.run_sha256 } : {}),
    ...(s.error ? { error: s.error } : {}),
  };
}

/** Read the marker back out of a comment body, or null if it has none. */
export function parseMarker(body: string): RiojaMarker | null {
  const m = MARKER_RE.exec(body);
  if (!m) return null;
  try {
    return JSON.parse(m[1]!) as RiojaMarker;
  } catch {
    return null;
  }
}

/** States that get a PR comment. `preflight` only sets the commit status. */
export const COMMENT_STATES: ReadonlySet<JobState> = new Set(["queued", "running", "done", "failed", "cancelled"]);

export const LABEL_RUNNING = "rioja:running";
export const LABEL_FAILED = "rioja:failed";

const COMMIT_STATE: Record<JobState, "pending" | "success" | "failure" | "error"> = {
  queued: "pending",
  preflight: "pending",
  running: "pending",
  done: "success",
  failed: "failure",
  cancelled: "error",
};

export function summarize(s: JobStatus, maxAttempts: number): string {
  const head = `attempt ${s.attempt}/${maxAttempts}`;
  switch (s.state) {
    case "queued":
      return `${head} queued`;
    case "preflight":
      return `${head}: checking workers`;
    case "running":
      return `${head} running`;
    case "done":
      return `${head} done, $${s.spent_usd}`;
    case "failed":
      return `${head} failed: ${s.error ?? "unknown"}`;
    case "cancelled":
      return `${head} cancelled`;
  }
}

export function commentBody(s: JobStatus, maxAttempts: number): string {
  const lines = [`**rioja** \`${s.job}\` ${summarize(s, maxAttempts)} on \`${s.sha.slice(0, 7)}\`.`];
  if (s.state === "done") {
    lines.push("", `Spent $${s.spent_usd} in total. \`run.json\` sha256: \`${s.run_sha256 ?? "?"}\`.`);
    lines.push("Next: a runner session writes the results PR from the logs and run record on spain.");
  }
  if (s.state === "failed" || s.state === "cancelled") {
    lines.push("", `Spent $${s.spent_usd} so far; it counts toward the item's budget.`);
    lines.push(
      s.attempt < maxAttempts
        ? `To try again on the same commit, run \`rioja retry ${s.job}\` on spain.`
        : `That was the last attempt. It goes back to the keeper, who can drop ${s.queue_id} or re-scope it.`,
    );
  }
  lines.push("", `<!-- rioja ${JSON.stringify(markerFor(s))} -->`);
  return lines.join("\n");
}

export type GithubOpts = {
  /** owner/name */
  repo: string;
  token: string;
  /** The commit that added a job file (so its PR can be found). */
  addedIn(sha: string, path: string): string | null;
  log(msg: string): void;
  fetch?: typeof fetch;
  api?: string;
  maxAttempts: number;
};

/** An `onState` handler that reports to GitHub. */
export function githubReporter(o: GithubOpts): (s: JobStatus) => Promise<void> {
  const http = o.fetch ?? fetch;
  const api = o.api ?? "https://api.github.com";
  const prByJob = new Map<string, number | null>();

  const call = async (method: string, path: string, body?: unknown, ignore404 = false): Promise<unknown> => {
    const res = await http(`${api}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${o.token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "rioja",
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (ignore404 && res.status === 404) return null;
    if (!res.ok) throw new Error(`${method} ${path}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    return res.status === 204 ? null : res.json();
  };

  const syncLabels = async (pr: number, state: JobState): Promise<void> => {
    const add = async (label: string) => {
      await call("POST", `/repos/${o.repo}/issues/${pr}/labels`, { labels: [label] });
    };
    const remove = async (label: string) => {
      await call("DELETE", `/repos/${o.repo}/issues/${pr}/labels/${encodeURIComponent(label)}`, undefined, true);
    };
    if (state === "queued" || state === "running") {
      await add(LABEL_RUNNING);
      await remove(LABEL_FAILED);
    } else if (state === "done") {
      await remove(LABEL_RUNNING);
      await remove(LABEL_FAILED);
    } else if (state === "failed" || state === "cancelled") {
      await remove(LABEL_RUNNING);
      await add(LABEL_FAILED);
    }
  };

  const findPr = async (s: JobStatus): Promise<number | null> => {
    if (prByJob.has(s.job)) return prByJob.get(s.job)!;
    const commit = o.addedIn(s.sha, s.path);
    let pr: number | null = null;
    if (commit) {
      const pulls = (await call("GET", `/repos/${o.repo}/commits/${commit}/pulls`)) as { number: number; merged_at: string | null }[];
      pr = (pulls.find((p) => p.merged_at) ?? pulls[0])?.number ?? null;
    }
    prByJob.set(s.job, pr);
    return pr;
  };

  return async (s) => {
    try {
      await call("POST", `/repos/${o.repo}/statuses/${s.sha}`, {
        state: COMMIT_STATE[s.state],
        context: `rioja/${s.job}`,
        description: summarize(s, o.maxAttempts).slice(0, 140),
      });
    } catch (err) {
      o.log(`github: commit status for ${s.job} failed: ${(err as Error).message}`);
    }
    if (!COMMENT_STATES.has(s.state)) return;
    let pr: number | null = null;
    try {
      pr = await findPr(s);
      if (pr === null) {
        o.log(`github: no PR found for ${s.path}; skipped the ${s.state} comment`);
        return;
      }
      await call("POST", `/repos/${o.repo}/issues/${pr}/comments`, { body: commentBody(s, o.maxAttempts) });
    } catch (err) {
      o.log(`github: comment for ${s.job} failed: ${(err as Error).message}`);
    }
    if (pr !== null) {
      try {
        await syncLabels(pr, s.state);
      } catch (err) {
        o.log(`github: labels for ${s.job} failed: ${(err as Error).message}`);
      }
    }
  };
}

/** owner/name from a GitHub remote URL (https or ssh), or null. */
export function repoFromRemote(url: string): string | null {
  const m = /github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m ? `${m[1]}/${m[2]}` : null;
}
