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
  Tier2Dossier,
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
- "revisit": a BEHAVIORAL change that modifies or challenges a harness mechanism we already documented or a claim in docs/sources.md. Do NOT mark pure field renames, internal refactors without behavioral change, or auth/login/billing provider PRs as "revisit".
- "new-idea": introduces a genuinely new harness pattern or tradeoff worth reading first-hand.
- "skip": routine refactor, field rename, minor bugfix, auth/provider boilerplate, or UI/packaging noise.

Rules:
- Copy the exact bracketed ID from the input into "id" (e.g. "commit:5b287da", "code:packages/ai/src/loop.ts", "pr:#67450", "issue:#67349", "release:v2.4.3"). Never invent freeform slug IDs.
- For "pattern_tag": ONLY reuse an existing slug from watch/patterns.md when the EXACT mechanism matches (do NOT force-fit shell command-arg passing into "tool-output-file-spill", or model routing/cache-TTL into "background-pre-compaction"). If it is a distinct recurring mechanism, propose a short kebab-case slug (e.g. "mcp-failure-bounding", "cache-aware-model-routing"); otherwise use "".
- Return at most 8 items total (prefer 3-6 high-signal items; omit obvious skips rather than listing every file/PR). Keep each reason to 1-2 concise sentences.
- Your "summary" must only call out items that appear in "items" (no extra PRs or unrelated changes in the summary).
- Never invent file paths or behavior not present in the input. Use "" for empty optional strings.`;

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

/**
 * Compress watch/patterns.md into a compact `- \`slug\`: <mechanism>` index so
 * all tracked cross-repo patterns stay visible to triage without hitting truncation.
 */
export function summarizePatternsIndex(markdown: string): string {
  const lines = markdown.split(/\r?\n/);
  const entries: string[] = [];
  let currentSlug: string | null = null;
  let currentMechanism: string | null = null;

  const flush = () => {
    if (currentSlug) {
      entries.push(`- \`${currentSlug}\`: ${currentMechanism ?? "(see watch/patterns.md)"}`);
    }
    currentSlug = null;
    currentMechanism = null;
  };

  for (const line of lines) {
    const heading = /^###\s+`?([a-z0-9-]+)`?\s*$/i.exec(line.trim());
    if (heading) {
      flush();
      currentSlug = heading[1]!;
      continue;
    }
    if (currentSlug && !currentMechanism) {
      const mech = /^-\s+\*\*Mechanism:\*\*\s+(.+)$/.exec(line.trim());
      if (mech) currentMechanism = mech[1]!.trim();
    }
  }
  flush();
  return entries.join("\n");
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
    const raw = readFileSync(patternsPath, "utf8");
    const index = summarizePatternsIndex(raw) || truncateText(raw, 2500);
    if (index) parts.push(`## Cross-Repo Pattern Index (watch/patterns.md)\n${index}`);
  }
  return parts.join("\n\n");
}

function collectCurrentInputIds(signals: CollectedRepoSignals, dossier?: Tier2Dossier): Set<string> {
  const ids = new Set<string>();
  for (const c of dossier?.untruncated_commits ?? []) ids.add(`commit:${c.sha}`);
  for (const c of signals.code?.commits ?? []) ids.add(`commit:${c.sha}`);
  for (const f of signals.code?.watched_files ?? []) ids.add(`code:${f.filename}`);
  for (const r of signals.releases) ids.add(`release:${r.tag_name}`);
  for (const p of signals.prs) ids.add(`pr:#${p.number}`);
  for (const i of signals.issues) ids.add(`issue:#${i.number}`);
  return ids;
}

