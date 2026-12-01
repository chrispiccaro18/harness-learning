// Collect and filter signals for a single watched repo against its cursor state.

import {
  computeTotalScore,
  filterCodeCompare,
  filterIssues,
  filterPullRequests,
  filterReleases,
} from "./filter.ts";
import type { GitHubClient } from "./github.ts";
import type { CollectedRepoSignals, RepoCursor, WatchDefaults, WatchedRepo } from "./types.ts";

export function daysAgoIso(days: number, now: Date): string {
  return new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString();
}

export function collectRepoSignals(
  gh: GitHubClient,
  repo: WatchedRepo,
  cursor: RepoCursor | undefined,
  defaults: WatchDefaults,
  now: Date = new Date(),
): CollectedRepoSignals {
  const checkedAt = now.toISOString();
  const baseSha = cursor?.last_commit_sha ?? repo.seed_sha;
  const headSha = gh.getHeadSha(repo.repo, repo.branch);

  const code =
    baseSha === headSha || headSha.startsWith(baseSha)
      ? null
      : filterCodeCompare(gh.compare(repo.repo, baseSha, headSha), baseSha, headSha, repo, defaults);

  const releases = filterReleases(gh.listReleases(repo.repo), cursor?.last_release_published_at);

  const prSince = cursor?.last_pr_checked_at ?? daysAgoIso(defaults.pr_lookback_days, now);
  const prs = filterPullRequests(gh.listPullRequests(repo.repo), prSince, repo, defaults);

  const issueSince = cursor?.last_issue_checked_at ?? daysAgoIso(defaults.issue_lookback_days, now);
  const issues = filterIssues(gh.listIssues(repo.repo), issueSince, repo, defaults);

  const total_score = computeTotalScore({ code, releases, prs, issues });

  return {
    repo,
    base_sha: baseSha,
    head_sha: headSha,
    checked_at: checkedAt,
    total_score,
    code,
    releases,
    prs,
    issues,
  };
}

export function nextCursorFromSignals(signals: CollectedRepoSignals, previous?: RepoCursor): RepoCursor {
  const newestRelease = signals.releases[0]?.published_at ?? previous?.last_release_published_at;
  return {
    last_commit_sha: signals.head_sha,
    last_pr_checked_at: signals.checked_at,
    last_issue_checked_at: signals.checked_at,
    ...(newestRelease ? { last_release_published_at: newestRelease } : {}),
    last_run_at: signals.checked_at,
  };
}
