// Shared data shapes for the external-repo monitoring pipeline.

export interface WatchDefaults {
  pr_lookback_days: number;
  issue_lookback_days: number;
  pr_min_comments: number;
  issue_min_comments: number;
  issue_min_reactions: number;
  architecture_labels: string[];
  bot_authors: string[];
  max_code_files_in_prompt: number;
  max_patch_chars_per_file: number;
  max_prs_in_prompt: number;
  max_issues_in_prompt: number;
  tier1_min_score: number;
  tier2_min_score: number;
  max_top_prs_for_dossier: number;
}

export interface WatchedRepo {
  name: string;
  repo: string; // "owner/name"
  branch: string;
  tier: "core" | "watch";
  seed_sha: string;
  sources_anchor?: string;
  notes_file?: string;
  memory_file?: string;
  subsystems?: Record<string, string[]>;
  watch_paths: string[];
  ignore_paths?: string[];
  keywords: string[];
}

export interface Watchlist {
  defaults: WatchDefaults;
  repos: WatchedRepo[];
}

export interface RepoCursor {
  last_commit_sha: string;
  last_pr_checked_at?: string;
  last_issue_checked_at?: string;
  last_release_published_at?: string;
  last_run_at?: string;
}

export interface WatchState {
  repos: Record<string, RepoCursor>;
}

// ── GitHub API payloads (minimal subsets we actually read) ──────────────────

export interface GitHubCommitFile {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  changes: number;
  patch?: string;
}

export interface GitHubCompareCommit {
  sha: string;
  commit: {
    message: string;
    author?: { date?: string; name?: string };
  };
  html_url: string;
}

export interface GitHubCompareResult {
  status: string;
  ahead_by: number;
  behind_by: number;
  total_commits: number;
  html_url: string;
  commits: GitHubCompareCommit[];
  files: GitHubCommitFile[];
}

export interface GitHubRelease {
  id: number;
  tag_name: string;
  name: string | null;
  body: string | null;
  draft: boolean;
  prerelease: boolean;
  published_at: string | null;
  html_url: string;
}

export interface GitHubPullRequest {
  number: number;
  title: string;
  body: string | null;
  state: string;
  merged_at: string | null;
  updated_at: string;
  html_url: string;
  user: { login: string } | null;
  labels: { name: string }[];
  comments?: number;
  review_comments?: number;
  draft?: boolean;
}

export interface GitHubIssue {
  number: number;
  title: string;
  body: string | null;
  state: string;
  updated_at: string;
  html_url: string;
  user: { login: string } | null;
  labels: { name: string }[];
  comments: number;
  reactions?: { total_count?: number };
  pull_request?: unknown;
}

// ── Filtered & weighted signals ─────────────────────────────────────────────

export type SignalKind = "code" | "release" | "pr" | "issue";
export type EscalationTier = 0 | 1 | 2;

export interface FilteredCodeFile {
  filename: string;
  subsystem: string;
  status: string;
  additions: number;
  deletions: number;
  changes: number;
  patch_excerpt?: string;
}

export interface SubsystemSummary {
  name: string;
  files_count: number;
  additions: number;
  deletions: number;
  changes: number;
  top_files: { filename: string; status: string; additions: number; deletions: number }[];
}

export interface FilteredCommit {
  sha: string;
  subject: string;
  date?: string;
  url: string;
}

export interface CodeSignal {
  kind: "code";
  weight: number;
  score: number;
  base_sha: string;
  head_sha: string;
  compare_url: string;
  ahead_by: number;
  total_commits: number;
  total_files_in_compare: number;
  compare_truncated: boolean;
  watched_files: FilteredCodeFile[];
  subsystems: SubsystemSummary[];
  commits: FilteredCommit[];
  drift_warning?: string;
}

export interface ReleaseSignal {
  kind: "release";
  weight: number;
  score: number;
  tag_name: string;
  name: string;
  published_at: string;
  url: string;
  body_excerpt: string;
}

