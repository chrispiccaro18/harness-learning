// Optional LLM triage pass using Harness Lab's Model seam (realModel or scripted fake).
// Reads existing context from docs/sources.md, watch/memory/<repo>.md, and
// watch/patterns.md so the model can tell whether a change touches an existing
// claim, answers a per-repo open question, or connects to a cross-repo pattern.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { textOf } from "../../kit/anthropic/blocks.ts";
import { MODEL } from "../../kit/anthropic/client.ts";
import type { Model } from "../../kit/anthropic/fakes.ts";
import { cost } from "../../kit/anthropic/usage.ts";
import { truncateText } from "./filter.ts";
import type {
  CollectedRepoSignals,
  RepoTriageResult,
  TriageItem,
  WatchDefaults,
  WatchedRepo,
} from "./types.ts";

const TRIAGE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["summary", "items"],
  properties: {
    summary: { type: "string" },
    items: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "id",
          "kind",
          "verdict",
          "title",
          "reason",
          "related_claim",
          "pattern_tag",
          "suggested_action",
        ],
        properties: {
          id: { type: "string" },
          kind: { type: "string", enum: ["code", "release", "pr", "issue"] },
          verdict: { type: "string", enum: ["revisit", "new-idea", "skip"] },
          title: { type: "string" },
          reason: { type: "string" },
          related_claim: { type: "string" },
          pattern_tag: { type: "string" },
          suggested_action: { type: "string" },
        },
      },
    },
  },
} as const;

const SYSTEM_PROMPT = `You are triaging upstream changes in an external LLM harness repository for Harness Lab.

Harness Lab studies LLM harness mechanics and tradeoffs:
- the agent loop, stop reasons, retries, step limits
- tool schemas, argument repair, output shaping/spilling, code mode, MCP
- context management, prompt caching, cache warming, compaction, memory
- control: permission layers, hooks, sandboxing, untrusted input, crash recovery
- evals, trace grading, ablation, multi-model compatibility, subagent composition

You will receive:
1. Existing Harness Lab notes/claims for this repo (docs/sources.md), per-repo longitudinal memory (watch/memory/<repo>.md), and the cross-repo pattern index (watch/patterns.md).
2. Filtered upstream signals, weighted by importance:
   - code changes (weight 1.0, highest priority)
   - releases (weight 0.9)
   - pull requests (weight 0.4)
   - issues (weight 0.2, lowest priority)

Classify each noteworthy signal into one of three verdicts:
- "revisit": modifies or challenges a mechanism we already documented or a claim in docs/sources.md.
- "new-idea": introduces a genuinely new harness pattern or tradeoff worth reading first-hand.
- "skip": routine refactor, minor bugfix, provider boilerplate, or UI/packaging noise.

If an item matches or extends a cross-repo pattern in watch/patterns.md, put that pattern slug in "pattern_tag" (or propose a short kebab-case slug if it's a strong new cross-repo candidate); otherwise use "".
Be skeptical and selective. Prefer flagging 2-6 high-signal items over listing everything.
Never invent file paths or behavior not present in the input. Use "" for empty optional strings.`;

export function extractSourcesSection(markdown: string, anchor: string, maxChars = 3500): string {
  const lines = markdown.split(/\r?\n/);
  const targetSlug = slugifyHeading(anchor);
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    const m = /^###\s+(.+?)\s*$/.exec(lines[i]!);
    if (m && slugifyHeading(m[1]!) === targetSlug) {
      start = i;
      break;
    }
  }
  if (start === -1) return "";
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^#{2,3}\s+/.test(lines[i]!)) {
      end = i;
      break;
    }
  }
  return truncateText(lines.slice(start, end).join("\n"), maxChars);
}

export function slugifyHeading(heading: string): string {
  return heading
    .toLowerCase()
    .replace(/[`*_~]/g, "")
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .trim()
    .replace(/\s+/g, "-");
}

export function loadRepoBaselineContext(rootDir: string, repo: WatchedRepo): string {
  const parts: string[] = [];
  if (repo.sources_anchor) {
    const sourcesPath = join(rootDir, "docs", "sources.md");
    if (existsSync(sourcesPath)) {
      const section = extractSourcesSection(readFileSync(sourcesPath, "utf8"), repo.sources_anchor, 3500);
      if (section) parts.push(`## Existing docs/sources.md#${repo.sources_anchor}\n${section}`);
    }
  }
  if (repo.memory_file) {
    const memPath = join(rootDir, repo.memory_file);
    if (existsSync(memPath)) {
      const excerpt = truncateText(readFileSync(memPath, "utf8"), 2500);
      if (excerpt) parts.push(`## Per-Repo Memory (${repo.memory_file})\n${excerpt}`);
    }
  }
  if (repo.notes_file) {
    const notesPath = join(rootDir, repo.notes_file);
    if (existsSync(notesPath)) {
      const excerpt = truncateText(readFileSync(notesPath, "utf8"), 2500);
      if (excerpt) parts.push(`## Existing ${repo.notes_file}\n${excerpt}`);
    }
  }
  const patternsPath = join(rootDir, "watch", "patterns.md");
  if (existsSync(patternsPath)) {
    const excerpt = truncateText(readFileSync(patternsPath, "utf8"), 2500);
    if (excerpt) parts.push(`## Cross-Repo Pattern Index (watch/patterns.md)\n${excerpt}`);
  }
  return parts.join("\n\n");
}

