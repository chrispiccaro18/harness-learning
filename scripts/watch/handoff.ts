// Build a self-contained Agent Handoff Packet (Markdown + JSON) after triage
// whenever actionable findings (`revisit` or `new-idea`) exist. Embeds inline
// `git show` patches for triaged commits and maps each finding to a concrete
// Harness Lab integration & test target.

import { isWatchedPath } from "./filter.ts";
import type { GitMirrorClient } from "./git-mirror.ts";
import type { GitHubClient } from "./github.ts";
import type {
  AgentHandoffPacket,
  CollectedRepoSignals,
  GitHubCommitFile,
  HandoffFinding,
  RepoTriageResult,
  Tier2Dossier,
  TriageItem,
} from "./types.ts";

export function inferIntegrationTarget(opts: {
  id: string;
  title: string;
  patternTag?: string;
  subsystems: readonly string[];
  touchedFiles?: readonly string[];
}): HandoffFinding["integration_target"] {
  // Prioritize specific signals (pattern tag, title, file paths) over broad subsystem names
  const specific = `${opts.patternTag ?? ""} ${opts.title} ${(opts.touchedFiles ?? []).join(" ")}`.toLowerCase();
  const hay = `${specific} ${opts.subsystems.join(" ")}`.toLowerCase();
  const slug = slugifyShort(opts.patternTag || stripCommitPrefix(opts.title));

  if (/(permission|sandbox|hook|guardrail|denial)/.test(specific)) {
    return {
      lesson_or_template: "lessons/06-control",
      fork_command: `npm run new -- ${slug} --from 06`,
      test_guidance:
        "Test the rule both ways (where it should fire and where it shouldn't) with scripted() fakes in kit/anthropic/fakes.ts, then compare recovery vs. retry behavior on Haiku.",
    };
  }
  if (/(subagent|composition|compaction-isolation|worktree)/.test(specific)) {
    return {
      lesson_or_template: "lessons/09-composition",
      fork_command: `npm run new -- ${slug} --from 09`,
      test_guidance:
        "Add an offline fake-model test in the forked experiment using kit/anthropic/fakes.ts verifying isolation/handoff invariants, then run a bounded Haiku comparison arm.",
    };
  }
  if (/(protocol|provider|ollama|compat|finish.?reason|finish.?info)/.test(specific)) {
    return {
      lesson_or_template: "lessons/08-providers",
      fork_command: `npm run new -- ${slug} --from 08`,
      test_guidance:
        "Test request/response compatibility offline with fake fetch / scripted(), then compare Claude Haiku vs. a local Ollama model.",
    };
  }
  if (/(shell|spill|codemode|mcp|tool-output|tool\.ts|standard schema)/.test(specific)) {
    return {
      lesson_or_template: "lessons/04-tool-design",
      fork_command: `npm run new -- ${slug} --from 04`,
      test_guidance:
        "Add a fake-model test verifying the tool contract and error/output shape, then compare turns & cost against the baseline tool design on Haiku.",
    };
  }
  if (/(compact|cache|memory|instruction|warming|textresponse|structured.?output)/.test(specific)) {
    return {
      lesson_or_template: "lessons/05-context",
      fork_command: `npm run new -- ${slug} --from 05`,
      test_guidance:
        "Verify prefix/cache or history-shape behavior offline with scripted() + recording(), then measure token/cache-read tradeoffs on Haiku.",
    };
  }
  // Fallback to broader subsystem match
  if (/(permission)/.test(hay)) {
    return {
      lesson_or_template: "lessons/06-control",
      fork_command: `npm run new -- ${slug} --from 06`,
      test_guidance:
        "Test the rule both ways with scripted() fakes in kit/anthropic/fakes.ts, then compare recovery vs. retry behavior on Haiku.",
    };
  }
  if (/(worktree|subagent)/.test(hay)) {
    return {
      lesson_or_template: "lessons/09-composition",
      fork_command: `npm run new -- ${slug} --from 09`,
      test_guidance:
        "Add an offline fake-model test in the forked experiment using kit/anthropic/fakes.ts, then run a bounded Haiku comparison arm.",
    };
  }
  if (/(ai-protocols|protocol)/.test(hay)) {
    return {
      lesson_or_template: "lessons/08-providers",
      fork_command: `npm run new -- ${slug} --from 08`,
      test_guidance:
        "Test request/response compatibility offline with fake fetch / scripted(), then compare Claude Haiku vs. a local Ollama model.",
    };
  }
  if (/(tool|codemode|mcp|shell)/.test(hay)) {
    return {
      lesson_or_template: "lessons/04-tool-design",
      fork_command: `npm run new -- ${slug} --from 04`,
      test_guidance:
        "Add a fake-model test verifying the tool contract and error/output shape, then compare turns & cost on Haiku.",
    };
  }
  if (/(session|instructions|cache)/.test(hay)) {
    return {
      lesson_or_template: "lessons/05-context",
      fork_command: `npm run new -- ${slug} --from 05`,
      test_guidance:
        "Verify prefix/cache behavior offline with scripted() + recording(), then measure token/cache-read tradeoffs on Haiku.",
    };
  }
  return {
    lesson_or_template: "templates/tool-loop",
    fork_command: `npm run new -- ${slug} --from tool-loop`,
    test_guidance:
      "Add a fake-model test via kit/anthropic/fakes.ts covering the new loop mechanic, then run a bounded Haiku A/B check.",
  };
}

