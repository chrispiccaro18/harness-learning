// Pure deterministic path matching, subsystem grouping, signal filtering, and tier scoring.
// Zero network calls, zero LLM calls — fast and completely unit-testable.

import type {
  CodeSignal,
  CollectedRepoSignals,
  EscalationTier,
  FilteredCodeFile,
  GitHubCompareResult,
  GitHubIssue,
  GitHubPullRequest,
  GitHubRelease,
  IssueSignal,
  PullRequestSignal,
  ReleaseSignal,
  RepoTriageResult,
  SubsystemSummary,
  WatchDefaults,
  WatchedRepo,
} from "./types.ts";

export const SIGNAL_WEIGHTS = {
  code: 1.0,
  release: 0.9,
  pr: 0.4,
  issue: 0.2,
} as const;

// Compile a minimal glob pattern (`**`, `*`, `?`) to a RegExp over POSIX paths.
// `**/` matches zero or more path segments; `**` matches anything; `*` matches within one segment.
export function globToRegExp(pattern: string): RegExp {
  let re = "^";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 3;
        } else {
          re += ".*";
          i += 2;
        }
      } else {
        re += "[^/]*";
        i += 1;
      }
    } else if (ch === "?") {
      re += "[^/]";
      i += 1;
    } else if (".+^${}()|[]\\".includes(ch)) {
      re += "\\" + ch;
      i += 1;
    } else {
      re += ch;
      i += 1;
    }
  }
  re += "$";
  return new RegExp(re);
}

export function matchesAnyGlob(path: string, patterns: readonly string[]): boolean {
  return patterns.some((p) => globToRegExp(p).test(path));
}

export function isWatchedPath(path: string, repo: Pick<WatchedRepo, "watch_paths" | "ignore_paths">): boolean {
  if (repo.ignore_paths?.length && matchesAnyGlob(path, repo.ignore_paths)) {
    return false;
  }
  return matchesAnyGlob(path, repo.watch_paths);
}

export function classifySubsystem(path: string, repo: Pick<WatchedRepo, "subsystems">): string {
  if (repo.subsystems) {
    for (const [name, patterns] of Object.entries(repo.subsystems)) {
      if (matchesAnyGlob(path, patterns)) return name;
    }
  }
  // Fallback: first 2-3 path segments
  const parts = path.split("/");
  return parts.length >= 3 ? parts.slice(0, 3).join("/") : parts[0] ?? "other";
}

export function groupFilesBySubsystem(
  files: readonly { filename: string; subsystem: string; status?: string; additions: number; deletions: number }[],
): SubsystemSummary[] {
  const byName = new Map<
    string,
    {
      files: { filename: string; status: string; additions: number; deletions: number; changes: number }[];
      additions: number;
      deletions: number;
    }
  >();

  for (const f of files) {
    const entry = byName.get(f.subsystem) ?? { files: [], additions: 0, deletions: 0 };
    entry.files.push({
      filename: f.filename,
      status: f.status ?? "modified",
      additions: f.additions,
      deletions: f.deletions,
      changes: f.additions + f.deletions,
    });
    entry.additions += f.additions;
    entry.deletions += f.deletions;
    byName.set(f.subsystem, entry);
  }

  return [...byName.entries()]
    .map(([name, data]) => {
      const sorted = data.files.sort((a, b) => b.changes - a.changes);
      return {
        name,
        files_count: sorted.length,
        additions: data.additions,
        deletions: data.deletions,
        changes: data.additions + data.deletions,
        top_files: sorted.slice(0, 5).map(({ filename, status, additions, deletions }) => ({
          filename,
          status,
          additions,
          deletions,
        })),
      };
    })
    .sort((a, b) => b.changes - a.changes || b.files_count - a.files_count);
}

export function findKeywords(text: string, keywords: readonly string[]): string[] {
  const lower = text.toLowerCase();
  const hits: string[] = [];
  for (const kw of keywords) {
    const k = kw.toLowerCase();
    const escaped = [...k].map((c) => (".*+?^${}()|[]\\".includes(c) ? "\\" + c : c)).join("");
    const re = new RegExp(`(?:^|[^a-z0-9])${escaped}`, "i");
    if (re.test(lower)) hits.push(kw);
  }
  return hits;
}

export function truncateText(text: string | null | undefined, maxChars: number): string {
  if (!text) return "";
  const cleaned = text.replace(/\r\n/g, "\n").trim();
  if (cleaned.length <= maxChars) return cleaned;
  return cleaned.slice(0, maxChars).trimEnd() + "\n… [truncated]";
}

