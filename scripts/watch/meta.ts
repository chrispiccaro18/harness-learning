// Cross-repo meta-analysis: reads the latest per-repo Agent Handoff Packets
// (scratch/handoffs/*.json), optional digest telemetry, watch/patterns.md, and
// open *Revisit when* triggers in docs/sources.md to synthesize convergences,
// rank the Top-3 Track B lab experiment candidates, and draft new pattern tags.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { textOf } from "../../kit/anthropic/blocks.ts";
import { MODEL } from "../../kit/anthropic/client.ts";
import type { Model } from "../../kit/anthropic/fakes.ts";
import { cost } from "../../kit/anthropic/usage.ts";
import { parseSourcesJsonl } from "../sources.ts";
import { truncateText } from "./filter.ts";
import { summarizePatternsIndex } from "./triage.ts";
import type { AgentHandoffPacket } from "./types.ts";

export interface DigestRepoTelemetry {
  name: string;
  repo: string;
  escalation_tier: number;
  total_score: number;
  commits_ahead: number;
  compare_truncated: boolean;
}

export interface PatternHitSummary {
  slug: string;
  known: boolean;
  repos: string[];
  findings: { repo: string; id: string; title: string }[];
}

export interface ThemeCluster {
  theme: string;
  repos: string[];
  findings: { repo: string; id: string; title: string }[];
}

export interface CrossRepoTelemetry {
  repos: {
    name: string;
    repo: string;
    range: string;
    finding_count: number;
    revisit_count: number;
    new_idea_count: number;
    subsystems: string[];
    total_score?: number;
    commits_ahead?: number;
    compare_truncated?: boolean;
  }[];
  total_findings: number;
  known_pattern_hits: PatternHitSummary[];
  orphan_pattern_tags: PatternHitSummary[];
  theme_clusters: ThemeCluster[];
}

export interface MetaConvergence {
  theme: string;
  repos: string[];
  evidence_ids: string[];
  synthesis: string;
  contrasting_tradeoff: string;
}

export interface MetaTrackBCandidate {
  rank: number;
  repo: string;
  id: string;
  title: string;
  promotion_reason: string;
  minimal_trap_hypothesis: string;
  lesson_or_template: string;
  fork_command: string;
}

export interface MetaProposedPattern {
  slug: string;
  mechanism: string;
  repos: string[];
  evidence_ids: string[];
  contrasting_options: string;
}

export interface MetaTrackAItem {
  repo: string;
  id: string;
  note: string;
}

export interface CrossRepoMetaResult {
  model_used: string;
  executive_summary: string;
  convergences: MetaConvergence[];
  top_track_b_candidates: MetaTrackBCandidate[];
  proposed_patterns: MetaProposedPattern[];
  track_a_batch: MetaTrackAItem[];
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
}

export const VALID_INTEGRATION_TARGETS = [
  "lessons/01-raw-calls",
  "lessons/02-agent-loop",
  "lessons/04-tool-design",
  "lessons/05-context",
  "lessons/06-control",
  "lessons/07-evals",
  "lessons/08-providers",
  "lessons/09-composition",
  "templates/tool-loop",
] as const;

const THEME_RULES: { theme: string; regex: RegExp }[] = [
  { theme: "mcp-resilience-and-discovery", regex: /\bmcp\b|cursor|pagination|reconnect/i },
  { theme: "cache-prefix-and-routing", regex: /\b(cache|prefix|breakpoint|ttl|prewarm|routing_cache|phase_routing|affinity|sticky)\b/i },
  { theme: "compaction-and-memory", regex: /\b(compact|compression|summariz|watermark|memory|curator|dream|glossary|semantic_fk|compilation)\b/i },
  { theme: "subagent-lifecycle-and-stop", regex: /\b(subagent|worker|stop_agent|self.?stop|max_threads|max_turns|agent\(\)|multiagent)\b/i },
  { theme: "tool-output-shaping-and-spill", regex: /\b(spill|offload|head.?and.?tail|initial output|truncated|fulloutputpath|media|data: urls)\b/i },
  { theme: "control-approval-and-repeat-guards", regex: /\b(permission|yolo|approval|sandbox|repeat|circuit|soft.?retry|hold back|taint|guard|hook)\b/i },
  { theme: "durability-recovery-and-queues", regex: /\b(daemon|handover|restart|durable|crash|terminal loss|aborted turn|queue|buffer|403|refresh|postgres sync|transcript)\b/i },
  { theme: "evals-and-answer-grounding", regex: /\b(grounding|executed rows|answer_synthesis|critical-path|eval|tally|malformed)\b/i },
];

