// Builder v0/v1 — Stage 2 decision & gap engine + Stage 3 scaffolding (docs/ecosystem.md#roadmap).
//
// Given a `HarnessSituation`, evaluates the Decision Card catalog (`cards.ts`)
// and prints:
//   1. Template recommendation (`templates/tool-loop`, `gated-agent`, or `orchestrator`)
//   2. Per-category picks with guide links, evidence strength, backing runs, and tradeoffs
//   3. The Gap List (every `outside` or `partial` boundary — including model checks
//      whenever a behavior decision runs on a model our lab runs didn't test)
//
// With `--scaffold <dir>` (Builder v1), forks the matched template and generates
// `DECISIONS.md`, `harness.lock.json`, `episodes.ts`, `versions.jsonl`, and
// runnable offline `harness.test.ts`. Zero LLM calls, 100% deterministic.
//
// Usage:
//   npm run builder -- --model claude-haiku-5-5 --worker-model gemma4:e2b-lab16k --tools 8 --turns 8 --terms 346 --trust untrusted --side-effects
//   npm run builder -- --model claude-opus-5-5 --modality vision --tools 6 --turns 70 --world external-process
//   npm run builder -- --from situation.json [--json] [--scaffold <dir>] [--force]
//   npm run builder -- --upgrade <dir> [--episodes <path>] [--min-episodes 10] [--write-lock] [--json]

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  DECISION_CARDS,
  type DecisionCard,
  type DecisionOption,
  type HarnessSituation,
  type Modality,
  type TrustScope,
  type WorldLifetime,
} from "./cards.ts";
import { scaffoldHarness } from "./scaffold.ts";
import { checkHarnessUpgrade, refreshHarnessLockfile, renderUpgradeMarkdown } from "./upgrade.ts";

export type FitLevel = "inside" | "partial" | "outside";

export type BuilderPick = {
  card_id: string;
  category: DecisionCard["category"];
  guide: string;
  question: string;
  picked: DecisionOption;
  alternatives: { id: string; label: string }[];
  fit: FitLevel;
  fit_reasons: string[];
};

export type BuilderGap = {
  card_id: string;
  category: DecisionCard["category"];
  fit: "outside" | "partial";
  kind: "model-check" | "envelope-boundary" | "preliminary-evidence";
  guide: string;
  summary: string;
  suggested_lab_action: string;
};

export type BuilderReport = {
  kind: "builder-v0-report";
  situation: HarnessSituation;
  template: "templates/tool-loop" | "templates/gated-agent" | "templates/orchestrator";
  picks: BuilderPick[];
  gaps: BuilderGap[];
};

/** Evaluate whether `situation` falls `inside`, `partial`, or `outside` an option's tested envelope. */
export function evaluateOptionFit(
  option: DecisionOption,
  situation: HarnessSituation,
): { fit: FitLevel; reasons: string[]; needsModelCheck: string[] } {
  const env = option.tested_envelope;
  const outsideReasons: string[] = [];
  const partialReasons: string[] = [];
  const needsModelCheck: string[] = [];

  // Mechanisms carry over across models; behavior/cost findings require a model check on untested models.
  if (option.strength !== "mechanism") {
    const modelsToCheck = [situation.model, ...(situation.worker_model ? [situation.worker_model] : [])];
    for (const m of modelsToCheck) {
      if (!env.models.includes(m)) {
        needsModelCheck.push(m);
        outsideReasons.push(`model "${m}" not in tested envelope (${env.models.join(", ")})`);
      }
    }
  }

  if (!env.modalities.includes(situation.modality)) {
    outsideReasons.push(`modality "${situation.modality}" not tested (tested: ${env.modalities.join(", ")})`);
  }
  if (env.max_tools !== undefined && situation.tool_count > env.max_tools) {
    outsideReasons.push(`tool_count ${situation.tool_count} exceeds tested max ${env.max_tools}`);
  }
  if (env.max_turns !== undefined && situation.max_turns > env.max_turns) {
    outsideReasons.push(`max_turns ${situation.max_turns} exceeds tested max ${env.max_turns}`);
  }
  if (env.max_terms !== undefined && situation.glossary_terms > env.max_terms) {
    outsideReasons.push(`glossary_terms ${situation.glossary_terms} exceeds tested max ${env.max_terms}`);
  }
  if (env.trust_scopes && !env.trust_scopes.includes(situation.trust_scope)) {
    outsideReasons.push(`trust_scope "${situation.trust_scope}" not in tested envelope (${env.trust_scopes.join(", ")})`);
  }
  if (env.world_lifetimes && !env.world_lifetimes.includes(situation.world_lifetime)) {
    outsideReasons.push(`world_lifetime "${situation.world_lifetime}" not in tested envelope (${env.world_lifetimes.join(", ")})`);
  }

  if (outsideReasons.length > 0) {
    return { fit: "outside", reasons: outsideReasons, needsModelCheck };
  }
  if (option.strength === "preliminary") {
    partialReasons.push(`evidence is preliminary (n < 5); confirm before locking into production`);
    return { fit: "partial", reasons: partialReasons, needsModelCheck };
  }
  return { fit: "inside", reasons: ["within tested envelope"], needsModelCheck };
}

