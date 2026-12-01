// Render collected signals, escalation tier, and optional LLM triage into an
// LLM-readable Markdown digest (YAML frontmatter + subsystem-grouped bullets)
// plus a structured JSON sidecar.

import type { RepoDigest, TriageItem } from "./types.ts";

export function renderDigest(
  digests: readonly RepoDigest[],
  opts: { generatedAt: string; advanced: boolean },
): string {
  const lines: string[] = [];

  // ── YAML frontmatter for fast machine/LLM parsing ─────────────────────────
  lines.push("---");
  lines.push(`kind: repo-watch-digest`);
  lines.push(`generated_at: ${opts.generatedAt}`);
  lines.push(`cursors_advanced: ${opts.advanced}`);
  lines.push("repos:");
  for (const d of digests) {
    const s = d.signals;
    lines.push(`  - name: ${s.repo.name}`);
    lines.push(`    repo: ${s.repo.repo}`);
    lines.push(`    branch: ${s.repo.branch}`);
    lines.push(`    range: ${s.base_sha.slice(0, 7)}..${s.head_sha.slice(0, 7)}`);
    lines.push(`    escalation_tier: ${d.escalation_tier}`);
    lines.push(`    total_score: ${s.total_score}`);
    lines.push(`    watched_files: ${s.code?.watched_files.length ?? 0}`);
    lines.push(`    compare_truncated: ${Boolean(s.code?.compare_truncated)}`);
    if (d.dossier_path) lines.push(`    dossier: ${d.dossier_path}`);
    if (d.handoff_path) lines.push(`    handoff: ${d.handoff_path}`);
  }
  lines.push("---");
  lines.push("");
  lines.push(`# External Repo Watch Digest (${opts.generatedAt.slice(0, 10)})`);
  lines.push("");

  for (const d of digests) {
    const s = d.signals;
    lines.push(`## ${s.repo.name} (\`${s.repo.repo}\` · Tier ${d.escalation_tier} · score ${s.total_score})`);
    lines.push("");
    lines.push(`- range: \`${s.base_sha.slice(0, 7)}..${s.head_sha.slice(0, 7)}\` on \`${s.repo.branch}\`` + (s.code ? ` ([compare](${s.code.compare_url}))` : ""));
    lines.push(`- escalation: Tier ${d.escalation_tier} (${d.escalation_reasons.join("; ")})`);
    if (d.dossier_path) {
      lines.push(`- deep_dossier: \`${d.dossier_path}\` (json: \`${d.dossier_json_path}\`)`);
    }
    if (d.handoff_path) {
      lines.push(`- agent_handoff: \`${d.handoff_path}\` (json: \`${d.handoff_json_path}\`)`);
    }
    if (s.repo.sources_anchor) lines.push(`- baseline: \`docs/sources.md#${s.repo.sources_anchor}\``);
    if (s.repo.memory_file) lines.push(`- memory: \`${s.repo.memory_file}\``);
    lines.push(
      `- triage: ${d.triage ? formatTriageCounts(d.triage.items, d.triage.cost_usd) : d.triage_skipped_reason ?? "skipped"}`,
    );
    lines.push("");

    if (d.escalation_tier === 0) {
      lines.push("_Tier 0 (quiet): below threshold, skipped._");
      lines.push("");
      continue;
    }

    // ── Triage callouts first ───────────────────────────────────────────────
    if (d.triage) {
      lines.push("### Triage");
      lines.push(d.triage.summary);
      lines.push("");
      const actionable = d.triage.items.filter((i) => i.verdict !== "skip");
      if (actionable.length > 0) {
        for (const item of actionable) {
          const extras = [
            item.related_claim ? `claim="${item.related_claim}"` : "",
            item.pattern_tag ? `pattern="${item.pattern_tag}"` : "",
            item.suggested_action ? `next="${item.suggested_action}"` : "",
          ]
            .filter(Boolean)
            .join(" · ");
          lines.push(
            `- **[${item.verdict}]** \`${item.id}\` (${item.kind}): ${item.title} — ${item.reason}${extras ? ` (${extras})` : ""}`,
          );
        }
        lines.push("");
      }
    }

    // ── Code changes grouped by subsystem ───────────────────────────────────
    if (s.code) {
      lines.push(
        `### Code Changes (weight=${s.code.weight}, score=${s.code.score}, commits=${s.code.ahead_by}, watched_files=${s.code.watched_files.length}${s.code.compare_truncated ? ", TRUNCATED_AT_300" : ""})`,
      );
      lines.push("");
      if (s.code.drift_warning) {
        lines.push(`> [!WARNING]`);
        lines.push(`> **Possible \`watch_paths\` drift:** ${s.code.drift_warning}`);
        lines.push("");
      }
      for (const sub of s.code.subsystems) {
        const top = sub.top_files
          .slice(0, 3)
          .map((f) => `\`${f.filename.split("/").pop()}\` (+${f.additions}/-${f.deletions})`)
          .join(", ");
        lines.push(`- **${sub.name}** (${sub.files_count}f, +${sub.additions}/-${sub.deletions}): ${top}`);
      }
      lines.push("");
      if (s.code.commits.length > 0) {
        lines.push("Recent commits:");
        for (const c of s.code.commits.slice(-12)) {
          lines.push(`- \`${c.sha}\` ${c.subject}`);
        }
        lines.push("");
      }
    }

    // ── Releases ────────────────────────────────────────────────────────────
    if (s.releases.length > 0) {
      lines.push(`### Releases (weight=0.9)`);
      for (const r of s.releases) {
        lines.push(`- \`${r.tag_name}\` (${r.published_at.slice(0, 10)}, score=${r.score}): ${r.url}`);
      }
      lines.push("");
    }

    // ── PRs ─────────────────────────────────────────────────────────────────
    if (s.prs.length > 0) {
      lines.push(`### Pull Requests (weight=0.4)`);
      for (const pr of s.prs) {
        const kw = pr.matched_keywords.length ? ` kw=[${pr.matched_keywords.slice(0, 4).join(",")}]` : "";
        lines.push(
          `- #${pr.number} [${pr.state}, score=${pr.score}, comments=${pr.comments}${kw}]: ${pr.title} (${pr.url})`,
        );
      }
      lines.push("");
    }

    // ── Issues ──────────────────────────────────────────────────────────────
    if (s.issues.length > 0) {
      lines.push(`### Issues (weight=0.2)`);
      for (const iss of s.issues) {
        const kw = iss.matched_keywords.length ? ` kw=[${iss.matched_keywords.slice(0, 4).join(",")}]` : "";
        lines.push(
          `- #${iss.number} [score=${iss.score}, comments=${iss.comments}, reactions=${iss.reactions}${kw}]: ${iss.title} (${iss.url})`,
        );
      }
      lines.push("");
    }
  }

  return lines.join("\n");
}