export interface CrossRepoMetaArtifact {
  kind: "cross-repo-meta";
  generated_at: string;
  telemetry: CrossRepoTelemetry;
  synthesis: CrossRepoMetaResult | null;
  synthesis_skipped_reason?: string;
}

const META_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: [
    "executive_summary",
    "convergences",
    "top_track_b_candidates",
    "proposed_patterns",
    "track_a_batch",
  ],
  properties: {
    executive_summary: { type: "string" },
    convergences: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["theme", "repos", "evidence_ids", "synthesis", "contrasting_tradeoff"],
        properties: {
          theme: { type: "string" },
          repos: { type: "array", items: { type: "string" } },
          evidence_ids: { type: "array", items: { type: "string" } },
          synthesis: { type: "string" },
          contrasting_tradeoff: { type: "string" },
        },
      },
    },
    top_track_b_candidates: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "rank",
          "repo",
          "id",
          "title",
          "promotion_reason",
          "minimal_trap_hypothesis",
          "lesson_or_template",
          "fork_command",
        ],
        properties: {
          rank: { type: "integer" },
          repo: { type: "string" },
          id: { type: "string" },
          title: { type: "string" },
          promotion_reason: { type: "string" },
          minimal_trap_hypothesis: { type: "string" },
          lesson_or_template: { type: "string", enum: [...VALID_INTEGRATION_TARGETS] },
          fork_command: { type: "string" },
        },
      },
    },
    proposed_patterns: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["slug", "mechanism", "repos", "evidence_ids", "contrasting_options"],
        properties: {
          slug: { type: "string" },
          mechanism: { type: "string" },
          repos: { type: "array", items: { type: "string" } },
          evidence_ids: { type: "array", items: { type: "string" } },
          contrasting_options: { type: "string" },
        },
      },
    },
    track_a_batch: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["repo", "id", "note"],
        properties: {
          repo: { type: "string" },
          id: { type: "string" },
          note: { type: "string" },
        },
      },
    },
  },
} as const;

const SYSTEM_PROMPT = `You are synthesizing upstream harness changes across multiple external LLM harness repositories for Harness Lab.

Harness Lab maps harness tradeoffs empirically (never declaring winners/losers without evidence).
Your job is to turn dozens of per-repo handoff findings into one sharp cross-repo brief:
1. "convergences" (3-5 items): themes or mechanisms moving in 2+ repos right now, noting how the repos agree or diverge in tradeoffs. Look across BOTH the "Deterministic Theme Clusters" AND individual findings (not just pattern= tags!). Ignore obviously mis-tagged pattern= labels when a finding's title/reason doesn't actually fit (e.g. shell command passing is not output spill). Cite exact "repo:id" strings in evidence_ids (e.g. "opencode:commit:5b287da").
2. "top_track_b_candidates" (STRICTLY AT MOST 3 items across ALL repos): promote only findings that meet Harness Lab's Track B bar:
   - tests an open "*Revisit when*" trigger in docs/sources.md (cite the "[lesson]" prefix in promotion_reason), OR
   - converges/diverges across 2+ watched repos, OR
   - directly serves Phase 2 (spygame player) or Phase 3 (customer-ops / shared glossary / untrusted input).
   Prefer findings testable on Harness Lab's actual domains (or note when a synthetic trap is needed); avoid promoting niche features (like media/data-URL offloading) over core loop/cache/control/grounding questions.
   Put the short repo name in "repo" (e.g. "codex"), bare finding ID in "id" (e.g. "pr:#65025"), and pick an exact path from the allowed enum for "lesson_or_template" (never put a pattern slug in lesson_or_template). Write a concrete 1-sentence "minimal_trap_hypothesis" and copy/adapt "fork_command".
3. "proposed_patterns" (1-4 items): high-signal patterns from either orphan tags OR untagged multi-repo convergences (such as MCP failure bounding, cache-aware model routing, or durability/queueing) missing from watch/patterns.md. Frame neutrally with contrasting options.
4. "track_a_batch" (AT MOST 8 concise 1-sentence items): highest-value remaining findings best handled as quick Track A doc/memory updates. Keep "repo" as short name and "id" without repo prefix.

Keep all prose concise (1-2 sentences per field). Never invent repo names, finding IDs, or file paths not present in the input.`;