/** Run Builder v0 over `situation` using the Decision Card catalog. */
export function buildRecommendations(
  situation: HarnessSituation,
  cards: readonly DecisionCard[] = DECISION_CARDS,
): BuilderReport {
  const picks: BuilderPick[] = [];
  const gaps: BuilderGap[] = [];

  for (const card of cards) {
    const pickedId = card.pick(situation);
    const picked = card.options.find((o) => o.id === pickedId) ?? card.options[0]!;
    const alternatives = card.options.filter((o) => o.id !== picked.id).map((o) => ({ id: o.id, label: o.label }));
    const { fit, reasons, needsModelCheck } = evaluateOptionFit(picked, situation);

    picks.push({
      card_id: card.id,
      category: card.category,
      guide: card.guide,
      question: card.question,
      picked,
      alternatives,
      fit,
      fit_reasons: reasons,
    });

    if (fit !== "inside") {
      const kind: BuilderGap["kind"] =
        needsModelCheck.length > 0
          ? "model-check"
          : fit === "partial"
            ? "preliminary-evidence"
            : "envelope-boundary";
      const suggested =
        needsModelCheck.length > 0
          ? `Run a 5-run model check on ${needsModelCheck.join(", ")} with ${picked.tested_envelope.models[0] ?? "claude-haiku-5-5"} as in-sweep control (docs/ecosystem.md#how-many-runs-on-which-models).`
          : fit === "partial"
            ? `Promote ${picked.id} from preliminary to an n=5 screen (or n=10 confirmation) before relying on it.`
            : `Open a queue hypothesis testing ${picked.id} at this scale/modality (${reasons.join("; ")}).`;
      gaps.push({
        card_id: card.id,
        category: card.category,
        fit,
        kind,
        guide: card.guide,
        summary: `${picked.label}: ${reasons.join("; ")}`,
        suggested_lab_action: suggested,
      });
    }
  }

  const template: BuilderReport["template"] = situation.worker_model
    ? "templates/orchestrator"
    : situation.has_side_effects || situation.trust_scope === "untrusted"
      ? "templates/gated-agent"
      : "templates/tool-loop";

  return {
    kind: "builder-v0-report",
    situation,
    template,
    picks,
    gaps,
  };
}

export type QueueDraftEnvelope = {
  source: { kind: "lab"; ref: string };
  claim: string;
  expect: string;
  falsified_if: string;
  control: string;
  budget_usd: number;
  estimate_usd: number;
  lands_in: string[];
  detail: string;
};

/**
 * Convert a Builder v0 gap into a pre-registered `npm run queue -- open --from`
 * envelope draft (Stage 2 exit loop: Builder gap -> Lab queue).
 */
