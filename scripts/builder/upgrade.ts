// Builder v1 — Stage 3 PR-gated upgrade & `07i`-style subtraction/ablation checker
// (docs/ecosystem.md#roadmap, docs/ecosystem.md#the-original-brainstorm).
//
// Reads a scaffolded harness's `harness.lock.json` (and optional `episodes.jsonl`
// sidecar) to produce a deterministic upgrade & ablation report:
//   1. Kit drift: hashes `templateKitHashes(lock.template)` against `lock.kit_files`
//   2. Template commits: lists commits touching `lock.template` since `lock.template_commit`
//   3. Decision Card drift: re-evaluates `buildRecommendations(lock.situation)` against `lock.decisions`
//   4. Dead-rule & override check: reads `episodes.jsonl` to flag dead rules (0 denials/warnings
//      across >= minEpisodes) for `07i`-style subtraction/ablation passes and high human-override
//      rates following the fix preference order (deterministic tool/env -> hard hook -> prompt).
//
// Zero LLM calls, 100% deterministic.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type KitHash, templateKitHashes } from "../new.ts";
import { buildRecommendations } from "./builder.ts";
import { DECISION_CARDS, type DecisionCard } from "./cards.ts";
import type { HarnessLockfile } from "./scaffold.ts";

const DEFAULT_ROOT = fileURLToPath(new URL("../..", import.meta.url));

export type KitDriftItem = {
  path: string;
  kind: "changed" | "added" | "removed";
  locked_sha256?: string;
  current_sha256?: string;
};

export type DecisionDriftItem = {
  card_id: string;
  category: string;
  guide: string;
  locked_picked: string;
  current_picked: string;
  locked_fit: string;
  current_fit: string;
  locked_strength: string;
  current_strength: string;
  changes: ("picked" | "fit" | "strength" | "added")[];
};

export type EpisodeRecordLike = {
  ts: string;
  trace_id: string;
  harness_version: string;
  human_override?: {
    kind: "approved" | "rejected" | "corrected" | "steered";
    reason_code: string;
  };
  rule_outcomes: { rule_id: string; outcome: "allowed" | "denied" | "warned" }[];
  verdict?: {
    passed: boolean;
    label?: string;
    held_out_looks?: number;
  };
};

export type AblationSummary = {
  episodes_path: string | null;
  total_episodes: number;
  min_episodes: number;
  sufficient_sample: boolean;
  verdict_passed: number;
  verdict_total: number;
  human_overrides: number;
  override_rate: number;
  high_override_flag: boolean;
  dead_rules: string[];
  active_rules: { rule_id: string; allowed: number; denied: number; warned: number }[];
};

export type UpgradeStatus = "up-to-date" | "upgrade-available" | "ablation-suggested" | "action-needed";

export type UpgradeReport = {
  kind: "builder-v1-upgrade-report";
  harness_dir: string;
  name: string;
  template: HarnessLockfile["template"];
  locked_commit: string;
  current_commit: string;
  template_commits_behind: string[];
  kit_drift: KitDriftItem[];
  decision_drift: DecisionDriftItem[];
  ablation: AblationSummary;
  status: UpgradeStatus;
  recommended_actions: string[];
};

function currentGitHead(repoRoot: string): string {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "unknown";
  }
}