export interface PullRequestSignal {
  kind: "pr";
  weight: number;
  score: number;
  number: number;
  title: string;
  state: "merged" | "open" | "closed";
  updated_at: string;
  author: string;
  url: string;
  labels: string[];
  comments: number;
  matched_keywords: string[];
  body_excerpt: string;
}

export interface IssueSignal {
  kind: "issue";
  weight: number;
  score: number;
  number: number;
  title: string;
  updated_at: string;
  author: string;
  url: string;
  labels: string[];
  comments: number;
  reactions: number;
  matched_keywords: string[];
  body_excerpt: string;
}

export interface CollectedRepoSignals {
  repo: WatchedRepo;
  base_sha: string;
  head_sha: string;
  checked_at: string;
  total_score: number;
  code: CodeSignal | null;
  releases: ReleaseSignal[];
  prs: PullRequestSignal[];
  issues: IssueSignal[];
}

// ── Tier-2 Deep Dossier ─────────────────────────────────────────────────────

export interface GitCommitWithFiles {
  sha: string;
  date: string;
  subject: string;
  files: { filename: string; subsystem: string; additions: number; deletions: number }[];
}

export interface EnrichedPullRequest {
  number: number;
  title: string;
  state: "merged" | "open" | "closed";
  url: string;
  score: number;
  watched_files: {
    filename: string;
    subsystem: string;
    additions: number;
    deletions: number;
    patch_excerpt?: string;
  }[];
  total_files: number;
}

export interface Tier2Dossier {
  repo: string;
  name: string;
  branch: string;
  base_sha: string;
  head_sha: string;
  generated_at: string;
  triggers: string[];
  mirror_path?: string;
  untruncated_commits: GitCommitWithFiles[];
  subsystems: SubsystemSummary[];
  enriched_prs: EnrichedPullRequest[];
  sources_anchor?: string;
  memory_file?: string;
  handoff_prompt: string;
}

// ── LLM triage output ───────────────────────────────────────────────────────

export type TriageVerdictKind = "revisit" | "new-idea" | "skip";

export interface TriageItem {
  id: string;
  kind: SignalKind;
  verdict: TriageVerdictKind;
  title: string;
  reason: string;
  related_claim?: string;
  pattern_tag?: string;
  suggested_action?: string;
}

export interface RepoTriageResult {
  summary: string;
  items: TriageItem[];
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
}

export interface RepoDigest {
  signals: CollectedRepoSignals;
  escalation_tier: EscalationTier;
  escalation_reasons: string[];
  triage: RepoTriageResult | null;
  triage_skipped_reason?: string;
  dossier_path?: string;
  dossier_json_path?: string;
  handoff_path?: string;
  handoff_json_path?: string;
}

export interface HandoffFinding {
  id: string;
  kind: SignalKind;
  verdict: "revisit" | "new-idea";
  title: string;
  reason: string;
  related_claim?: string;
  pattern_tag?: string;
  suggested_action?: string;
  subsystems: string[];
  touched_files: string[];
  patch?: string;
  integration_target: {
    lesson_or_template: string;
    fork_command: string;
    test_guidance: string;
  };
}

export interface AgentHandoffPacket {
  kind: "agent-handoff-packet";
  repo: string;
  name: string;
  branch: string;
  base_sha: string;
  head_sha: string;
  generated_at: string;
  sources_anchor?: string;
  memory_file?: string;
  dossier_path?: string;
  mirror_path?: string;
  triage_summary: string;
  findings: HandoffFinding[];
}

// ── Persistent longitudinal history (watch/history.jsonl) ───────────────────

export interface WatchHistoryEntry {
  date: string;
  repo: string;
  name: string;
  branch: string;
  base_sha: string;
  head_sha: string;
  tier: EscalationTier;
  total_score: number;
  commits_ahead: number;
  watched_files: number;
  subsystems: string[];
  top_prs: number[];
  top_issues: number[];
  triage_revisit: number;
  triage_new_idea: number;
  pattern_tags: string[];
}
