// Build a self-contained Agent Handoff Packet (Markdown + JSON) after triage
// whenever actionable findings (`revisit` or `new-idea`) exist. Embeds inline
// `git show` patches for triaged commits and maps each finding to a concrete
// Harness Lab integration & test target.

import type { GitMirrorClient } from "./git-mirror.ts";
import type {
  AgentHandoffPacket,
  CollectedRepoSignals,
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
}): HandoffFinding["integration_target"] {
  const hay = `${opts.subsystems.join(" ")} ${opts.patternTag ?? ""} ${opts.title}`.toLowerCase();
  const slug = slugifyShort(opts.patternTag || opts.title);

  if (/(subagent|composition|worktree|compaction-isolation)/.test(hay)) {
    return {
      lesson_or_template: "lessons/09-composition",
      fork_command: `npm run new -- ${slug} --from 09`,
      test_guidance:
        "Add an offline fake-model test in the forked experiment using kit/anthropic/fakes.ts verifying isolation/handoff invariants, then run a bounded Haiku comparison arm.",
    };
  }
  if (/(permission|sandbox|hook|guardrail|denial)/.test(hay)) {
    return {
      lesson_or_template: "lessons/06-control",
      fork_command: `npm run new -- ${slug} --from 06`,
      test_guidance:
        "Test the rule both ways (where it should fire and where it shouldn't) with scripted() fakes in kit/anthropic/fakes.ts, then compare recovery vs. retry behavior on Haiku.",
    };
  }
  if (/(compact|cache|memory|instruction|session|warming)/.test(hay)) {
    return {
      lesson_or_template: "lessons/05-context",
      fork_command: `npm run new -- ${slug} --from 05`,
      test_guidance:
        "Verify prefix/cache behavior offline with scripted() + recording(), then measure token/cache-read tradeoffs on Haiku.",
    };
  }
  if (/(protocol|provider|ollama|compat|model)/.test(hay)) {
    return {
      lesson_or_template: "lessons/08-providers",
      fork_command: `npm run new -- ${slug} --from 08`,
      test_guidance:
        "Test request/response compatibility offline with fake fetch / scripted(), then compare Claude Haiku vs. a local Ollama model.",
    };
  }
  if (/(codemode|tool|mcp|shell|spill|schema)/.test(hay)) {
    return {
      lesson_or_template: "lessons/04-tool-design",
      fork_command: `npm run new -- ${slug} --from 04`,
      test_guidance:
        "Add a fake-model test verifying the tool contract and error/output shape, then compare turns & cost against the baseline tool design on Haiku.",
    };
  }
  return {
    lesson_or_template: "templates/tool-loop",
    fork_command: `npm run new -- ${slug} --from tool-loop`,
    test_guidance:
      "Add a fake-model test via kit/anthropic/fakes.ts covering the new loop mechanic, then run a bounded Haiku A/B check.",
  };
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

export function buildHandoffPacket(opts: {
  signals: CollectedRepoSignals;
  triage: RepoTriageResult;
  dossier?: Tier2Dossier;
  dossierPath?: string;
  gitMirror?: GitMirrorClient;
  maxPatchChars?: number;
}): AgentHandoffPacket | null {
  const actionable = opts.triage.items.filter(
    (i): i is TriageItem & { verdict: "revisit" | "new-idea" } =>
      i.verdict === "revisit" || i.verdict === "new-idea",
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
      if (opts.gitMirror) {
        const fetched = opts.gitMirror.getCommitPatch(
          opts.signals.repo,
          sha,
          touchedFiles,
          opts.maxPatchChars ?? 4000,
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
      }
    }

    const integration_target = inferIntegrationTarget({
      id: item.id,
      title: item.title,
      ...(item.pattern_tag ? { patternTag: item.pattern_tag } : {}),
      subsystems,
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
  lines.push("---");
  lines.push("");
  lines.push(`# Agent Handoff Packet: \`${packet.repo}\` (\`${packet.base_sha.slice(0, 7)}..${packet.head_sha.slice(0, 7)}\`)`);
  lines.push("");
  lines.push(packet.triage_summary);
  lines.push("");

  lines.push("## Harness Lab Guardrails (Read Before Editing)");
  lines.push("- Never edit `lessons/` in place; fork into `experiments/NN-<slug>/` via `npm run new`.");
  lines.push("- Erasable TypeScript only (no `enum`, `namespace`, or parameter properties; `import type` for types; `.ts` extensions on relative imports).");
  lines.push("- Frame every finding as options with tradeoffs (avoid declaring winners/losers).");
  lines.push("- Tests (`*.test.ts`) must never call live APIs; use `kit/anthropic/fakes.ts` (`scripted`, `replay`).");
  lines.push("- Verify with `npm run check && npm test`. Do not advance `state/watch-state.json` until reviewed.");
  lines.push("");

  lines.push("## Execution Tracks");
  lines.push("- **Track A (Document & Update Memory):** Follow `.agents/skills/ingest-source/SKILL.md`. Verify exact `path:line` quotes against the upstream checkout/patches below, then update " +
    [
      packet.sources_anchor ? `\`docs/sources.md#${packet.sources_anchor}\`` : null,
      packet.memory_file ? `\`${packet.memory_file}\`` : null,
      "`watch/patterns.md`",
    ]
      .filter(Boolean)
      .join(", ") +
    ".");
  lines.push("- **Track B (Prototype & Test):** Pick one finding below, run its `npm run new` command to fork into `experiments/`, implement the mechanism + offline fake-model tests, run a bounded Haiku comparison if `.env` is present, and record the result in `JOURNAL.md` / `docs/sources.md`.");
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