export function filterCodeCompare(
  compare: GitHubCompareResult,
  baseSha: string,
  headSha: string,
  repo: WatchedRepo,
  defaults: WatchDefaults,
): CodeSignal | null {
  if (compare.ahead_by === 0 && compare.files.length === 0) return null;

  const watchedFiles: FilteredCodeFile[] = compare.files
    .filter((f) => isWatchedPath(f.filename, repo))
    .sort((a, b) => b.changes - a.changes)
    .map((f) => ({
      filename: f.filename,
      subsystem: classifySubsystem(f.filename, repo),
      status: f.status,
      additions: f.additions,
      deletions: f.deletions,
      changes: f.changes,
      ...(f.patch ? { patch_excerpt: truncateText(f.patch, defaults.max_patch_chars_per_file) } : {}),
    }));

  const compareTruncated = compare.files.length >= 300 || compare.total_commits >= 250;
  const possibleDrift = watchedFiles.length === 0 && (compare.ahead_by >= 50 || compareTruncated);
  if (watchedFiles.length === 0 && !possibleDrift) return null;

  let driftWarning: string | undefined;
  if (possibleDrift) {
    const dirCounts = new Map<string, number>();
    for (const f of compare.files) {
      const parts = f.filename.split("/");
      const dir = parts.length >= 2 ? parts.slice(0, 2).join("/") : parts[0] ?? ".";
      dirCounts.set(dir, (dirCounts.get(dir) ?? 0) + 1);
    }
    const topDirs = [...dirCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([d, n]) => `${d} (${n}f)`)
      .join(", ");
    driftWarning = `0 watched files matched across ${compare.ahead_by} commits (${compare.files.length} compare files). Check watch_paths for repo reorgs. Top changed dirs: ${topDirs || "none"}`;
  }

  const totalChangedLines = watchedFiles.reduce((sum, f) => sum + f.changes, 0);
  const rawScore = watchedFiles.length * 3 + Math.min(totalChangedLines / 50, 20) + (compareTruncated ? 5 : 0);

  const commits = compare.commits.slice(-30).map((c) => ({
    sha: c.sha.slice(0, 7),
    subject: (c.commit.message.split("\n")[0] ?? "").trim(),
    ...(c.commit.author?.date ? { date: c.commit.author.date } : {}),
    url: c.html_url,
  }));

  return {
    kind: "code",
    weight: SIGNAL_WEIGHTS.code,
    score: round2(rawScore * SIGNAL_WEIGHTS.code),
    base_sha: baseSha,
    head_sha: headSha,
    compare_url: compare.html_url,
    ahead_by: compare.ahead_by,
    total_commits: compare.total_commits,
    total_files_in_compare: compare.files.length,
    compare_truncated: compareTruncated,
    watched_files: watchedFiles,
    subsystems: groupFilesBySubsystem(watchedFiles),
    commits,
    ...(driftWarning ? { drift_warning: driftWarning } : {}),
  };
}

export function filterReleases(
  releases: readonly GitHubRelease[],
  sinceIso: string | undefined,
): ReleaseSignal[] {
  const sinceMs = sinceIso ? Date.parse(sinceIso) : undefined;
  const kept = releases
    .filter((r) => !r.draft && r.published_at)
    .filter((r) => (sinceMs === undefined ? true : Date.parse(r.published_at!) > sinceMs))
    .slice(0, sinceMs === undefined ? 3 : 10);

  return kept.map((r) => ({
    kind: "release",
    weight: SIGNAL_WEIGHTS.release,
    score: round2((r.prerelease ? 4 : 8) * SIGNAL_WEIGHTS.release),
    tag_name: r.tag_name,
    name: r.name || r.tag_name,
    published_at: r.published_at!,
    url: r.html_url,
    body_excerpt: truncateText(r.body, 800),
  }));
}

export function filterPullRequests(
  prs: readonly GitHubPullRequest[],
  sinceIso: string,
  repo: WatchedRepo,
  defaults: WatchDefaults,
): PullRequestSignal[] {
  const sinceMs = Date.parse(sinceIso);
  const archLabels = new Set(defaults.architecture_labels.map((l) => l.toLowerCase()));
  const bots = new Set(defaults.bot_authors.map((b) => b.toLowerCase()));

  const results: PullRequestSignal[] = [];

  for (const pr of prs) {
    if (pr.draft) continue;
    if (Date.parse(pr.updated_at) <= sinceMs) continue;
    const author = pr.user?.login ?? "unknown";
    if (bots.has(author.toLowerCase())) continue;

    const labels = pr.labels.map((l) => l.name);
    const hasArchLabel = labels.some((l) => archLabels.has(l.toLowerCase()));
    const text = `${pr.title}\n${pr.body ?? ""}`;
    const matchedKeywords = findKeywords(text, repo.keywords);
    const comments = (pr.comments ?? 0) + (pr.review_comments ?? 0);

    if (!hasArchLabel && matchedKeywords.length === 0 && comments < defaults.pr_min_comments) {
      continue;
    }

    const state: PullRequestSignal["state"] = pr.merged_at ? "merged" : pr.state === "open" ? "open" : "closed";
    const rawScore =
      (state === "merged" ? 4 : 2) +
      (hasArchLabel ? 5 : 0) +
      Math.min(matchedKeywords.length * 1.5, 6) +
      Math.min(comments * 0.5, 5);

    results.push({
      kind: "pr",
      weight: SIGNAL_WEIGHTS.pr,
      score: round2(rawScore * SIGNAL_WEIGHTS.pr),
      number: pr.number,
      title: pr.title,
      state,
      updated_at: pr.updated_at,
      author,
      url: pr.html_url,
      labels,
      comments,
      matched_keywords: matchedKeywords,
      body_excerpt: truncateText(pr.body, 500),
    });
  }

  return results.sort((a, b) => b.score - a.score).slice(0, defaults.max_prs_in_prompt);
}