function stripCommitPrefix(title: string): string {
  return title.replace(/^(?:feat|fix|refactor|perf|chore|docs)(?:\([^)]*\))?:\s*/i, "");
}

function prioritizeFilesForPatch(files: readonly string[], suggestedAction?: string): string[] {
  const hint = (suggestedAction ?? "").toLowerCase();
  const score = (f: string): number => {
    const base = f.split("/").pop()?.toLowerCase() ?? "";
    let s = 0;
    if (hint && (hint.includes(base) || hint.includes(f.toLowerCase()))) s += 100;
    if (/\/(loop|session|compaction|permission|resilience|capture|agents|runtime)\b/.test(f)) s += 20;
    if (/\/protocols\//.test(f)) s -= 10; // deprioritize repetitive provider protocol adapters
    return s;
  };
  return [...files].sort((a, b) => score(b) - score(a));
}

function slugifyShort(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .split("-")
      .slice(0, 4)
      .join("-") || "upstream-finding"
  );
}

export function formatFilePatchesBudgeted(
  files: readonly Pick<GitHubCommitFile, "filename" | "additions" | "deletions" | "patch">[],
  maxChars: number,
  suggestedAction?: string,
): string {
  const withPatches = files.filter((f) => Boolean(f.patch));
  if (withPatches.length === 0) return "";
  const orderedNames = prioritizeFilesForPatch(
    withPatches.map((f) => f.filename),
    suggestedAction,
  );
  const byName = new Map(withPatches.map((f) => [f.filename, f]));
  const perFileBudget = Math.max(1200, Math.floor(maxChars / Math.min(orderedNames.length, 4)));

  const chunks: string[] = [];
  let remaining = maxChars;
  for (const name of orderedNames) {
    if (remaining < 400) {
      chunks.push(`# … omitted remaining file(s) due to ${maxChars}-char budget`);
      break;
    }
    const f = byName.get(name)!;
    const header = `--- ${f.filename} (+${f.additions}/-${f.deletions})\n`;
    const budget = Math.min(perFileBudget, remaining);
    const full = header + f.patch!.trim();
    const clipped = clipOnLineBoundary(full, budget);
    chunks.push(clipped);
    remaining -= clipped.length + 2;
  }
  return chunks.join("\n\n");
}

function clipOnLineBoundary(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const slice = text.slice(0, maxChars);
  const lastNewline = slice.lastIndexOf("\n");
  const clean = lastNewline > maxChars * 0.5 ? slice.slice(0, lastNewline) : slice;
  return clean.trimEnd() + "\n… [patch truncated on line boundary]";
}