/**
 * Load the newest handoff JSON packet per repo from `handoffsDir`.
 * Uses `generated_at` (with file mtime fallback) so re-runs never double-count stale packets.
 */
export function loadLatestHandoffPackets(handoffsDir: string): AgentHandoffPacket[] {
  if (!existsSync(handoffsDir)) return [];
  const latestByRepo = new Map<string, { ts: number; packet: AgentHandoffPacket }>();

  for (const name of readdirSync(handoffsDir)) {
    if (!name.endsWith(".json")) continue;
    const full = join(handoffsDir, name);
    try {
      const parsed = JSON.parse(readFileSync(full, "utf8")) as Partial<AgentHandoffPacket>;
      if (parsed.kind !== "agent-handoff-packet" || !parsed.repo || !Array.isArray(parsed.findings)) continue;
      const packet = parsed as AgentHandoffPacket;
      const ts = Date.parse(packet.generated_at) || statSync(full).mtimeMs;
      const prev = latestByRepo.get(packet.repo);
      if (!prev || ts >= prev.ts) {
        latestByRepo.set(packet.repo, { ts, packet });
      }
    } catch {
      // Skip malformed JSON
    }
  }

  return [...latestByRepo.values()].map((v) => v.packet).sort((a, b) => a.name.localeCompare(b.name));
}

export function loadLatestDigestTelemetry(digestsDir: string): Map<string, DigestRepoTelemetry> {
  const map = new Map<string, DigestRepoTelemetry>();
  if (!existsSync(digestsDir)) return map;
  const files = readdirSync(digestsDir)
    .filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f))
    .sort();
  const latest = files.at(-1);
  if (!latest) return map;

  try {
    const parsed = JSON.parse(readFileSync(join(digestsDir, latest), "utf8")) as {
      repos?: DigestRepoTelemetry[];
    };
    for (const r of parsed.repos ?? []) {
      map.set(r.repo, r);
    }
  } catch {
    // ignore malformed digest
  }
  return map;
}

export function extractKnownPatternSlugs(patternsMarkdown: string): Set<string> {
  const slugs = new Set<string>();
  for (const line of patternsMarkdown.split(/\r?\n/)) {
    const m = /^###\s+`?([a-z0-9-]+)`?\s*$/i.exec(line.trim());
    if (m) slugs.add(m[1]!);
  }
  return slugs;
}

export function extractRevisitWhenTriggersFromJsonl(sourcesJsonl: string, maxItems = Infinity): string[] {
  const { claims } = parseSourcesJsonl(sourcesJsonl);
  const out: string[] = [];
  for (const c of claims) {
    const match = /\*?Revisit when\*?:?\s+(.+)$/i.exec(c.status);
    if (!match) continue;
    const trigger = match[1]!.replace(/\.?\s*$/, "").trim();
    if (!c.claim || !trigger) continue;
    const where = c.where_to_test ? `${c.id} | ${c.where_to_test}` : c.id;
    out.push(`- [${where}] ${truncateText(c.claim, 120)} -> Revisit when: ${truncateText(trigger, 180)}`);
    if (out.length >= maxItems) break;
  }
  return out;
}