export function filterIssues(
  issues: readonly GitHubIssue[],
  sinceIso: string,
  repo: WatchedRepo,
  defaults: WatchDefaults,
): IssueSignal[] {
  const sinceMs = Date.parse(sinceIso);
  const archLabels = new Set(defaults.architecture_labels.map((l) => l.toLowerCase()));
  const bots = new Set(defaults.bot_authors.map((b) => b.toLowerCase()));

  const results: IssueSignal[] = [];

  for (const issue of issues) {
    if (issue.pull_request) continue;
    if (Date.parse(issue.updated_at) <= sinceMs) continue;
    const author = issue.user?.login ?? "unknown";
    if (bots.has(author.toLowerCase())) continue;

    const labels = issue.labels.map((l) => l.name);
    const hasArchLabel = labels.some((l) => archLabels.has(l.toLowerCase()));
    const text = `${issue.title}\n${issue.body ?? ""}`;
    const matchedKeywords = findKeywords(text, repo.keywords);
    const reactions = issue.reactions?.total_count ?? 0;

    const topicRelevant = matchedKeywords.length > 0 || hasArchLabel;
    const engagementFloor =
      hasArchLabel || issue.comments >= defaults.issue_min_comments || reactions >= defaults.issue_min_reactions;
    if (!topicRelevant || !engagementFloor) continue;

    const rawScore =
      (hasArchLabel ? 5 : 0) +
      Math.min(matchedKeywords.length * 1.5, 6) +
      Math.min(issue.comments * 0.4, 4) +
      Math.min(reactions * 0.4, 4);

    results.push({
      kind: "issue",
      weight: SIGNAL_WEIGHTS.issue,
      score: round2(rawScore * SIGNAL_WEIGHTS.issue),
      number: issue.number,
      title: issue.title,
      updated_at: issue.updated_at,
      author,
      url: issue.html_url,
      labels,
      comments: issue.comments,
      reactions,
      matched_keywords: matchedKeywords,
      body_excerpt: truncateText(issue.body, 400),
    });
  }

  return results.sort((a, b) => b.score - a.score).slice(0, defaults.max_issues_in_prompt);
}

export function computeTotalScore(parts: {
  code: CodeSignal | null;
  releases: readonly ReleaseSignal[];
  prs: readonly PullRequestSignal[];
  issues: readonly IssueSignal[];
}): number {
  const codeScore = parts.code?.score ?? 0;
  const relScore = parts.releases.slice(0, 2).reduce((s, r) => s + r.score, 0);
  const prScore = parts.prs.slice(0, 5).reduce((s, p) => s + p.score, 0);
  const issScore = parts.issues.slice(0, 3).reduce((s, i) => s + i.score, 0);
  return round2(codeScore + relScore + prScore + issScore);
}

export function determineEscalationTier(
  signals: CollectedRepoSignals,
  triage: RepoTriageResult | null,
  defaults: WatchDefaults,
): { tier: EscalationTier; reasons: string[] } {
  const reasons: string[] = [];

  if (signals.total_score >= defaults.tier2_min_score) {
    reasons.push(`score ${signals.total_score} >= tier2_min_score (${defaults.tier2_min_score})`);
  }
  if (signals.code?.compare_truncated) {
    reasons.push(`compare API truncated (${signals.code.total_files_in_compare} files / ${signals.code.total_commits} commits)`);
  }
  const actionable = triage?.items.filter((i) => i.verdict === "revisit" || i.verdict === "new-idea") ?? [];
  if (actionable.length > 0) {
    reasons.push(`triage flagged ${actionable.length} actionable item(s)`);
  }

  if (reasons.length > 0) {
    return { tier: 2, reasons };
  }

  if (signals.total_score >= defaults.tier1_min_score || signals.code !== null) {
    return { tier: 1, reasons: [`score ${signals.total_score} >= tier1_min_score (${defaults.tier1_min_score})`] };
  }

  return { tier: 0, reasons: [`score ${signals.total_score} < tier1_min_score (${defaults.tier1_min_score})`] };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