export function draftQueueEnvelopeForGap(report: BuilderReport, cardId: string): QueueDraftEnvelope {
  const gap = report.gaps.find((g) => g.card_id === cardId);
  if (!gap) {
    throw new Error(`No gap found for card ${cardId} (available: ${report.gaps.map((g) => g.card_id).join(", ") || "none"})`);
  }
  const pick = report.picks.find((p) => p.card_id === cardId)!;
  const s = report.situation;
  const sitName = s.name ?? `${s.model}${s.worker_model ? `+${s.worker_model}` : ""}`;
  const controlModel = pick.picked.tested_envelope.models[0] ?? "claude-haiku-5-5";
  const targetModel = s.worker_model ?? s.model;

  if (gap.kind === "model-check") {
    return {
      source: { kind: "lab", ref: `builder-v0 gap ${gap.card_id} (${sitName}: model-check on ${targetModel})` },
      claim: `Decision ${gap.card_id} (${pick.picked.label}) holds when transferred from ${controlModel} to ${targetModel} under ${sitName}'s envelope.`,
      expect: `At n = 5 runs per arm (model check screen), ${targetModel} matches ${controlModel} within 15 pp (07e permutation p >= 0.05) on the deciding ${gap.category} scenarios.`,
      falsified_if: `${targetModel} diverges from ${controlModel} by >= 15 pp (p < 0.05) or incurs repeated tool/gate failures, triggering a 10-run confirmation sweep.`,
      control: `${controlModel} running the same deciding cells in the same interleaved sweep`,
      budget_usd: 5,
      estimate_usd: 0.25,
      lands_in: [gap.guide, "scripts/builder/cards.ts", "docs/lab.md"],
      detail: `Generated from Builder v0 gap ${gap.card_id} (${gap.summary}). ${gap.suggested_lab_action}`,
    };
  }

  return {
    source: { kind: "lab", ref: `builder-v0 gap ${gap.card_id} (${sitName}: ${gap.kind})` },
    claim: `${pick.picked.label} (${pick.picked.id}) holds at confirmation sample size (n = 10/arm) for ${sitName}'s situation (${gap.summary}).`,
    expect: `At n = 10 interleaved batches, ${pick.picked.id} outperforms or matches the unguarded/baseline arm on the deciding ${gap.category} metric with 07e permutation p < 0.05 (or equivalence within 5 pp where cost is the trade).`,
    falsified_if: `${pick.picked.id} fails to beat the control arm (p >= 0.05) or introduces regression/overhead beyond the guide's tradeoff bar.`,
    control: `Baseline/unguarded arm for ${gap.category} interleaved in the same sweep`,
    budget_usd: 5,
    estimate_usd: 0.2,
    lands_in: [gap.guide, "scripts/builder/cards.ts", "docs/lab.md"],
    detail: `Generated from Builder v0 gap ${gap.card_id} (${gap.summary}). ${gap.suggested_lab_action}`,
  };
}