export function extractRevisitWhenTriggers(sourcesMarkdown: string, maxItems = Infinity): string[] {
  const out: string[] = [];
  for (const line of sourcesMarkdown.split(/\r?\n/)) {
    if (!line.startsWith("|")) continue;
    const match = /\*?Revisit when\*?:?\s+(.+?)\s*\|?\s*$/i.exec(line);
    if (!match) continue;
    const cols = line.split("|").map((c) => c.trim());
    // Support both 6-column (`| id | claim | from | evidence | where | status |`) and legacy 5-column tables
    const hasIdCol = /^`?sc-\d+`?$/i.test(cols[1] ?? "");
    const claim = (hasIdCol ? cols[2] : cols[1]) ?? "";
    const where = (hasIdCol ? cols[5] : cols[4]) ?? "";
    const trigger = match[1]!.replace(/\|$/, "").trim();
    if (claim && trigger) {
      out.push(`- [${where}] ${truncateText(claim, 120)} -> Revisit when: ${truncateText(trigger, 180)}`);
    }
    if (out.length >= maxItems) break;
  }
  return out;
}

export function clusterFindingsByTheme(packets: readonly AgentHandoffPacket[]): ThemeCluster[] {
  const byTheme = new Map<string, { repos: Set<string>; findings: { repo: string; id: string; title: string }[] }>();

  for (const p of packets) {
    for (const f of p.findings) {
      const text = `${f.title} ${f.reason} ${f.subsystems.join(" ")}`;
      for (const rule of THEME_RULES) {
        if (!rule.regex.test(text)) continue;
        const entry = byTheme.get(rule.theme) ?? { repos: new Set(), findings: [] };
        entry.repos.add(p.name);
        entry.findings.push({ repo: p.name, id: f.id, title: f.title });
        byTheme.set(rule.theme, entry);
      }
    }
  }

  return [...byTheme.entries()]
    .map(([theme, data]) => ({
      theme,
      repos: [...data.repos].sort(),
      findings: data.findings,
    }))
    .filter((c) => c.repos.length >= 2)
    .sort((a, b) => b.repos.length - a.repos.length || b.findings.length - a.findings.length);
}

export function analyzeCrossRepoTelemetry(
  packets: readonly AgentHandoffPacket[],
  knownSlugs: ReadonlySet<string>,
  digestTelemetry?: ReadonlyMap<string, DigestRepoTelemetry>,
): CrossRepoTelemetry {
  const byTag = new Map<string, { repos: Set<string>; findings: { repo: string; id: string; title: string }[] }>();
  let totalFindings = 0;

  const repos = packets.map((p) => {
    totalFindings += p.findings.length;
    const revisitCount = p.findings.filter((f) => f.verdict === "revisit").length;
    const newIdeaCount = p.findings.filter((f) => f.verdict === "new-idea").length;
    const subsystems = [...new Set(p.findings.flatMap((f) => f.subsystems))];

    for (const f of p.findings) {
      if (!f.pattern_tag) continue;
      const entry = byTag.get(f.pattern_tag) ?? { repos: new Set(), findings: [] };
      entry.repos.add(p.name);
      entry.findings.push({ repo: p.name, id: f.id, title: f.title });
      byTag.set(f.pattern_tag, entry);
    }

    const diag = digestTelemetry?.get(p.repo);
    return {
      name: p.name,
      repo: p.repo,
      range: `${p.base_sha.slice(0, 7)}..${p.head_sha.slice(0, 7)}`,
      finding_count: p.findings.length,
      revisit_count: revisitCount,
      new_idea_count: newIdeaCount,
      subsystems,
      ...(diag
        ? {
            total_score: diag.total_score,
            commits_ahead: diag.commits_ahead,
            compare_truncated: diag.compare_truncated,
          }
        : {}),
    };
  });

  const tagSummaries: PatternHitSummary[] = [...byTag.entries()]
    .map(([slug, data]) => ({
      slug,
      known: knownSlugs.has(slug),
      repos: [...data.repos].sort(),
      findings: data.findings,
    }))
    .sort((a, b) => b.repos.length - a.repos.length || b.findings.length - a.findings.length);

  return {
    repos,
    total_findings: totalFindings,
    known_pattern_hits: tagSummaries.filter((t) => t.known),
    orphan_pattern_tags: tagSummaries.filter((t) => !t.known),
    theme_clusters: clusterFindingsByTheme(packets),
  };
}

