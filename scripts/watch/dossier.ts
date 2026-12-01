// Tier-2 Deep Dossier builder: runs automatically when a repo crosses the
// escalation threshold, hits GitHub's 300-file compare cap, or has actionable
// triage verdicts. Produces a self-contained LLM-readable dossier (.md + .json).

import { classifySubsystem, groupFilesBySubsystem, isWatchedPath, truncateText } from "./filter.ts";
import type { GitMirrorClient } from "./git-mirror.ts";
import type { GitHubClient } from "./github.ts";
import type {
  CollectedRepoSignals,
  EnrichedPullRequest,
  GitCommitWithFiles,
  SubsystemSummary,
  Tier2Dossier,
  WatchDefaults,
} from "./types.ts";

export function buildTier2Dossier(opts: {
  signals: CollectedRepoSignals;
  triggers: string[];
  gh: GitHubClient;
  gitMirror?: GitMirrorClient;
  defaults: WatchDefaults;
}): Tier2Dossier {
  const { signals, triggers, gh, gitMirror, defaults } = opts;
  const repo = signals.repo;

  // 1. Untruncated commit-to-file log via local blobless bare mirror
  let mirrorPath: string | undefined;
  let commits: GitCommitWithFiles[] = [];
  if (gitMirror && signals.base_sha !== signals.head_sha && !signals.head_sha.startsWith(signals.base_sha)) {
    const res = gitMirror.getWatchedCommitLog(repo, signals.base_sha, signals.head_sha);
    mirrorPath = res.mirrorPath;
    commits = res.commits;
  }

  // 2. Recompute subsystem summary from untruncated commit log if available, else from compare
  let subsystems: SubsystemSummary[];
  if (commits.length > 0) {
    // Aggregate per-file totals across commits
    const fileMap = new Map<string, { filename: string; subsystem: string; additions: number; deletions: number }>();
    for (const c of commits) {
      for (const f of c.files) {
        const prev = fileMap.get(f.filename) ?? {
          filename: f.filename,
          subsystem: f.subsystem,
          additions: 0,
          deletions: 0,
        };
        prev.additions += f.additions;
        prev.deletions += f.deletions;
        fileMap.set(f.filename, prev);
      }
    }
    subsystems = groupFilesBySubsystem([...fileMap.values()]);
  } else {
    subsystems = signals.code?.subsystems ?? [];
  }

  // 3. Enrich top N PRs with their watched changed files
  const enrichedPrs: EnrichedPullRequest[] = signals.prs
    .slice(0, defaults.max_top_prs_for_dossier)
    .map((pr) => {
      const files = gh.listPullRequestFiles(repo.repo, pr.number);
      const watched = files
        .filter((f) => isWatchedPath(f.filename, repo))
        .map((f) => ({
          filename: f.filename,
          subsystem: classifySubsystem(f.filename, repo),
          additions: f.additions,
          deletions: f.deletions,
          ...(f.patch ? { patch_excerpt: truncateText(f.patch, defaults.max_patch_chars_per_file) } : {}),
        }));
      return {
        number: pr.number,
        title: pr.title,
        state: pr.state,
        url: pr.url,
        score: pr.score,
        watched_files: watched,
        total_files: files.length,
      };
    });

  const handoffPrompt = buildHandoffPrompt({
    repo: repo.repo,
    name: repo.name,
    branch: repo.branch,
    baseSha: signals.base_sha,
    headSha: signals.head_sha,
    subsystems,
    sourcesAnchor: repo.sources_anchor,
    memoryFile: repo.memory_file,
    mirrorPath,
  });

  return {
    repo: repo.repo,
    name: repo.name,
    branch: repo.branch,
    base_sha: signals.base_sha,
    head_sha: signals.head_sha,
    generated_at: signals.checked_at,
    triggers,
    ...(mirrorPath ? { mirror_path: mirrorPath } : {}),
    untruncated_commits: commits,
    subsystems,
    enriched_prs: enrichedPrs,
    ...(repo.sources_anchor ? { sources_anchor: repo.sources_anchor } : {}),
    ...(repo.memory_file ? { memory_file: repo.memory_file } : {}),
    handoff_prompt: handoffPrompt,
  };
}