export function buildTriageUserPrompt(
  signals: CollectedRepoSignals,
  baselineContext: string,
  defaults: WatchDefaults,
): string {
  const sections: string[] = [];
  sections.push(
    `Repository: ${signals.repo.repo} (branch: ${signals.repo.branch}, range: ${signals.base_sha.slice(0, 7)}..${signals.head_sha.slice(0, 7)}, total_score: ${signals.total_score})`,
  );

  if (baselineContext) {
    sections.push(baselineContext);
  }

  if (signals.code) {
    const subLines = signals.code.subsystems.map(
      (s) => `- ${s.name}: ${s.files_count} files (+${s.additions}/-${s.deletions})`,
    );
    const files = signals.code.watched_files.slice(0, defaults.max_code_files_in_prompt);
    const fileLines = files.map((f) => {
      const header = `- [code:${f.filename}] [${f.subsystem}] (${f.status}, +${f.additions}/-${f.deletions})`;
      return f.patch_excerpt ? `${header}\n\`\`\`diff\n${f.patch_excerpt}\n\`\`\`` : header;
    });
    const commitLines = signals.code.commits.slice(-15).map((c) => `- ${c.sha}: ${c.subject}`);
    sections.push(
      `## Code Changes (weight 1.0, ${signals.code.ahead_by} commits, ${signals.code.watched_files.length} watched files${signals.code.compare_truncated ? ", COMPARE TRUNCATED" : ""})\n` +
        `### Subsystems touched\n${subLines.join("\n")}\n\n` +
        `### Recent commits\n${commitLines.join("\n")}\n\n` +
        `### Watched file diffs\n${fileLines.join("\n\n")}`,
    );
  }

  if (signals.releases.length > 0) {
    const relLines = signals.releases.map(
      (r) => `- [release:${r.tag_name}] ${r.name} (${r.published_at.slice(0, 10)})\n${r.body_excerpt}`,
    );
    sections.push(`## Releases (weight 0.9)\n${relLines.join("\n\n")}`);
  }

  if (signals.prs.length > 0) {
    const prLines = signals.prs.map(
      (pr) =>
        `- [pr:#${pr.number}] (${pr.state}, comments=${pr.comments}, kw=${pr.matched_keywords.join(",")}) ${pr.title}\n${pr.body_excerpt}`,
    );
    sections.push(`## Pull Requests (weight 0.4)\n${prLines.join("\n\n")}`);
  }

  if (signals.issues.length > 0) {
    const issLines = signals.issues.map(
      (iss) =>
        `- [issue:#${iss.number}] (comments=${iss.comments}, reactions=${iss.reactions}, kw=${iss.matched_keywords.join(",")}) ${iss.title}\n${iss.body_excerpt}`,
    );
    sections.push(`## Issues (weight 0.2)\n${issLines.join("\n\n")}`);
  }

  return sections.join("\n\n");
}

export function hasAnySignal(signals: CollectedRepoSignals): boolean {
  return Boolean(
    signals.code || signals.releases.length > 0 || signals.prs.length > 0 || signals.issues.length > 0,
  );
}

export async function triageRepoSignals(opts: {
  model: Model;
  modelName?: string;
  signals: CollectedRepoSignals;
  baselineContext: string;
  defaults: WatchDefaults;
}): Promise<RepoTriageResult> {
  const modelName = opts.modelName ?? MODEL;
  const prompt = buildTriageUserPrompt(opts.signals, opts.baselineContext, opts.defaults);

  const response = await opts.model({
    model: modelName,
    max_tokens: 2048,
    system: SYSTEM_PROMPT,
    messages: [{ role: "user", content: prompt }],
    output_config: {
      format: {
        type: "json_schema",
        schema: TRIAGE_SCHEMA as unknown as Record<string, unknown>,
      },
    },
  });

  const raw = textOf(response);
  const parsed = JSON.parse(raw) as { summary: string; items: TriageItem[] };
  const items: TriageItem[] = parsed.items.map((item) => ({
    id: item.id,
    kind: item.kind,
    verdict: item.verdict,
    title: item.title,
    reason: item.reason,
    ...(item.related_claim ? { related_claim: item.related_claim } : {}),
    ...(item.pattern_tag ? { pattern_tag: item.pattern_tag } : {}),
    ...(item.suggested_action ? { suggested_action: item.suggested_action } : {}),
  }));

  return {
    summary: parsed.summary,
    items,
    input_tokens: response.usage.input_tokens,
    output_tokens: response.usage.output_tokens,
    cost_usd: cost(response.usage, response.model) ?? 0,
  };
}