export function buildMetaPrompt(opts: {
  packets: readonly AgentHandoffPacket[];
  telemetry: CrossRepoTelemetry;
  patternsIndex: string;
  revisitTriggers: readonly string[];
}): string {
  const sections: string[] = [];

  if (opts.patternsIndex) {
    sections.push(`## Existing Cross-Repo Patterns (watch/patterns.md)\n${opts.patternsIndex}`);
  }

  if (opts.revisitTriggers.length > 0) {
    sections.push(`## Open "*Revisit when*" Triggers (docs/sources.md)\n${opts.revisitTriggers.join("\n")}`);
  }

  if (opts.telemetry.orphan_pattern_tags.length > 0) {
    const orphans = opts.telemetry.orphan_pattern_tags
      .map((t) => `- \`${t.slug}\` (seen in: ${t.repos.join(", ")})`)
      .join("\n");
    sections.push(`## Orphan Pattern Tags Proposed by Per-Repo Triage\n${orphans}`);
  }

  if (opts.telemetry.theme_clusters.length > 0) {
    const clusters = opts.telemetry.theme_clusters
      .map((c) => {
        const items = c.findings.slice(0, 10).map((f) => `${f.repo}:${f.id}`).join(", ");
        return `- \`${c.theme}\` (${c.repos.length} repos: ${c.repos.join(", ")}) -> ${items}`;
      })
      .join("\n");
    sections.push(`## Deterministic Theme Clusters (Tagged + Untagged)\n${clusters}`);
  }

  const repoBlocks = opts.packets.map((p) => {
    const lines = p.findings.map((f) => {
      const subs = f.subsystems.length ? ` subsystems=[${f.subsystems.join(",")}]` : "";
      const tag = f.pattern_tag ? ` pattern=${f.pattern_tag}` : "";
      const claim = f.related_claim ? ` claim="${truncateText(f.related_claim, 120)}"` : "";
      return (
        `- [${f.verdict}] ${p.name}:${f.id}${subs}${tag}: ${f.title}\n` +
        `  reason: ${f.reason}${claim}\n` +
        `  target: ${f.integration_target.lesson_or_template} | ${f.integration_target.fork_command}`
      );
    });
    return `### ${p.name} (${p.repo}, ${p.base_sha.slice(0, 7)}..${p.head_sha.slice(0, 7)})\nSummary: ${p.triage_summary}\n${lines.join("\n")}`;
  });

  sections.push(`## Actionable Findings Across ${opts.packets.length} Repos (${opts.telemetry.total_findings} total)\n\n${repoBlocks.join("\n\n")}`);
  return sections.join("\n\n");
}