export function buildHandoffPacket(opts: {
  signals: CollectedRepoSignals;
  triage: RepoTriageResult;
  dossier?: Tier2Dossier;
  dossierPath?: string;
  gh?: GitHubClient;
  gitMirror?: GitMirrorClient;
  settledIds?: ReadonlySet<string>;
  maxPatchChars?: number;
}): AgentHandoffPacket | null {
  const actionable = opts.triage.items.filter(
    (i): i is TriageItem & { verdict: "revisit" | "new-idea" } =>
      (i.verdict === "revisit" || i.verdict === "new-idea") && !opts.settledIds?.has(i.id),
  );
  if (actionable.length === 0) return null;

  const commitBySha = new Map(
    (opts.dossier?.untruncated_commits ?? []).map((c) => [c.sha, c]),
  );
  const prByNum = new Map(
    (opts.dossier?.enriched_prs ?? []).map((p) => [p.number, p]),
  );
  const codeFileByName = new Map(
    (opts.signals.code?.watched_files ?? []).map((f) => [f.filename, f]),
  );

  const findings: HandoffFinding[] = actionable.map((item) => {
    let subsystems: string[] = [];
    let touchedFiles: string[] = [];
    let patch: string | undefined;

    if (item.id.startsWith("commit:")) {
      const sha = item.id.slice("commit:".length).trim();
      const matched = commitBySha.get(sha) ?? [...commitBySha.values()].find((c) => c.sha.startsWith(sha) || sha.startsWith(c.sha));
      if (matched) {
        touchedFiles = matched.files.map((f) => f.filename);
        subsystems = [...new Set(matched.files.map((f) => f.subsystem))];
      }
      const budget = opts.maxPatchChars ?? 8000;
      // Prefer GitHub Commit API so local bare mirrors stay 100% blob-free (~1-4 MiB).
      if (opts.gh) {
        try {
          const apiFiles = opts.gh
            .getCommitFiles(opts.signals.repo.repo, sha)
            .filter((f) => isWatchedPath(f.filename, opts.signals.repo));
          const formatted = formatFilePatchesBudgeted(apiFiles, budget, item.suggested_action);
          if (formatted) patch = formatted;
        } catch {
          // Fall back to gitMirror if commit lookup fails
        }
      }
      if (!patch && opts.gitMirror) {
        const ordered = prioritizeFilesForPatch(touchedFiles, item.suggested_action);
        const fetched = opts.gitMirror.getCommitPatch(
          opts.signals.repo,
          sha,
          ordered,
          budget,
        );
        if (fetched) patch = fetched;
      }
    } else if (item.id.startsWith("code:")) {
      const filename = item.id.slice("code:".length).trim();
      const matched = codeFileByName.get(filename);
      if (matched) {
        touchedFiles = [matched.filename];
        subsystems = [matched.subsystem];
        if (matched.patch_excerpt) patch = matched.patch_excerpt;
      }
    } else if (item.id.startsWith("pr:#")) {
      const num = Number.parseInt(item.id.slice("pr:#".length), 10);
      const matched = prByNum.get(num);
      if (matched) {
        touchedFiles = matched.watched_files.map((f) => f.filename);
        subsystems = [...new Set(matched.watched_files.map((f) => f.subsystem))];
        const patches = matched.watched_files
          .filter((f) => f.patch_excerpt)
          .map((f) => `--- ${f.filename} (+${f.additions}/-${f.deletions})\n${f.patch_excerpt}`);
        if (patches.length > 0) {
          const joined = patches.join("\n\n");
          const limit = opts.maxPatchChars ?? 4000;
          patch = joined.length <= limit ? joined : joined.slice(0, limit).trimEnd() + "\n… [patch truncated]";
        }
      }
    }

    const integration_target = inferIntegrationTarget({
      id: item.id,
      title: item.title,
      ...(item.pattern_tag ? { patternTag: item.pattern_tag } : {}),
      subsystems,
      touchedFiles,
    });

    return {
      id: item.id,
      kind: item.kind,
      verdict: item.verdict,
      title: item.title,
      reason: item.reason,
      ...(item.related_claim ? { related_claim: item.related_claim } : {}),
      ...(item.pattern_tag ? { pattern_tag: item.pattern_tag } : {}),
      ...(item.suggested_action ? { suggested_action: item.suggested_action } : {}),
      subsystems,
      touched_files: touchedFiles,
      ...(patch ? { patch } : {}),
      integration_target,
    };
  });

  return {
    kind: "agent-handoff-packet",
    repo: opts.signals.repo.repo,
    name: opts.signals.repo.name,
    branch: opts.signals.repo.branch,
    base_sha: opts.signals.base_sha,
    head_sha: opts.signals.head_sha,
    generated_at: opts.signals.checked_at,
    ...(opts.signals.repo.sources_anchor ? { sources_anchor: opts.signals.repo.sources_anchor } : {}),
    ...(opts.signals.repo.memory_file ? { memory_file: opts.signals.repo.memory_file } : {}),
    ...(opts.dossierPath ? { dossier_path: opts.dossierPath } : {}),
    ...(opts.dossier?.mirror_path ? { mirror_path: opts.dossier.mirror_path } : {}),
    triage_summary: opts.triage.summary,
    findings,
  };
}