function buildHandoffPrompt(opts: {
  repo: string;
  name: string;
  branch: string;
  baseSha: string;
  headSha: string;
  subsystems: SubsystemSummary[];
  sourcesAnchor?: string;
  memoryFile?: string;
  mirrorPath?: string;
}): string {
  const touched = opts.subsystems.map((s) => `${s.name} (${s.files_count}f, +${s.additions}/-${s.deletions})`).join(", ");
  const lines = [
    `Review upstream harness changes in ${opts.repo} (${opts.branch}) from ${opts.baseSha.slice(0, 7)} to ${opts.headSha.slice(0, 7)}.`,
    `Touched harness subsystems: ${touched || "none"}.`,
    `Follow the ingest-source workflow: read the changed files first-hand at ${opts.headSha.slice(0, 7)} (do not rely on commit titles alone).`,
  ];
  if (opts.sourcesAnchor) {
    lines.push(`Compare against existing claims in docs/sources.md#${opts.sourcesAnchor}.`);
  }
  if (opts.memoryFile) {
    lines.push(`Update ${opts.memoryFile} (Evolution Log, Filter & Signal Lessons, Open Questions) and watch/patterns.md if a cross-repo pattern shifted.`);
  }
  if (opts.mirrorPath) {
    lines.push(`Local bare mirror available at ${opts.mirrorPath} (or shallow-clone into /tmp/review-${opts.name}).`);
  }
  return lines.join("\n");
}

export function renderDossierMarkdown(dossier: Tier2Dossier): string {
  const lines: string[] = [];
  lines.push("---");
  lines.push(`kind: tier2-dossier`);
  lines.push(`repo: ${dossier.repo}`);
  lines.push(`name: ${dossier.name}`);
  lines.push(`branch: ${dossier.branch}`);
  lines.push(`base_sha: ${dossier.base_sha}`);
  lines.push(`head_sha: ${dossier.head_sha}`);
  lines.push(`generated_at: ${dossier.generated_at}`);
  lines.push(`untruncated_commits: ${dossier.untruncated_commits.length}`);
  lines.push(`subsystems_touched: [${dossier.subsystems.map((s) => s.name).join(", ")}]`);
  if (dossier.sources_anchor) lines.push(`sources_anchor: docs/sources.md#${dossier.sources_anchor}`);
  if (dossier.memory_file) lines.push(`memory_file: ${dossier.memory_file}`);
  lines.push("---");
  lines.push("");
  lines.push(`# Tier-2 Deep Dossier: \`${dossier.repo}\` (\`${dossier.base_sha.slice(0, 7)}..${dossier.head_sha.slice(0, 7)}\`)`);
  lines.push("");
  lines.push("## Escalation Triggers");
  for (const t of dossier.triggers) lines.push(`- ${t}`);
  lines.push("");

  lines.push("## Subsystem Map (Untruncated)");
  lines.push("");
  if (dossier.subsystems.length === 0) {
    lines.push("_No watched subsystem files changed._");
  } else {
    for (const sub of dossier.subsystems) {
      lines.push(`### \`${sub.name}\` (${sub.files_count} files, +${sub.additions}/-${sub.deletions})`);
      for (const f of sub.top_files) {
        lines.push(`- \`${f.filename}\` (+${f.additions}/-${f.deletions})`);
      }
      // Show commits that touched this subsystem
      const subCommits = dossier.untruncated_commits.filter((c) => c.files.some((f) => f.subsystem === sub.name));
      if (subCommits.length > 0) {
        lines.push(`- commits (${subCommits.length}):`);
        for (const c of subCommits.slice(0, 10)) {
          const touchedNames = c.files
            .filter((f) => f.subsystem === sub.name)
            .map((f) => f.filename.split("/").pop())
            .slice(0, 4)
            .join(", ");
          lines.push(`  - \`${c.sha}\` (${c.date.slice(0, 10)}): ${c.subject} [${touchedNames}]`);
        }
        if (subCommits.length > 10) {
          lines.push(`  - _…and ${subCommits.length - 10} more commits in \`${sub.name}\`_`);
        }
      }
      lines.push("");
    }
  }

  if (dossier.enriched_prs.length > 0) {
    lines.push("## Top Pull Requests (With Watched Files)");
    lines.push("");
    for (const pr of dossier.enriched_prs) {
      const subNames = [...new Set(pr.watched_files.map((f) => f.subsystem))];
      lines.push(
        `- **#${pr.number}** [${pr.state}, score=${pr.score}, watched=${pr.watched_files.length}/${pr.total_files}${subNames.length ? `, subsystems=${subNames.join(",")}` : ""}]: ${pr.title} (${pr.url})`,
      );
      for (const f of pr.watched_files.slice(0, 8)) {
        lines.push(`  - \`${f.filename}\` [${f.subsystem}] (+${f.additions}/-${f.deletions})`);
      }
    }
    lines.push("");
  }

  lines.push("## Agent Handoff Prompt");
  lines.push("");
  lines.push("```text");
  lines.push(dossier.handoff_prompt);
  lines.push("```");
  lines.push("");

  return lines.join("\n");
}
