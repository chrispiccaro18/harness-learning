// Eval harness for the watch triage prompt (Lesson 07 style):
// grades triage verdicts against a balanced golden fixture (must_flag vs. must_skip)
// and records raw traces to traces/raw/ so runs can be replayed and inspected.
//
// Usage:
//   npm run watch:eval
//   MODEL=claude-sonnet-5-5 npm run watch:eval

import { mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { client, main, MODEL } from "../../kit/anthropic/client.ts";
import { realModel, recording } from "../../kit/anthropic/fakes.ts";
import { OLLAMA_HOST, ollamaModel } from "../../kit/ollama/model.ts";
import { loadRepoBaselineContext, triageRepoSignals } from "./triage.ts";
import type { CollectedRepoSignals, RepoTriageResult, Tier2Dossier, WatchDefaults, Watchlist } from "./types.ts";

export interface TriageEvalRubric {
  min_recall: number;
  max_false_positives: number;
  must_flag: string[];
  acceptable_flag?: string[];
  must_skip: string[];
}

export interface TriageEvalFixture {
  name: string;
  description: string;
  rubric: TriageEvalRubric;
  signals: CollectedRepoSignals;
  dossier?: Tier2Dossier;
}

export interface TriageEvalScore {
  passed: boolean;
  recall: number;
  flagged_must_flag: string[];
  missed_must_flag: string[];
  false_positives: string[];
  ungrounded_ids: string[];
  actionable_ids: string[];
}

export function gradeTriage(
  triage: RepoTriageResult,
  rubric: TriageEvalRubric,
  validInputIds?: ReadonlySet<string>,
): TriageEvalScore {
  const actionable = triage.items.filter((i) => i.verdict === "revisit" || i.verdict === "new-idea");
  const actionableIds = actionable.map((i) => i.id);
  const actionableSet = new Set(actionableIds);

  const flaggedMustFlag = rubric.must_flag.filter((id) => actionableSet.has(id));
  const missedMustFlag = rubric.must_flag.filter((id) => !actionableSet.has(id));
  const falsePositives = rubric.must_skip.filter((id) => actionableSet.has(id));
  const ungroundedIds = validInputIds
    ? triage.items.map((i) => i.id).filter((id) => !validInputIds.has(id))
    : [];

  const recall = rubric.must_flag.length === 0 ? 1 : flaggedMustFlag.length / rubric.must_flag.length;
  const passed =
    recall >= rubric.min_recall &&
    falsePositives.length <= rubric.max_false_positives &&
    ungroundedIds.length === 0;

  return {
    passed,
    recall,
    flagged_must_flag: flaggedMustFlag,
    missed_must_flag: missedMustFlag,
    false_positives: falsePositives,
    ungrounded_ids: ungroundedIds,
    actionable_ids: actionableIds,
  };
}

export function collectFixtureInputIds(fixture: TriageEvalFixture): Set<string> {
  const ids = new Set<string>();
  for (const c of fixture.dossier?.untruncated_commits ?? []) ids.add(`commit:${c.sha}`);
  for (const f of fixture.signals.code?.watched_files ?? []) ids.add(`code:${f.filename}`);
  for (const r of fixture.signals.releases) ids.add(`release:${r.tag_name}`);
  for (const p of fixture.signals.prs) ids.add(`pr:#${p.number}`);
  for (const i of fixture.signals.issues) ids.add(`issue:#${i.number}`);
  return ids;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const ROOT = fileURLToPath(new URL("../..", import.meta.url));
  const { values } = parseArgs({
    options: {
      fixture: { type: "string", default: join(ROOT, "watch", "eval", "opencode-sample.json") },
      watchlist: { type: "string", default: join(ROOT, "watch", "watchlist.json") },
      ollama: { type: "string" },
      "ollama-host": { type: "string" },
    },
  });

  main(async () => {
    const fixture = JSON.parse(readFileSync(values.fixture!, "utf8")) as TriageEvalFixture;
    const watchlist = JSON.parse(readFileSync(values.watchlist!, "utf8")) as Watchlist;
    const defaults: WatchDefaults = watchlist.defaults;

    const traceDir = join(ROOT, "traces", "raw");
    mkdirSync(traceDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const targetModel = values.ollama ?? MODEL;
    const useOllama = Boolean(values.ollama);
    const ollamaHost = values["ollama-host"] ?? OLLAMA_HOST;
    const traceFile = join(traceDir, `watch-eval-${fixture.name}-${targetModel.replace(/[^a-z0-9._-]+/gi, "_")}-${stamp}.jsonl`);

    const base = useOllama ? ollamaModel({ host: ollamaHost, model: targetModel }) : realModel(client);
    const model = recording(base, traceFile, {
      env: { kind: "watch-eval", model: targetModel, provider: useOllama ? "ollama" : "anthropic", script: "scripts/watch/eval-triage.ts" },
    });

    console.log(`Evaluating triage on fixture "${fixture.name}" with ${targetModel}${useOllama ? ` (${ollamaHost})` : ""}...`);
    const baseline = loadRepoBaselineContext(ROOT, fixture.signals.repo);
    const t0 = Date.now();
    const triage = await triageRepoSignals({
      model,
      modelName: targetModel,
      signals: fixture.signals,
      baselineContext: baseline,
      defaults,
      ...(fixture.dossier ? { dossier: fixture.dossier } : {}),
      ...(useOllama ? { jsonFallbackPrompt: true } : {}),
    });
    const wallS = ((Date.now() - t0) / 1000).toFixed(1);

    const validIds = collectFixtureInputIds(fixture);
    const score = gradeTriage(triage, fixture.rubric, validIds);

    console.log(
      `Result: ${score.passed ? "PASS" : "FAIL"} | recall=${score.flagged_must_flag.length}/${fixture.rubric.must_flag.length} (${(score.recall * 100).toFixed(0)}%) | false_positives=${score.false_positives.length} | ungrounded_ids=${score.ungrounded_ids.length} | wall=${wallS}s | cost=$${triage.cost_usd.toFixed(4)}`,
    );
    console.log(`  flagged: ${score.actionable_ids.join(", ") || "(none)"}`);
    if (score.missed_must_flag.length > 0) console.log(`  missed must_flag: ${score.missed_must_flag.join(", ")}`);
    if (score.false_positives.length > 0) console.log(`  false positives: ${score.false_positives.join(", ")}`);
    if (score.ungrounded_ids.length > 0) console.log(`  ungrounded IDs: ${score.ungrounded_ids.join(", ")}`);
    console.log(`  trace: traces/raw/${traceFile.split("/").pop()}`);

    if (!score.passed) process.exitCode = 1;
  });
}