function templateCommitsSince(template: string, lockedCommit: string, repoRoot: string): string[] {
  if (!lockedCommit || lockedCommit === "unknown") return [];
  try {
    const out = execFileSync("git", ["log", "--oneline", `${lockedCommit}..HEAD`, "--", template], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out ? out.split(/\r?\n/).filter(Boolean) : [];
  } catch {
    return [];
  }
}

/** Compare locked `kit_files` against current transitive `kit/` hashes for `template`. */
export function diffKitHashes(locked: readonly KitHash[], current: readonly KitHash[]): KitDriftItem[] {
  const lockedMap = new Map(locked.map((k) => [k.path, k.sha256]));
  const currentMap = new Map(current.map((k) => [k.path, k.sha256]));
  const allPaths = [...new Set([...lockedMap.keys(), ...currentMap.keys()])].sort();

  const drift: KitDriftItem[] = [];
  for (const p of allPaths) {
    const l = lockedMap.get(p);
    const c = currentMap.get(p);
    if (l && c && l !== c) {
      drift.push({ path: p, kind: "changed", locked_sha256: l, current_sha256: c });
    } else if (!l && c) {
      drift.push({ path: p, kind: "added", current_sha256: c });
    } else if (l && !c) {
      drift.push({ path: p, kind: "removed", locked_sha256: l });
    }
  }
  return drift;
}

/** Analyze a PII-free `episodes.jsonl` sidecar for dead rules and high override rates. */
export function analyzeEpisodesForAblation(opts: {
  episodesPath: string | null;
  minEpisodes?: number;
  overrideRateThreshold?: number;
  registeredRuleIds?: readonly string[];
}): AblationSummary {
  const minEpisodes = opts.minEpisodes ?? 10;
  const threshold = opts.overrideRateThreshold ?? 0.2;

  if (!opts.episodesPath || !existsSync(opts.episodesPath)) {
    return {
      episodes_path: opts.episodesPath,
      total_episodes: 0,
      min_episodes: minEpisodes,
      sufficient_sample: false,
      verdict_passed: 0,
      verdict_total: 0,
      human_overrides: 0,
      override_rate: 0,
      high_override_flag: false,
      dead_rules: [],
      active_rules: [],
    };
  }

  const records = readFileSync(opts.episodesPath, "utf8")
    .split(/\r?\n/)
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as EpisodeRecordLike);

  const ruleMap = new Map<string, { allowed: number; denied: number; warned: number }>();
  for (const id of opts.registeredRuleIds ?? []) {
    ruleMap.set(id, { allowed: 0, denied: 0, warned: 0 });
  }

  let verdictPassed = 0;
  let verdictTotal = 0;
  let humanOverrides = 0;

  for (const r of records) {
    if (r.verdict) {
      verdictTotal += 1;
      if (r.verdict.passed) verdictPassed += 1;
    }
    if (r.human_override) humanOverrides += 1;
    for (const ro of r.rule_outcomes ?? []) {
      const b = ruleMap.get(ro.rule_id) ?? { allowed: 0, denied: 0, warned: 0 };
      b[ro.outcome] += 1;
      ruleMap.set(ro.rule_id, b);
    }
  }

  const allRules = [...ruleMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([rule_id, c]) => ({ rule_id, ...c }));

  const sufficientSample = records.length >= minEpisodes;
  const deadRules = sufficientSample
    ? allRules.filter((r) => r.denied === 0 && r.warned === 0).map((r) => r.rule_id)
    : [];
  const activeRules = allRules.filter((r) => r.denied > 0 || r.warned > 0);
  const overrideRate = records.length > 0 ? humanOverrides / records.length : 0;

  return {
    episodes_path: opts.episodesPath,
    total_episodes: records.length,
    min_episodes: minEpisodes,
    sufficient_sample: sufficientSample,
    verdict_passed: verdictPassed,
    verdict_total: verdictTotal,
    human_overrides: humanOverrides,
    override_rate: overrideRate,
    high_override_flag: sufficientSample && overrideRate >= threshold,
    dead_rules: deadRules,
    active_rules: activeRules,
  };
}

const REL_IMPORT_RE = /(?:import|export)\s+(?:type\s+)?(?:[^'";]+?\s+from\s+)?["'](\.\.?\/[^"']+)["']/g;

function shortSha(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

/**
 * Compute transitive `kit/` file hashes for both `templateRel` and any direct
 * non-test `.ts` files inside `harnessDir`, so field harnesses importing extra
 * `kit/` modules (e.g. `kit/anthropic/usage.ts`, `kit/ollama/model.ts`) are
 * tracked for upstream drift.
 */
export function harnessKitHashes(harnessDir: string, templateRel: string, repoRoot: string): KitHash[] {
  const byPath = new Map<string, string>();
  for (const h of templateKitHashes(templateRel, repoRoot)) {
    byPath.set(h.path, h.sha256);
  }
  if (!existsSync(harnessDir)) {
    return [...byPath.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([path, sha256]) => ({ path, sha256 }));
  }

  const stack: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === "runs" || entry.name === "state") continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
        const rel = relative(repoRoot, full).replaceAll("\\", "/");
        if (!rel.startsWith("..")) stack.push(rel);
      }
    }
  };
  walk(harnessDir);

  const seen = new Set<string>();
  while (stack.length > 0) {
    const file = stack.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const abs = join(repoRoot, file);
    if (!existsSync(abs)) continue;
    const src = readFileSync(abs, "utf8");
    if (file.startsWith("kit/") && !byPath.has(file)) {
      byPath.set(file, shortSha(src));
    }
    for (const m of src.matchAll(REL_IMPORT_RE)) {
      const target = posix.normalize(posix.join(posix.dirname(file), m[1]!));
      if (!seen.has(target) && !target.startsWith("..")) stack.push(target);
    }
  }

  return [...byPath.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([path, sha256]) => ({ path, sha256 }));
}

