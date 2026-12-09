// Monitor external harness repos with a 3-tier escalation pipeline:
//   Tier 0 (quiet):  below threshold -> skip
//   Tier 1 (digest): filtered code/releases/PRs/issues -> LLM-readable digest (.md + .json)
//   Tier 2 (dossier): score >= threshold, compare truncated, or actionable triage ->
//                     local blobless git mirror diff + top PR files + agent handoff dossier
//
// Usage:
//   npm run watch                             # dry-run all watched repos (no cursor advance)
//   npm run watch -- --repo opencode          # check one repo
//   npm run watch -- --no-triage              # deterministic filter + dossier only (free)
//   npm run watch -- --no-dossier             # skip Tier-2 git mirror / dossier generation
//   npm run watch -- --advance                # advance cursors & append to watch/history.jsonl
//   npm run watch -- --out scratch/digest.md  # custom digest output path

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { client, main, MODEL } from "../kit/anthropic/client.ts";
import { realModel, recording } from "../kit/anthropic/fakes.ts";
import { OLLAMA_HOST, ollamaModel } from "../kit/ollama/model.ts";
import { collectRepoSignals, nextCursorFromSignals } from "./watch/collect.ts";
import { loadSettledIds } from "./watch/decisions.ts";
import { buildTier2Dossier, renderDossierMarkdown } from "./watch/dossier.ts";
import { determineEscalationTier } from "./watch/filter.ts";
import { createGitMirrorClient } from "./watch/git-mirror.ts";
import { createGhClient } from "./watch/github.ts";
import { buildHandoffPacket, renderHandoffMarkdown } from "./watch/handoff.ts";
import { buildDigestJson, renderDigest } from "./watch/render.ts";
import { hasAnySignal, loadRepoBaselineContext, triageRepoSignals } from "./watch/triage.ts";
import type { RepoDigest, WatchHistoryEntry, Watchlist, WatchState } from "./watch/types.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

const { values } = parseArgs({
  options: {
    repo: { type: "string" },
    "no-triage": { type: "boolean", default: false },
    "no-dossier": { type: "boolean", default: false },
    advance: { type: "boolean", default: false },
    out: { type: "string" },
    "work-dir": { type: "string" },
    "shadow-ollama": { type: "string" },
    "ollama-host": { type: "string" },
    watchlist: { type: "string", default: join(ROOT, "watch", "watchlist.json") },
    state: { type: "string" },
    history: { type: "string" },
    decisions: { type: "string", default: join(ROOT, "watch", "decisions.jsonl") },
  },
});