export async function synthesizeCrossRepoMeta(opts: {
  model: Model;
  modelName?: string;
  packets: readonly AgentHandoffPacket[];
  telemetry: CrossRepoTelemetry;
  patternsIndex: string;
  revisitTriggers: readonly string[];
}): Promise<CrossRepoMetaResult> {
  const modelName = opts.modelName ?? MODEL;
  const prompt = buildMetaPrompt({
    packets: opts.packets,
    telemetry: opts.telemetry,
    patternsIndex: opts.patternsIndex,
    revisitTriggers: opts.revisitTriggers,
  });

  const response = await opts.model({
    model: modelName,
    max_tokens: 8192,
    system: SYSTEM_PROMPT,
    messages: [{ role: "user", content: prompt }],
    output_config: {
      effort: "low",
      format: {
        type: "json_schema",
        schema: META_SCHEMA as unknown as Record<string, unknown>,
      },
    },
  });

  if (response.stop_reason === "max_tokens") {
    throw new Error(`Meta synthesis output truncated at max_tokens (${response.usage.output_tokens} output tokens)`);
  }

  const raw = textOf(response);
  let parsed: Omit<CrossRepoMetaResult, "model_used" | "input_tokens" | "output_tokens" | "cost_usd">;
  try {
    parsed = JSON.parse(raw) as Omit<CrossRepoMetaResult, "model_used" | "input_tokens" | "output_tokens" | "cost_usd">;
  } catch (err) {
    throw new Error(`Failed to parse meta JSON (stop_reason=${response.stop_reason}, len=${raw.length}): ${(err as Error).message}`);
  }

  return {
    model_used: modelName,
    ...parsed,
    top_track_b_candidates: parsed.top_track_b_candidates.slice(0, 3),
    input_tokens: response.usage.input_tokens,
    output_tokens: response.usage.output_tokens,
    cost_usd: cost(response.usage, response.model) ?? 0,
  };
}

