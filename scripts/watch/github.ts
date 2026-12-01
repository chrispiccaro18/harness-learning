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
  listReleases(repo: string, perPage?: number): GitHubRelease[];
  listPullRequests(repo: string, perPage?: number): GitHubPullRequest[];
  listPullRequestFiles(repo: string, prNumber: number, perPage?: number): GitHubCommitFile[];
  listIssues(repo: string, perPage?: number): GitHubIssue[];
}

function ghApiJson<T>(endpoint: string): T {
  const out = execFileSync("gh", ["api", endpoint], {
    encoding: "utf8",
    maxBuffer: 25 * 1024 * 1024,
  });
  return JSON.parse(out) as T;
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
    listReleases(repo, perPage = 10) {
      return ghApiJson<GitHubRelease[]>(`repos/${repo}/releases?per_page=${perPage}`);
    },
    listPullRequests(repo, perPage = 30) {
      return ghApiJson<GitHubPullRequest[]>(
        `repos/${repo}/pulls?state=all&sort=updated&direction=desc&per_page=${perPage}`,
      );
    },
    listPullRequestFiles(repo, prNumber, perPage = 50) {
      return ghApiJson<GitHubCommitFile[]>(`repos/${repo}/pulls/${prNumber}/files?per_page=${perPage}`);
    },
    listIssues(repo, perPage = 30) {
      return ghApiJson<GitHubIssue[]>(
        `repos/${repo}/issues?state=open&sort=updated&direction=desc&per_page=${perPage}`,
      );
    },
  };
}