/** Check a scaffolded harness directory for kit/template/decision drift and dead-rule ablations. */
export function checkHarnessUpgrade(opts: {
  harnessDir: string;
  repoRoot?: string;
  episodesPath?: string;
  minEpisodes?: number;
  registeredRuleIds?: readonly string[];
  cards?: readonly DecisionCard[];
  currentKitHashes?: readonly KitHash[];
  templateCommits?: readonly string[];
}): UpgradeReport {
  const repoRoot = resolve(opts.repoRoot ?? DEFAULT_ROOT);
  const harnessDir = resolve(opts.harnessDir);
  const lockPath = join(harnessDir, "harness.lock.json");
  if (!existsSync(lockPath)) {
    throw new Error(`Missing ${lockPath} (is "${harnessDir}" a Builder v1 scaffolded harness?)`);
  }

  const lock = JSON.parse(readFileSync(lockPath, "utf8")) as HarnessLockfile;
  if (lock.schema_version !== 1) {
    throw new Error(`Unsupported harness.lock.json schema_version: ${String(lock.schema_version)}`);
  }

  const currentKit = opts.currentKitHashes ?? harnessKitHashes(harnessDir, lock.template, repoRoot);
  const kitDrift = diffKitHashes(lock.kit_files, currentKit);
  const templateCommits = opts.templateCommits
    ? [...opts.templateCommits]
    : templateCommitsSince(lock.template, lock.template_commit, repoRoot);

  const liveReport = buildRecommendations(lock.situation, opts.cards ?? DECISION_CARDS);
  const lockedDecMap = new Map(lock.decisions.map((d) => [d.card_id, d]));
  const decisionDrift: DecisionDriftItem[] = [];

  for (const p of liveReport.picks) {
    const prev = lockedDecMap.get(p.card_id);
    if (!prev) {
      decisionDrift.push({
        card_id: p.card_id,
        category: p.category,
        guide: p.guide,
        locked_picked: "(none)",
        current_picked: p.picked.id,
        locked_fit: "none",
        current_fit: p.fit,
        locked_strength: "none",
        current_strength: p.picked.strength,
        changes: ["added"],
      });
      continue;
    }
    const changes: ("picked" | "fit" | "strength" | "added")[] = [];
    if (prev.picked !== p.picked.id) changes.push("picked");
    if (prev.fit !== p.fit) changes.push("fit");
    if (prev.strength !== p.picked.strength) changes.push("strength");
    if (changes.length > 0) {
      decisionDrift.push({
        card_id: p.card_id,
        category: p.category,
        guide: p.guide,
        locked_picked: prev.picked,
        current_picked: p.picked.id,
        locked_fit: prev.fit,
        current_fit: p.fit,
        locked_strength: prev.strength,
        current_strength: p.picked.strength,
        changes,
      });
    }
  }

  const resolvedEpisodes =
    opts.episodesPath ??
    (existsSync(join(harnessDir, "episodes.jsonl"))
      ? join(harnessDir, "episodes.jsonl")
      : existsSync(join(harnessDir, "state", "episodes.jsonl"))
        ? join(harnessDir, "state", "episodes.jsonl")
        : null);

  const ablation = analyzeEpisodesForAblation({
    episodesPath: resolvedEpisodes,
    ...(opts.minEpisodes !== undefined ? { minEpisodes: opts.minEpisodes } : {}),
    ...(opts.registeredRuleIds !== undefined ? { registeredRuleIds: opts.registeredRuleIds } : {}),
  });

  const hasUpgrade = kitDrift.length > 0 || templateCommits.length > 0 || decisionDrift.length > 0;
  const hasAblation = ablation.dead_rules.length > 0 || ablation.high_override_flag;

  const status: UpgradeStatus =
    hasUpgrade && hasAblation
      ? "action-needed"
      : hasUpgrade
        ? "upgrade-available"
        : hasAblation
          ? "ablation-suggested"
          : "up-to-date";

  const actions: string[] = [];
  if (kitDrift.length > 0) {
    actions.push(
      `Review ${kitDrift.length} drifted kit/ file(s) (${kitDrift.map((k) => `${k.path} [${k.kind}]`).join(", ")}), re-run offline harness tests, and log an "upstream" or "lab-upgrade" entry in versions.jsonl.`,
    );
  }
  if (templateCommits.length > 0) {
    actions.push(
      `Inspect ${templateCommits.length} commit(s) to ${lock.template} since ${lock.template_commit} (git log ${lock.template_commit}..HEAD -- ${lock.template}).`,
    );
  }
  if (decisionDrift.length > 0) {
    actions.push(
      `Re-check ${decisionDrift.length} drifted Decision Card(s) (${decisionDrift.map((d) => `${d.card_id}: ${d.changes.join("/")}`).join(", ")}) and update DECISIONS.md in a PR with the eval gate.`,
    );
  }
  if (ablation.dead_rules.length > 0) {
    actions.push(
      `Run a 07i-style subtraction/ablation pass on ${ablation.dead_rules.length} dead rule(s) (${ablation.dead_rules.join(", ")}) with 0 denials/warnings across ${ablation.total_episodes} episodes before removing them.`,
    );
  }
  if (ablation.high_override_flag) {
    actions.push(
      `Human override rate is ${(ablation.override_rate * 100).toFixed(1)}% (${ablation.human_overrides}/${ablation.total_episodes}); apply fix preference order: deterministic tool/env fix -> hard hook -> prompt line.`,
    );
  }
  if (actions.length === 0) {
    actions.push("No upgrades or ablations needed — harness is in sync with kit/, template, and Decision Cards.");
  }

  return {
    kind: "builder-v1-upgrade-report",
    harness_dir: harnessDir,
    name: lock.name,
    template: lock.template,
    locked_commit: lock.template_commit,
    current_commit: currentGitHead(repoRoot),
    template_commits_behind: templateCommits,
    kit_drift: kitDrift,
    decision_drift: decisionDrift,
    ablation,
    status,
    recommended_actions: actions,
  };
}