export function renderMetaMarkdown(artifact: CrossRepoMetaArtifact): string {
  const lines: string[] = [];
  const t = artifact.telemetry;
  const s = artifact.synthesis;

  lines.push("---");
  lines.push("kind: cross-repo-meta");
  lines.push(`generated_at: ${artifact.generated_at}`);
  lines.push(`repos_analyzed: ${t.repos.length}`);
  lines.push(`total_findings: ${t.total_findings}`);
  if (s) {
    lines.push(`model: ${s.model_used}`);
    lines.push(`top_track_b_ids: [${s.top_track_b_candidates.map((c) => `${c.repo}:${c.id}`).join(", ")}]`);
    lines.push(`proposed_pattern_slugs: [${s.proposed_patterns.map((p) => p.slug).join(", ")}]`);
    lines.push(`cost_usd: ${s.cost_usd.toFixed(4)}`);
  }
  lines.push("---");
  lines.push("");
  lines.push(`# Cross-Repo Harness Meta-Analysis (${artifact.generated_at.slice(0, 10)})`);
  lines.push("");

  if (s) {
    lines.push(s.executive_summary);
    lines.push("");
  } else {
    lines.push(`_LLM synthesis skipped (${artifact.synthesis_skipped_reason ?? "disabled"}). Showing deterministic cross-repo telemetry._`);
    lines.push("");
  }

  // ── Cross-Repo Telemetry ──────────────────────────────────────────────────
  lines.push("## Watchlist Snapshot");
  lines.push("");
  lines.push("| Repo | Range | Findings (revisit / new) | Active Subsystems | Score |");
  lines.push("|---|---|---:|---|---:|");
  for (const r of t.repos) {
    const scoreStr = r.total_score !== undefined ? String(r.total_score) : "—";
    const subs = r.subsystems.slice(0, 4).join(", ") || "—";
    lines.push(
      `| \`${r.name}\` | \`${r.range}\` | ${r.finding_count} (${r.revisit_count} / ${r.new_idea_count}) | ${subs} | ${scoreStr} |`,
    );
  }
  lines.push("");

  if (t.known_pattern_hits.length > 0 || t.orphan_pattern_tags.length > 0) {
    lines.push("## Pattern Tag Telemetry");
    lines.push("");
    for (const p of t.known_pattern_hits) {
      lines.push(`- **known** \`${p.slug}\` (${p.repos.length} repo(s): ${p.repos.join(", ")}) — ${p.findings.map((f) => `${f.repo}:${f.id}`).join(", ")}`);
    }
    for (const p of t.orphan_pattern_tags) {
      lines.push(`- **orphan** \`${p.slug}\` (${p.repos.length} repo(s): ${p.repos.join(", ")}) — ${p.findings.map((f) => `${f.repo}:${f.id}`).join(", ")}`);
    }
    lines.push("");
  }

  if (t.theme_clusters.length > 0) {
    lines.push("## Cross-Repo Theme Clusters (Tagged + Untagged)");
    lines.push("");
    for (const c of t.theme_clusters) {
      lines.push(`- \`${c.theme}\` (${c.repos.length} repo(s): ${c.repos.join(", ")}) — ${c.findings.map((f) => `${f.repo}:${f.id}`).join(", ")}`);
    }
    lines.push("");
  }

  if (!s) return lines.join("\n");

  // ── Top-3 Track B Promotion Candidates ────────────────────────────────────
  lines.push("## Top-3 Track B Lab Candidates");
  lines.push("");
  for (const c of s.top_track_b_candidates) {
    lines.push(`### ${c.rank}. \`${c.repo}\` \`${c.id}\` — ${c.title}`);
    lines.push(`- **Why promoted:** ${c.promotion_reason}`);
    lines.push(`- **Minimal trap hypothesis:** ${c.minimal_trap_hypothesis}`);
    lines.push(`- **Target & fork:** \`${c.lesson_or_template}\` → \`${c.fork_command}\``);
    lines.push(`- **Record outcome:** \`npm run watch:record -- --repo ${c.repo} --id ${c.id} --outcome experimented --note "<result>" --log-memory\``);
    lines.push("");
  }

  // ── Convergences ──────────────────────────────────────────────────────────
  if (s.convergences.length > 0) {
    lines.push("## Cross-Repo Convergences & Divergences");
    lines.push("");
    for (const conv of s.convergences) {
      lines.push(`### ${conv.theme} (${conv.repos.join(", ")})`);
      lines.push(`- **Evidence:** ${conv.evidence_ids.map((e) => `\`${e}\``).join(", ")}`);
      lines.push(`- **Synthesis:** ${conv.synthesis}`);
      lines.push(`- **Contrasting tradeoff:** ${conv.contrasting_tradeoff}`);
      lines.push("");
    }
  }

  // ── Proposed watch/patterns.md Drafts ─────────────────────────────────────
  if (s.proposed_patterns.length > 0) {
    lines.push("## Proposed `watch/patterns.md` Additions (Draft for Review)");
    lines.push("");
    for (const p of s.proposed_patterns) {
      lines.push(`### \`${p.slug}\``);
      lines.push(`- **Mechanism:** ${p.mechanism}`);
      lines.push(`- **Seen in:** ${p.repos.join(", ")} (${p.evidence_ids.join(", ")})`);
      lines.push(`- **Contrasting options:** ${p.contrasting_options}`);
      lines.push("");
    }
  }

  // ── Track A Batch ─────────────────────────────────────────────────────────
  if (s.track_a_batch.length > 0) {
    lines.push("## Suggested Track A Documentation Batch");
    lines.push("");
    for (const item of s.track_a_batch) {
      lines.push(`- \`${item.repo}\` \`${item.id}\`: ${item.note}`);
    }
    lines.push("");
  }

  return lines.join("\n");
}

export function loadPatternsContext(rootDir: string): {
  knownSlugs: Set<string>;
  patternsIndex: string;
} {
  const path = join(rootDir, "watch", "patterns.md");
  if (!existsSync(path)) return { knownSlugs: new Set(), patternsIndex: "" };
  const raw = readFileSync(path, "utf8");
  return {
    knownSlugs: extractKnownPatternSlugs(raw),
    patternsIndex: summarizePatternsIndex(raw),
  };
}

export function loadSourcesTriggers(rootDir: string, maxItems = Infinity): string[] {
  const jsonlPath = join(rootDir, "docs", "sources.jsonl");
  if (existsSync(jsonlPath)) {
    return extractRevisitWhenTriggersFromJsonl(readFileSync(jsonlPath, "utf8"), maxItems);
  }
  const mdPath = join(rootDir, "docs", "sources.md");
  if (!existsSync(mdPath)) return [];
  return extractRevisitWhenTriggers(readFileSync(mdPath, "utf8"), maxItems);
}