main(async () => {
  const workDir = values["work-dir"] ?? process.env.OBSERVATORY_DIR ?? ROOT;
  const watchlistPath = values.watchlist!;
  const statePath = values.state ?? join(workDir, "state", "watch-state.json");
  const historyPath = values.history ?? (workDir === ROOT ? join(ROOT, "watch", "history.jsonl") : join(workDir, "state", "history.jsonl"));
  const decisionsPath = values.decisions!;
  const watchlist = JSON.parse(readFileSync(watchlistPath, "utf8")) as Watchlist;
  const state: WatchState = existsSync(statePath)
    ? (JSON.parse(readFileSync(statePath, "utf8")) as WatchState)
    : { repos: {} };

  const selected = values.repo
    ? watchlist.repos.filter((r) => r.name === values.repo || r.repo === values.repo)
    : watchlist.repos;

  if (selected.length === 0) {
    const names = watchlist.repos.map((r) => r.name).join(", ");
    console.error(`No repo matched --repo=${values.repo}. Available: ${names}`);
    process.exitCode = 1;
    return;
  }

  const gh = createGhClient();
  const gitMirror = createGitMirrorClient(join(workDir, "state", "mirrors"));
  const now = new Date();
  const generatedAt = now.toISOString();
  const canTriage = !values["no-triage"] && Boolean(process.env.ANTHROPIC_API_KEY);
  const baseModel = canTriage ? realModel(client) : undefined;
  const shadowOllamaName = values["shadow-ollama"] ?? process.env.WATCH_SHADOW_OLLAMA_MODEL?.trim() ?? undefined;
  const shadowOllamaHost = values["ollama-host"] ?? process.env.OLLAMA_HOST ?? process.env.OLLAMA_FRANCE_URL ?? OLLAMA_HOST;
  const shadowModel = !values["no-triage"] && shadowOllamaName ? ollamaModel({ host: shadowOllamaHost, model: shadowOllamaName }) : undefined;
  const traceStamp = generatedAt.replace(/[:.]/g, "-");

  const digests: RepoDigest[] = [];
  const historyEntries: WatchHistoryEntry[] = [];
  type ShadowComparison = {
    repo: string;
    primary_model: string;
    shadow_model: string;
    primary_wall_s: number;
    shadow_wall_s: number;
    primary_cost_usd: number;
    primary_actionable: string[];
    shadow_actionable: string[];
    overlap: string[];
    primary_only: string[];
    shadow_only: string[];
    shadow_error?: string;
  };
  const shadowComparisons: ShadowComparison[] = [];
  let failedRepos = 0;

  for (const repo of selected) {
    console.log(`Checking ${repo.repo} (${repo.branch})...`);
    try {
      const prevCursor = state.repos[repo.repo];
      const settledIds = loadSettledIds(decisionsPath, repo.repo);
      const signals = collectRepoSignals(gh, repo, prevCursor, watchlist.defaults, now);

      const codeFiles = signals.code?.watched_files.length ?? 0;
      const ahead = signals.code?.ahead_by ?? 0;
      console.log(
        `  ${signals.base_sha.slice(0, 7)}..${signals.head_sha.slice(0, 7)}: score=${signals.total_score}, ${ahead} commits, ${codeFiles} watched files, ${signals.releases.length} releases, ${signals.prs.length} PRs, ${signals.issues.length} issues`,
      );

      // If deterministic score or Compare truncation already triggers Tier 2,
      // build the blobless git dossier FIRST so LLM triage sees the untruncated
      // subsystem + commit map instead of a 300-file truncated compare slice.
      const preTier = determineEscalationTier(signals, null, watchlist.defaults);
      let dossier = undefined;
      let dossierRelPath: string | undefined;
      let dossierJsonRelPath: string | undefined;

      const writeDossier = (triggers: string[]) => {
        console.log(`  Building Tier-2 deep dossier (blobless git mirror + top PR files)...`);
        const built = buildTier2Dossier({
          signals,
          triggers,
          gh,
          gitMirror,
          defaults: watchlist.defaults,
        });
        const slug = `${repo.name}-${signals.base_sha.slice(0, 7)}..${signals.head_sha.slice(0, 7)}`;
        const dossierDir = join(workDir, "scratch", "dossiers");
        mkdirSync(dossierDir, { recursive: true });
        const mdPath = join(dossierDir, `${slug}.md`);
        const jsonPath = join(dossierDir, `${slug}.json`);
        writeFileSync(mdPath, renderDossierMarkdown(built), "utf8");
        writeFileSync(jsonPath, JSON.stringify(built, null, 2) + "\n", "utf8");
        dossierRelPath = relative(workDir, mdPath);
        dossierJsonRelPath = relative(workDir, jsonPath);
        console.log(
          `  Wrote dossier: ${dossierRelPath} (${built.untruncated_commits.length} watched commits across ${built.subsystems.length} subsystems)`,
        );
        return built;
      };

      if (preTier.tier === 2 && !values["no-dossier"]) {
        dossier = writeDossier(preTier.reasons);
        // If the untruncated mirror found watched commits, the Compare-only drift warning was just 300-file truncation.
        if (dossier.untruncated_commits.length > 0 && signals.code?.drift_warning) {
          delete signals.code.drift_warning;
        }
      }

      let triage = null;
      let triageSkippedReason: string | undefined;

      if (!hasAnySignal(signals) || signals.total_score < watchlist.defaults.tier1_min_score) {
        triageSkippedReason = "below tier1 threshold";
      } else if (values["no-triage"]) {
        triageSkippedReason = "--no-triage";
      } else if (!baseModel) {
        triageSkippedReason = "no ANTHROPIC_API_KEY";
      } else {
        console.log(`  Triaging with ${MODEL}${dossier ? " (using untruncated Tier-2 dossier)" : ""}...`);
        const traceDir = join(workDir, "traces", "raw");
        mkdirSync(traceDir, { recursive: true });
        const traceFile = join(traceDir, `watch-${repo.name}-${traceStamp}.jsonl`);
        const model = recording(baseModel, traceFile, {
          env: { kind: "watch-triage", model: MODEL, script: "scripts/watch-repos.ts", repo: repo.repo },
        });
        const baseline = loadRepoBaselineContext(ROOT, repo);
        const tPrimary0 = Date.now();
        triage = await triageRepoSignals({
          model,
          modelName: MODEL,
          signals,
          baselineContext: baseline,
          defaults: watchlist.defaults,
          ...(dossier ? { dossier } : {}),
          ...(settledIds.size > 0 ? { settledIds } : {}),
        });
        const primaryWallS = Math.round((Date.now() - tPrimary0) / 100) / 10;
        console.log(
          `  Triage done: ${triage.items.length} items (in=${triage.input_tokens}, out=${triage.output_tokens}, $${triage.cost_usd.toFixed(4)}, ${primaryWallS}s, trace=${relative(workDir, traceFile)})`,
        );

        if (shadowModel && shadowOllamaName) {
          const tShadow0 = Date.now();
          const primaryAct = triage.items.filter((i) => i.verdict === "revisit" || i.verdict === "new-idea").map((i) => i.id);
          try {
            const shadowTrace = join(traceDir, `watch-shadow-${repo.name}-${traceStamp}.jsonl`);
            const sModel = recording(shadowModel, shadowTrace, {
              env: { kind: "watch-triage-shadow", model: shadowOllamaName, provider: "ollama", repo: repo.repo },
            });
            const shadowTriage = await triageRepoSignals({
              model: sModel,
              modelName: shadowOllamaName,
              signals,
              baselineContext: baseline,
              defaults: watchlist.defaults,
              ...(dossier ? { dossier } : {}),
              ...(settledIds.size > 0 ? { settledIds } : {}),
              jsonFallbackPrompt: true,
            });
            const shadowWallS = Math.round((Date.now() - tShadow0) / 100) / 10;
            const shadowAct = shadowTriage.items.filter((i) => i.verdict === "revisit" || i.verdict === "new-idea").map((i) => i.id);
            const pSet = new Set(primaryAct);
            const sSet = new Set(shadowAct);
            const overlap = primaryAct.filter((id) => sSet.has(id));
            const primaryOnly = primaryAct.filter((id) => !sSet.has(id));
            const shadowOnly = shadowAct.filter((id) => !pSet.has(id));
            shadowComparisons.push({
              repo: repo.repo,
              primary_model: MODEL,
              shadow_model: shadowOllamaName,
              primary_wall_s: primaryWallS,
              shadow_wall_s: shadowWallS,
              primary_cost_usd: triage.cost_usd,
              primary_actionable: primaryAct,
              shadow_actionable: shadowAct,
              overlap,
              primary_only: primaryOnly,
              shadow_only: shadowOnly,
            });
            console.log(
              `  Shadow (${shadowOllamaName}): ${shadowAct.length} actionable (${shadowWallS}s) | overlap=${overlap.length} primary_only=${primaryOnly.length} shadow_only=${shadowOnly.length}`,
            );
          } catch (shadowErr) {
            const shadowWallS = Math.round((Date.now() - tShadow0) / 100) / 10;
            const msg = shadowErr instanceof Error ? shadowErr.message : String(shadowErr);
            shadowComparisons.push({
              repo: repo.repo,
              primary_model: MODEL,
              shadow_model: shadowOllamaName,
              primary_wall_s: primaryWallS,
              shadow_wall_s: shadowWallS,
              primary_cost_usd: triage.cost_usd,
              primary_actionable: primaryAct,
              shadow_actionable: [],
              overlap: [],
              primary_only: primaryAct,
              shadow_only: [],
              shadow_error: msg,
            });
            console.error(`  Shadow (${shadowOllamaName}) failed (${shadowWallS}s): ${msg}`);
          }
        }
      }

      const { tier, reasons } = determineEscalationTier(signals, triage, watchlist.defaults);
      console.log(`  Escalation: Tier ${tier} (${reasons.join("; ")})`);

      // If triage upgraded a Tier-1 repo to Tier-2, build the dossier now.
      if (tier === 2 && !dossier && !values["no-dossier"]) {
        dossier = writeDossier(reasons);
      }

      // If triage flagged actionable findings, write a self-contained Agent Handoff Packet
      // with inline `git show` patches and Harness Lab integration/test targets.
      let handoffRelPath: string | undefined;
      let handoffJsonRelPath: string | undefined;
      if (triage) {
        const packet = buildHandoffPacket({
          signals,
          triage,
          ...(dossier ? { dossier } : {}),
          ...(dossierRelPath ? { dossierPath: dossierRelPath } : {}),
          gh,
          gitMirror,
          ...(settledIds.size > 0 ? { settledIds } : {}),
        });
        if (packet) {
          const slug = `${repo.name}-${signals.base_sha.slice(0, 7)}..${signals.head_sha.slice(0, 7)}`;
          const handoffDir = join(workDir, "scratch", "handoffs");
          mkdirSync(handoffDir, { recursive: true });
          const mdPath = join(handoffDir, `${slug}.md`);
          const jsonPath = join(handoffDir, `${slug}.json`);
          writeFileSync(mdPath, renderHandoffMarkdown(packet), "utf8");
          writeFileSync(jsonPath, JSON.stringify(packet, null, 2) + "\n", "utf8");
          handoffRelPath = relative(workDir, mdPath);
          handoffJsonRelPath = relative(workDir, jsonPath);
          console.log(
            `  Wrote handoff packet: ${handoffRelPath} (${packet.findings.length} actionable finding(s))`,
          );
        }
      }

      digests.push({
        signals,
        escalation_tier: tier,
        escalation_reasons: reasons,
        triage,
        ...(triageSkippedReason ? { triage_skipped_reason: triageSkippedReason } : {}),
        ...(dossierRelPath ? { dossier_path: dossierRelPath, dossier_json_path: dossierJsonRelPath } : {}),
        ...(handoffRelPath ? { handoff_path: handoffRelPath, handoff_json_path: handoffJsonRelPath } : {}),
      });

      if (values.advance) {
        state.repos[repo.repo] = nextCursorFromSignals(signals, prevCursor);
        historyEntries.push({
          date: generatedAt.slice(0, 10),
          repo: repo.repo,
          name: repo.name,
          branch: repo.branch,
          base_sha: signals.base_sha.slice(0, 7),
          head_sha: signals.head_sha.slice(0, 7),
          tier,
          total_score: signals.total_score,
          commits_ahead: ahead,
          watched_files: codeFiles,
          subsystems: (signals.code?.subsystems ?? []).map((s) => s.name),
          top_prs: signals.prs.slice(0, 3).map((p) => p.number),
          top_issues: signals.issues.slice(0, 3).map((i) => i.number),
          triage_revisit: triage?.items.filter((i) => i.verdict === "revisit").length ?? 0,
          triage_new_idea: triage?.items.filter((i) => i.verdict === "new-idea").length ?? 0,
          pattern_tags: [...new Set((triage?.items ?? []).map((i) => i.pattern_tag).filter((t): t is string => Boolean(t)))],
        });
      }
    } catch (err) {
      failedRepos += 1;
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`  ERROR checking ${repo.repo}: ${msg}`);
    }
  }

  if (failedRepos > 0 && digests.length === 0) {
    process.exitCode = 1;
    return;
  }

  const defaultDigestName = values.repo
    ? `${generatedAt.slice(0, 10)}-${selected[0]!.name}.md`
    : `${generatedAt.slice(0, 10)}.md`;
  const outPath = values.out ?? join(workDir, "scratch", "digests", defaultDigestName);
  const jsonOutPath = outPath.endsWith(".md") ? outPath.slice(0, -3) + ".json" : outPath + ".json";
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, renderDigest(digests, { generatedAt, advanced: Boolean(values.advance) }), "utf8");
  writeFileSync(
    jsonOutPath,
    JSON.stringify(buildDigestJson(digests, { generatedAt, advanced: Boolean(values.advance) }), null, 2) + "\n",
    "utf8",
  );

  if (shadowComparisons.length > 0) {
    const cmpDir = join(workDir, "scratch", "comparisons");
    mkdirSync(cmpDir, { recursive: true });
    const cmpPath = join(cmpDir, `${generatedAt.slice(0, 10)}.json`);
    writeFileSync(cmpPath, JSON.stringify({ generated_at: generatedAt, comparisons: shadowComparisons }, null, 2) + "\n", "utf8");
    console.log(`Wrote shadow comparison: ${relative(workDir, cmpPath)} (${shadowComparisons.length} repo(s))`);
  }

  if (values.advance) {
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileSync(statePath, JSON.stringify(state, null, 2) + "\n", "utf8");
    mkdirSync(dirname(historyPath), { recursive: true });
    for (const entry of historyEntries) {
      appendFileSync(historyPath, JSON.stringify(entry) + "\n", "utf8");
    }
    console.log(`Updated cursors: ${relative(workDir, statePath)} (logged ${historyEntries.length} run(s) to ${relative(workDir, historyPath)})`);
  }

  console.log(`Wrote digest: ${relative(workDir, outPath)} (+ ${relative(workDir, jsonOutPath)})`);
});