/** Refresh `harness.lock.json` to current kit hashes, template commit, and Decision Cards after applying a PR-gated upgrade. */
export function refreshHarnessLockfile(opts: {
  harnessDir: string;
  repoRoot?: string;
  cards?: readonly DecisionCard[];
}): HarnessLockfile {
  const repoRoot = resolve(opts.repoRoot ?? DEFAULT_ROOT);
  const harnessDir = resolve(opts.harnessDir);
  const lockPath = join(harnessDir, "harness.lock.json");
  const lock = JSON.parse(readFileSync(lockPath, "utf8")) as HarnessLockfile;
  const liveReport = buildRecommendations(lock.situation, opts.cards ?? DECISION_CARDS);
  const updated: HarnessLockfile = {
    ...lock,
    template_commit: currentGitHead(repoRoot),
    template_dirty: false,
    kit_files: harnessKitHashes(harnessDir, lock.template, repoRoot),
    decisions: liveReport.picks.map((p) => ({
      card_id: p.card_id,
      category: p.category,
      picked: p.picked.id,
      strength: p.picked.strength,
      fit: p.fit,
      guide: p.guide,
    })),
  };
  writeFileSync(lockPath, `${JSON.stringify(updated, null, 2)}\n`, "utf8");
  return updated;
}

/** Render a concise Markdown PR-gated upgrade & ablation report. */
export function renderUpgradeMarkdown(report: UpgradeReport): string {
  const lines: string[] = [
    `# Builder v1 Upgrade & Ablation Report: \`${report.name}\``,
    "",
    `- **Status:** \`${report.status}\``,
    `- **Template:** \`${report.template}\` (locked \`${report.locked_commit}\`, repo HEAD \`${report.current_commit}\`, \`${report.template_commits_behind.length}\` commit(s) behind)`,
    `- **Kit drift:** \`${report.kit_drift.length}\` file(s) · **Decision drift:** \`${report.decision_drift.length}\` card(s)`,
    `- **Episodes sidecar:** \`${report.ablation.total_episodes}\` episode(s) (min \`${report.ablation.min_episodes}\` for ablation; \`${report.ablation.dead_rules.length}\` dead rule(s), \`${(report.ablation.override_rate * 100).toFixed(1)}%\` human override rate)`,
    "",
    "## Recommended Actions",
    "",
  ];
  for (const a of report.recommended_actions) {
    lines.push(`- ${a}`);
  }

  if (report.kit_drift.length > 0) {
    lines.push("", "## Kit Drift", "", "| File | Change | Locked | Current |", "|---|---|---|---|");
    for (const k of report.kit_drift) {
      lines.push(`| \`${k.path}\` | \`${k.kind}\` | \`${k.locked_sha256 ?? "—"}\` | \`${k.current_sha256 ?? "—"}\` |`);
    }
  }

  if (report.decision_drift.length > 0) {
    lines.push("", "## Decision Card Drift", "", "| Card | Category | Changes | Locked | Current |", "|---|---|---|---|---|");
    for (const d of report.decision_drift) {
      lines.push(
        `| \`${d.card_id}\` | ${d.category} | \`${d.changes.join(", ")}\` | \`${d.locked_picked}\` (\`${d.locked_fit}\`, \`${d.locked_strength}\`) | \`${d.current_picked}\` (\`${d.current_fit}\`, \`${d.current_strength}\`) |`,
      );
    }
  }

  if (report.ablation.dead_rules.length > 0) {
    lines.push("", "## `07i` Subtraction / Dead-Rule Candidates", "");
    for (const ruleId of report.ablation.dead_rules) {
      lines.push(`- \`${ruleId}\` — \`0\` denials and \`0\` warnings across \`${report.ablation.total_episodes}\` episodes`);
    }
  }

  lines.push("");
  return lines.join("\n");
}
