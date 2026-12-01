// Thin GitHub API client backed by `gh api` so authentication comes from `gh auth`
// with zero extra dependencies, behind a small interface for offline testing.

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

function ghApiJsonOptional<T>(endpoint: string, fallback: T): T {
  try {
    return ghApiJson<T>(endpoint);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/\bHTTP (404|410)\b/.test(msg)) return fallback;
    throw err;
  }
}

export function createGhClient(): GitHubClient {
  return {
    getHeadSha(repo, branch) {
      const data = ghApiJson<{ sha: string }>(`repos/${repo}/commits/${encodeURIComponent(branch)}`);
      return data.sha;
    },
    compare(repo, base, head) {
      return ghApiJson<GitHubCompareResult>(
        `repos/${repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`,
      );
    },
    getCommitFiles(repo, sha) {
      const data = ghApiJson<{ files?: GitHubCommitFile[] }>(
        `repos/${repo}/commits/${encodeURIComponent(sha)}`,
      );
      return data.files ?? [];
    },
    listReleases(repo, perPage = 10) {
      return ghApiJsonOptional<GitHubRelease[]>(`repos/${repo}/releases?per_page=${perPage}`, []);
    },
    listPullRequests(repo, perPage = 30) {
      return ghApiJsonOptional<GitHubPullRequest[]>(
        `repos/${repo}/pulls?state=all&sort=updated&direction=desc&per_page=${perPage}`,
        [],
      );
    },
    listPullRequestFiles(repo, prNumber, perPage = 50) {
      return ghApiJsonOptional<GitHubCommitFile[]>(
        `repos/${repo}/pulls/${prNumber}/files?per_page=${perPage}`,
        [],
      );
    },
    listIssues(repo, perPage = 30) {
      return ghApiJsonOptional<GitHubIssue[]>(
        `repos/${repo}/issues?state=open&sort=updated&direction=desc&per_page=${perPage}`,
        [],
      );
    },
  };
}