/** Render a concise, human-readable Markdown report from Builder v0. */
export function renderBuilderMarkdown(report: BuilderReport): string {
  const s = report.situation;
  const lines: string[] = [];
  lines.push(`# Builder v0 Report${s.name ? `: \`${s.name}\`` : ""}`);
  lines.push("");
  lines.push(`- **Suggested starting template:** \`${report.template}\``);
  lines.push(
    `- **Situation:** model=\`${s.model}\`${s.worker_model ? `, worker=\`${s.worker_model}\`` : ""}, modality=\`${s.modality}\`, tools=\`${s.tool_count}\`, max_turns=\`${s.max_turns}\`, glossary_terms=\`${s.glossary_terms}\`, trust=\`${s.trust_scope}\`, world=\`${s.world_lifetime}\`, side_effects=\`${s.has_side_effects}\``,
  );
  lines.push(`- **Envelope summary:** \`${report.picks.filter((p) => p.fit === "inside").length}/${report.picks.length}\` inside · \`${report.gaps.filter((g) => g.fit === "outside").length}\` outside · \`${report.gaps.filter((g) => g.fit === "partial").length}\` partial`);
  lines.push("");

  lines.push(`## Picks & Evidence`);
  lines.push("");
  lines.push(`| Card | Category | Pick | Strength | Fit | Backing Runs |`);
  lines.push(`|---|---|---|---|---|---|`);
  for (const p of report.picks) {
    lines.push(
      `| \`${p.card_id}\` | [${p.category}](${p.guide}) | ${p.picked.label} | \`${p.picked.strength}\` | **\`${p.fit}\`** | ${p.picked.evidence.join(", ")} |`,
    );
  }
  lines.push("");

  lines.push(`## Gap List (${report.gaps.length} item${report.gaps.length === 1 ? "" : "s"})`);
  lines.push("");
  if (report.gaps.length === 0) {
    lines.push(`None — every decision sits inside the lab's tested envelope.`);
  } else {
    for (const g of report.gaps) {
      lines.push(`- **\`${g.card_id}\` (${g.category}, \`${g.fit}\`, \`${g.kind}\`):** ${g.summary}`);
      lines.push(`  - *Next:* ${g.suggested_lab_action}`);
    }
  }
  lines.push("");
  return `${lines.join("\n")}\n`;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { values } = parseArgs({
    options: {
      from: { type: "string" },
      name: { type: "string" },
      model: { type: "string", default: "claude-haiku-5-5" },
      "worker-model": { type: "string" },
      modality: { type: "string", default: "text" },
      tools: { type: "string", default: "8" },
      turns: { type: "string", default: "8" },
      terms: { type: "string", default: "20" },
      trust: { type: "string", default: "trusted" },
      world: { type: "string", default: "in-memory" },
      "side-effects": { type: "boolean", default: false },
      "queue-draft": { type: "string" },
      scaffold: { type: "string" },
      upgrade: { type: "string" },
      "upgrade-all": { type: "boolean", default: false },
      episodes: { type: "string" },
      "min-episodes": { type: "string" },
      "write-lock": { type: "boolean", default: false },
      force: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
  });

  if (values["upgrade-all"]) {
    const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
    const fieldDir = join(repoRoot, "field");
    const minEpisodes = values["min-episodes"] ? Number.parseInt(values["min-episodes"], 10) : undefined;
    const reports = existsSync(fieldDir)
      ? readdirSync(fieldDir, { withFileTypes: true })
          .filter((e) => e.isDirectory() && existsSync(join(fieldDir, e.name, "harness.lock.json")))
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((e) =>
            checkHarnessUpgrade({
              harnessDir: join(fieldDir, e.name),
              repoRoot,
              ...(minEpisodes !== undefined && !Number.isNaN(minEpisodes) ? { minEpisodes } : {}),
            }),
          )
      : [];
    if (values.json) {
      console.log(JSON.stringify(reports, null, 2));
    } else if (reports.length === 0) {
      console.log("No field/*/harness.lock.json files found.");
    } else {
      for (const r of reports) {
        console.log(renderUpgradeMarkdown(r));
      }
    }
    process.exit(0);
  }

  if (values.upgrade) {
    const minEpisodes = values["min-episodes"] ? Number.parseInt(values["min-episodes"], 10) : undefined;
    const report = checkHarnessUpgrade({
      harnessDir: values.upgrade,
      ...(values.episodes ? { episodesPath: values.episodes } : {}),
      ...(minEpisodes !== undefined && !Number.isNaN(minEpisodes) ? { minEpisodes } : {}),
    });
    if (values["write-lock"]) {
      refreshHarnessLockfile({ harnessDir: values.upgrade });
    }
    if (values.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(renderUpgradeMarkdown(report));
      if (values["write-lock"]) {
        console.log(`Updated ${resolve(values.upgrade, "harness.lock.json")}`);
      }
    }
    process.exit(0);
  }

  const situation: HarnessSituation = values.from
    ? (JSON.parse(readFileSync(values.from, "utf8")) as HarnessSituation)
    : {
        ...(values.name ? { name: values.name } : {}),
        model: values.model!,
        ...(values["worker-model"] ? { worker_model: values["worker-model"] } : {}),
        modality: (values.modality === "vision" ? "vision" : "text") as Modality,
        tool_count: Number.parseInt(values.tools!, 10) || 0,
        max_turns: Number.parseInt(values.turns!, 10) || 8,
        glossary_terms: Number.parseInt(values.terms!, 10) || 0,
        trust_scope: (values.trust === "untrusted" ? "untrusted" : "trusted") as TrustScope,
        world_lifetime: (values.world === "external-process" ? "external-process" : "in-memory") as WorldLifetime,
        has_side_effects: Boolean(values["side-effects"]),
      };

  const report = buildRecommendations(situation);
  if (values.scaffold) {
    const res = scaffoldHarness(report, {
      targetDir: values.scaffold,
      force: Boolean(values.force),
    });
    if (values.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`Scaffolded ${res.template} -> ${res.targetDir}`);
      console.log(`Files (${res.files.length}): ${res.files.join(", ")}`);
      console.log(`Kit hashes locked: ${res.lockfile.kit_files.length} (template commit ${res.lockfile.template_commit})`);
    }
  } else if (values["queue-draft"]) {
    console.log(JSON.stringify(draftQueueEnvelopeForGap(report, values["queue-draft"]), null, 2));
  } else if (values.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(renderBuilderMarkdown(report));
  }
}