export function buildTriageUserPrompt(
  signals: CollectedRepoSignals,
  baselineContext: string,
  defaults: WatchDefaults,
  dossier?: Tier2Dossier,
  settledIds?: ReadonlySet<string>,
): string {
  const sections: string[] = [];
  sections.push(
    `Repository: ${signals.repo.repo} (branch: ${signals.repo.branch}, range: ${signals.base_sha.slice(0, 7)}..${signals.head_sha.slice(0, 7)}, total_score: ${signals.total_score})`,
  );

  // Only pass settled IDs that actually appear in this run's input (keeps prompt O(current diff), not O(all time)).
  if (settledIds && settledIds.size > 0) {
    const currentIds = collectCurrentInputIds(signals, dossier);
    const relevantSettled = [...settledIds].filter((id) => currentIds.has(id));
    if (relevantSettled.length > 0) {
      sections.push(
        `## Already Settled Finding IDs in This Range (DO NOT flag these again; skip them)\n${relevantSettled.join(", ")}`,
      );
    }
  }

  if (baselineContext) {
    sections.push(baselineContext);
  }

  if (dossier && dossier.untruncated_commits.length > 0) {
    const subLines = dossier.subsystems.map(
      (s) => `- ${s.name}: ${s.files_count} files (+${s.additions}/-${s.deletions})`,
    );
    const commitLines = dossier.untruncated_commits.slice(0, 50).map((c) => {
      const subs = [...new Set(c.files.map((f) => f.subsystem))].join(",");
      const names = c.files.map((f) => f.filename).slice(0, 4).join(", ");
      const lines = c.files.reduce((sum, f) => sum + f.additions + f.deletions, 0);
      return `- [commit:${c.sha}] [${subs}] (+-${lines} lines) ${c.subject} — files: ${names}`;
    });
    sections.push(
      `## Untruncated Code Changes via Local Git Mirror (weight 1.0, ${dossier.untruncated_commits.length} watched commits across ${dossier.subsystems.length} subsystems)\n` +
        `### Subsystems touched\n${subLines.join("\n")}\n\n` +
        `### Watched commits (commit -> files)\n${commitLines.join("\n")}`,
    );
  }

  if (signals.code) {
    const files = signals.code.watched_files.slice(0, defaults.max_code_files_in_prompt);
    const fileLines = files.map((f) => {
      const header = `- [code:${f.filename}] [${f.subsystem}] (${f.status}, +${f.additions}/-${f.deletions})`;
      return f.patch_excerpt ? `${header}\n\`\`\`diff\n${f.patch_excerpt}\n\`\`\`` : header;
    });
    if (dossier && dossier.untruncated_commits.length > 0) {
      sections.push(`## Sample File Diffs from Compare API (partial)\n${fileLines.slice(0, 12).join("\n\n")}`);
    } else {
      const subLines = signals.code.subsystems.map(
        (s) => `- ${s.name}: ${s.files_count} files (+${s.additions}/-${s.deletions})`,
      );
      const commitLines = signals.code.commits.slice(-15).map((c) => `- [commit:${c.sha}] ${c.subject}`);
      sections.push(
        `## Code Changes (weight 1.0, ${signals.code.ahead_by} commits, ${signals.code.watched_files.length} watched files${signals.code.compare_truncated ? ", COMPARE TRUNCATED" : ""})\n` +
          `### Subsystems touched\n${subLines.join("\n")}\n\n` +
          `### Recent commits\n${commitLines.join("\n")}\n\n` +
          `### Watched file diffs\n${fileLines.join("\n\n")}`,
      );
    }
  }

  if (signals.releases.length > 0) {
    const relLines = signals.releases.map(
      (r) => `- [release:${r.tag_name}] ${r.name} (${r.published_at.slice(0, 10)})\n${r.body_excerpt}`,
    );
    sections.push(`## Releases (weight 0.9)\n${relLines.join("\n\n")}`);
  }

  if (signals.prs.length > 0) {
    const enrichedByNum = new Map((dossier?.enriched_prs ?? []).map((p) => [p.number, p]));
    const prLines = signals.prs.map((pr) => {
      const enriched = enrichedByNum.get(pr.number);
      const fileInfo = enriched
        ? `, watched_files=${enriched.watched_files.length}/${enriched.total_files}${
            enriched.watched_files.length
              ? ` [${[...new Set(enriched.watched_files.map((f) => f.subsystem))].join(",")}]`
              : ""
          }`
        : "";
      return `- [pr:#${pr.number}] (${pr.state}, comments=${pr.comments}, kw=${pr.matched_keywords.join(",")}${fileInfo}) ${pr.title}\n${pr.body_excerpt}`;
    });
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

/** Extract a JSON object from raw model text (handles markdown code fences for local models without strict json_schema). */
export function extractJsonObject(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) return trimmed;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenced) return fenced[1]!.trim();
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start !== -1 && end > start) return trimmed.slice(start, end + 1);
  return trimmed;
}

const JSON_FALLBACK_SUFFIX = `\n\nRespond with ONLY a single raw JSON object (no markdown fences or commentary) matching:\n{"summary":"string","items":[{"id":"string","kind":"code|release|pr|issue","verdict":"revisit|new-idea|skip","title":"string","reason":"string","related_claim":"string","pattern_tag":"string","suggested_action":"string"}]}`;

export async function triageRepoSignals(opts: {
  model: Model;
  modelName?: string;
  signals: CollectedRepoSignals;
  baselineContext: string;
  defaults: WatchDefaults;
  dossier?: Tier2Dossier;
  settledIds?: ReadonlySet<string>;
  jsonFallbackPrompt?: boolean;
}): Promise<RepoTriageResult> {
  const modelName = opts.modelName ?? MODEL;
  const basePrompt = buildTriageUserPrompt(
    opts.signals,
    opts.baselineContext,
    opts.defaults,
    opts.dossier,
    opts.settledIds,
  );
  const prompt = opts.jsonFallbackPrompt ? `${basePrompt}${JSON_FALLBACK_SUFFIX}` : basePrompt;

  const response = await opts.model({
    model: modelName,
    max_tokens: 4096,
    system: SYSTEM_PROMPT,
    messages: [{ role: "user", content: prompt }],
    output_config: {
      effort: "low",
      format: {
        type: "json_schema",
        schema: TRIAGE_SCHEMA as unknown as Record<string, unknown>,
      },
    },
  });

  if (response.stop_reason === "max_tokens") {
    throw new Error(`Triage output truncated at max_tokens (${response.usage.output_tokens} output tokens)`);
  }

  const raw = textOf(response);
  let parsed: { summary: string; items: TriageItem[] };
  try {
    parsed = JSON.parse(extractJsonObject(raw)) as { summary: string; items: TriageItem[] };
  } catch (err) {
    throw new Error(`Failed to parse triage JSON (stop_reason=${response.stop_reason}, len=${raw.length}): ${(err as Error).message}`);
  }
  const items: TriageItem[] = (Array.isArray(parsed.items) ? parsed.items : []).map((item) => ({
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
    summary: parsed.summary ?? "",
    items,
    input_tokens: response.usage.input_tokens,
    output_tokens: response.usage.output_tokens,
    cost_usd: cost(response.usage, response.model) ?? 0,
  };
}
