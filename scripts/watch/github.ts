// Thin GitHub API client backed by either:
// 1. Direct HTTPS REST via `curl --config -` when `WATCH_GITHUB_TOKEN` (or
//    `GITHUB_TOKEN`) is set — zero `gh` CLI dependency on `spain`, and passing
//    the bearer header on stdin keeps the token out of `/proc/<pid>/cmdline`.
// 2. `gh api` fallback on the daily driver (authentication comes from `gh auth`).
//
// Behind a small synchronous interface (`GitHubClient`) for offline testing.

import { execFileSync } from "node:child_process";
import type {
  GitHubCommitFile,
  GitHubCompareResult,
  GitHubIssue,
  GitHubPullRequest,
  GitHubRelease,
} from "./types.ts";

export interface GitHubClient {
  getHeadSha(repo: string, branch: string): string;
  compare(repo: string, base: string, head: string): GitHubCompareResult;
  getCommitFiles(repo: string, sha: string): GitHubCommitFile[];
  listReleases(repo: string, perPage?: number): GitHubRelease[];
  listPullRequests(repo: string, perPage?: number): GitHubPullRequest[];
  listPullRequestFiles(repo: string, prNumber: number, perPage?: number): GitHubCommitFile[];
  listIssues(repo: string, perPage?: number): GitHubIssue[];
}

const HTTP_STATUS_MARKER = "\n__WATCH_HTTP_STATUS__:";

/** Parse `curl -w "\n__WATCH_HTTP_STATUS__:%{http_code}"` output into body + numeric status. */
export function parseCurlResponse(raw: string): { status: number; body: string } {
  const idx = raw.lastIndexOf(HTTP_STATUS_MARKER);
  if (idx === -1) throw new Error("curl response missing HTTP status marker");
  const body = raw.slice(0, idx);
  const status = Number.parseInt(raw.slice(idx + HTTP_STATUS_MARKER.length).trim(), 10);
  if (!Number.isFinite(status)) throw new Error("curl response had non-numeric HTTP status");
  return { status, body };
}

function curlApiJson<T>(endpoint: string, token?: string): T {
  const cleanPath = endpoint.replace(/^\/+/, "");
  const url = `https://api.github.com/${cleanPath}`;
  const configLines = [
    `header = "Accept: application/vnd.github+json"`,
    `header = "User-Agent: harness-lab-watch"`,
    `header = "X-GitHub-Api-Version: 2022-11-28"`,
  ];
  if (token) {
    // Pass Authorization header via stdin config so the token never appears in argv/ps.
    configLines.push(`header = "Authorization: Bearer ${token}"`);
  }
  const out = execFileSync(
    "curl",
    ["-sSL", "--connect-timeout", "10", "--max-time", "45", "--retry", "2", "--retry-delay", "2", "--config", "-", "-w", `${HTTP_STATUS_MARKER}%{http_code}`, url],
    {
      input: `${configLines.join("\n")}\n`,
      encoding: "utf8",
      maxBuffer: 25 * 1024 * 1024,
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  const { status, body } = parseCurlResponse(out);
  if (status < 200 || status >= 300) {
    throw new Error(`GitHub REST ${endpoint} failed: HTTP ${status}: ${body.slice(0, 300).trim()}`);
  }
  return JSON.parse(body) as T;
}

function ghApiJson<T>(endpoint: string): T {
  try {
    const out = execFileSync("gh", ["api", endpoint], {
      encoding: "utf8",
      maxBuffer: 25 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return JSON.parse(out) as T;
  } catch (err) {
    const e = err as { stderr?: string | Buffer; message?: string };
    const stderr = typeof e.stderr === "string" ? e.stderr : e.stderr?.toString("utf8") ?? "";
    throw new Error(`gh api ${endpoint} failed: ${stderr.trim() || e.message || String(err)}`);
  }
}

export function createGhClient(opts: { token?: string; transport?: "auto" | "rest" | "gh" } = {}): GitHubClient {
  const token = opts.token ?? process.env.WATCH_GITHUB_TOKEN?.trim() ?? process.env.GITHUB_TOKEN?.trim() ?? undefined;
  const useRest = opts.transport === "rest" || (opts.transport !== "gh" && Boolean(token));
  const fetchJson = <T>(endpoint: string): T => (useRest ? curlApiJson<T>(endpoint, token) : ghApiJson<T>(endpoint));
  const fetchJsonOptional = <T>(endpoint: string, fallback: T): T => {
    try {
      return fetchJson<T>(endpoint);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/\bHTTP (404|410)\b/.test(msg)) return fallback;
      throw err;
    }
  };

  return {
    getHeadSha(repo, branch) {
      const data = fetchJson<{ sha: string }>(`repos/${repo}/commits/${encodeURIComponent(branch)}`);
      return data.sha;
    },
    compare(repo, base, head) {
      return fetchJson<GitHubCompareResult>(
        `repos/${repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`,
      );
    },
    getCommitFiles(repo, sha) {
      const data = fetchJson<{ files?: GitHubCommitFile[] }>(
        `repos/${repo}/commits/${encodeURIComponent(sha)}`,
      );
      return data.files ?? [];
    },
    listReleases(repo, perPage = 10) {
      return fetchJsonOptional<GitHubRelease[]>(`repos/${repo}/releases?per_page=${perPage}`, []);
    },
    listPullRequests(repo, perPage = 30) {
      return fetchJsonOptional<GitHubPullRequest[]>(
        `repos/${repo}/pulls?state=all&sort=updated&direction=desc&per_page=${perPage}`,
        [],
      );
    },
    listPullRequestFiles(repo, prNumber, perPage = 50) {
      return fetchJsonOptional<GitHubCommitFile[]>(
        `repos/${repo}/pulls/${prNumber}/files?per_page=${perPage}`,
        [],
      );
    },
    listIssues(repo, perPage = 30) {
      return fetchJsonOptional<GitHubIssue[]>(
        `repos/${repo}/issues?state=open&sort=updated&direction=desc&per_page=${perPage}`,
        [],
      );
    },
  };
}