export function renderHandoffMarkdown(packet: AgentHandoffPacket): string {
  const lines: string[] = [];
  lines.push("---");
  lines.push(`kind: agent-handoff-packet`);
  lines.push(`repo: ${packet.repo}`);
  lines.push(`name: ${packet.name}`);
  lines.push(`branch: ${packet.branch}`);
  lines.push(`range: ${packet.base_sha.slice(0, 7)}..${packet.head_sha.slice(0, 7)}`);
  lines.push(`generated_at: ${packet.generated_at}`);
  lines.push(`actionable_count: ${packet.findings.length}`);
  lines.push(`finding_ids: [${packet.findings.map((f) => f.id).join(", ")}]`);
  if (packet.sources_anchor) lines.push(`sources_anchor: docs/sources.md#${packet.sources_anchor}`);
  if (packet.memory_file) lines.push(`memory_file: ${packet.memory_file}`);
  if (packet.dossier_path) lines.push(`dossier_path: ${packet.dossier_path}`);
  if (packet.mirror_path) lines.push(`mirror_path: ${packet.mirror_path}`);
  lines.push("---");
  lines.push("");
  lines.push(`# Agent Handoff Packet: \`${packet.repo}\` (\`${packet.base_sha.slice(0, 7)}..${packet.head_sha.slice(0, 7)}\`)`);
  lines.push("");
  lines.push(packet.triage_summary);
  lines.push("");

  lines.push("## Harness Lab Guardrails (Read Before Editing)");
  lines.push("- Never edit `lessons/` in place; fork into `experiments/NN-<slug>/` via `npm run new`.");
  lines.push("- When a guide, source or candidate cites the experiment, link it pinned to a commit (`…/tree/<sha>/experiments/NN-<slug>`) with text like \"experiment NN\", never the plain path: `npm run retire` refuses plain paths.");
  lines.push("- Erasable TypeScript only (no `enum`, `namespace`, or parameter properties; `import type` for types; `.ts` extensions on relative imports).");
  lines.push("- Frame every finding as options with tradeoffs (avoid declaring winners/losers).");
  lines.push("- Tests (`*.test.ts`) must never call live APIs; use `kit/anthropic/fakes.ts` (`scripted`, `replay`).");
  lines.push("- Verification: for Track A (markdown-only) run `node .agents/skills/ingest-source/scripts/check-links.mjs <files>`; for Track B (code/experiments) run `npm run check && npm test`.");
  lines.push("- Do not advance `state/watch-state.json` directly; record per-finding dispositions via `npm run watch:record` below.");
  lines.push("");

  lines.push("## Execution Tracks");
  lines.push("- **Track A (Document & Update Memory):** Follow `.agents/skills/ingest-source/SKILL.md`. Verify exact `path:line` quotes against the inline patches below" +
    (packet.mirror_path ? ` (or inspect full commits offline/online via \`git --git-dir ${packet.mirror_path} show <sha> -- <file>\`)` : "") +
    ", then update " +
    [
      packet.sources_anchor ? `\`docs/sources.md#${packet.sources_anchor}\`` : null,
      packet.memory_file ? `\`${packet.memory_file}\`` : null,
      "`watch/patterns.md`",
    ]
      .filter(Boolean)
      .join(", ") +
    ", and record each finding with `npm run watch:record` (does not mutate `state/watch-state.json`).");
  lines.push("- **Track B (Prototype & Test):** Pick one finding below, run its `npm run new` command to fork into `experiments/`, write a 5-line Minimum Reproducible Trap brief before coding (*1. mechanism vs. contrasting baseline arm; 2. does an existing env fail without it or is a synthetic trap needed; 3. primary metric: accuracy/turns/cache-read/cost/contradictions; 4. what you expect, and which result would show you're wrong; 5. retire path into `JOURNAL.md` + `docs/sources.md`*), implement offline fake-model tests + bounded Haiku comparison, and record the result via `npm run watch:record --outcome experimented`. The queue keeper logs it in `docs/queue.jsonl` (`docs/lab.md#the-queue`).");
  lines.push("");

  lines.push("## Actionable Findings");
  lines.push("");

  for (const f of packet.findings) {
    lines.push(`### [${f.verdict}] \`${f.id}\` — ${f.title}`);
    lines.push("");
    lines.push(`- **Why it matters:** ${f.reason}`);
    if (f.related_claim) lines.push(`- **Related claim:** ${f.related_claim}`);
    if (f.pattern_tag) lines.push(`- **Pattern tag:** \`${f.pattern_tag}\``);
    if (f.subsystems.length > 0) lines.push(`- **Subsystems:** ${f.subsystems.map((s) => `\`${s}\``).join(", ")}`);
    if (f.touched_files.length > 0) lines.push(`- **Touched files:** ${f.touched_files.map((p) => `\`${p}\``).join(", ")}`);
    if (f.suggested_action) lines.push(`- **Suggested verification:** ${f.suggested_action}`);
    lines.push(`- **Integration target:** \`${f.integration_target.lesson_or_template}\` → \`${f.integration_target.fork_command}\``);
    lines.push(`- **Test bar:** ${f.integration_target.test_guidance}`);
    lines.push(
      `- **Close-out command:** \`npm run watch:record -- --repo ${packet.name} --id ${f.id} --outcome <integrated|experimented|deferred|noise> --note "<1-line summary>"${f.pattern_tag ? ` --pattern ${f.pattern_tag}` : ""} --log-memory\``,
    );
    lines.push("");
    if (f.patch) {
      lines.push("<details>");
      lines.push(`<summary>Inline patch for ${f.id}</summary>`);
      lines.push("");
      lines.push("```diff");
      lines.push(f.patch);
      lines.push("```");
      lines.push("</details>");
      lines.push("");
    }
  }

  return lines.join("\n");
}