export function buildDigestJson(
  digests: readonly RepoDigest[],
  opts: { generatedAt: string; advanced: boolean },
): Record<string, unknown> {
  return {
    kind: "repo-watch-digest",
    generated_at: opts.generatedAt,
    cursors_advanced: opts.advanced,
    repos: digests.map((d) => ({
      name: d.signals.repo.name,
      repo: d.signals.repo.repo,
      branch: d.signals.repo.branch,
      base_sha: d.signals.base_sha,
      head_sha: d.signals.head_sha,
      escalation_tier: d.escalation_tier,
      escalation_reasons: d.escalation_reasons,
      total_score: d.signals.total_score,
      dossier_path: d.dossier_path ?? null,
      dossier_json_path: d.dossier_json_path ?? null,
      handoff_path: d.handoff_path ?? null,
      handoff_json_path: d.handoff_json_path ?? null,
      sources_anchor: d.signals.repo.sources_anchor ?? null,
      memory_file: d.signals.repo.memory_file ?? null,
      subsystems: d.signals.code?.subsystems ?? [],
      compare_truncated: d.signals.code?.compare_truncated ?? false,
      commits_ahead: d.signals.code?.ahead_by ?? 0,
      releases: d.signals.releases,
      prs: d.signals.prs,
      issues: d.signals.issues,
      triage: d.triage,
      triage_skipped_reason: d.triage_skipped_reason ?? null,
    })),
  };
}

function formatTriageCounts(items: readonly TriageItem[], costUsd: number): string {
  const revisit = items.filter((i) => i.verdict === "revisit").length;
  const newIdea = items.filter((i) => i.verdict === "new-idea").length;
  const skip = items.filter((i) => i.verdict === "skip").length;
  return `${revisit} revisit, ${newIdea} new-idea, ${skip} skip ($${costUsd.toFixed(4)})`;
}
