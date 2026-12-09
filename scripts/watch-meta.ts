// Synthesize cross-repo themes, Top-3 Track B candidates, and proposed pattern
// additions across the latest per-repo Agent Handoff Packets (scratch/handoffs/*.json).
// Zero GitHub API calls.
//
// Usage:
//   npm run watch:meta
//   npm run watch:meta -- --model claude-opus-5-5
//   META_MODEL=claude-sonnet-5-5 npm run watch:meta
//   npm run watch:meta -- --no-llm
//   npm run watch:meta -- --out scratch/meta/custom.md

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { client, main, MODEL } from "../kit/anthropic/client.ts";
import { realModel, recording } from "../kit/anthropic/fakes.ts";
import {
  analyzeCrossRepoTelemetry,
  loadLatestDigestTelemetry,
  loadLatestHandoffPackets,
  loadPatternsContext,
  loadSourcesTriggers,
  renderMetaMarkdown,
  synthesizeCrossRepoMeta,
  type CrossRepoMetaArtifact,
} from "./watch/meta.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

const { values } = parseArgs({
  options: {
    model: { type: "string" },
    "no-llm": { type: "boolean", default: false },
    out: { type: "string" },
    "work-dir": { type: "string" },
    handoffs: { type: "string" },
    digests: { type: "string" },
  },
});

const META_MODEL = values.model ?? process.env.META_MODEL ?? MODEL;

main(async () => {
  const workDir = values["work-dir"] ?? process.env.OBSERVATORY_DIR ?? ROOT;
  const handoffsDir = values.handoffs ?? join(workDir, "scratch", "handoffs");
  const digestsDir = values.digests ?? join(workDir, "scratch", "digests");
  const packets = loadLatestHandoffPackets(handoffsDir);
  if (packets.length === 0) {
    console.error(`No handoff JSON packets found in ${relative(workDir, handoffsDir)}. Run "npm run watch" first.`);
    process.exitCode = 1;
    return;
  }

  const now = new Date();
  const generatedAt = now.toISOString();
  const digestTelemetry = loadLatestDigestTelemetry(digestsDir);
  const { knownSlugs, patternsIndex } = loadPatternsContext(ROOT);
  const revisitTriggers = loadSourcesTriggers(ROOT);
  const telemetry = analyzeCrossRepoTelemetry(packets, knownSlugs, digestTelemetry);

  console.log(
    `Loaded ${packets.length} handoff packet(s), ${telemetry.total_findings} finding(s), ${telemetry.known_pattern_hits.length} known pattern(s), ${telemetry.orphan_pattern_tags.length} orphan tag(s), ${telemetry.theme_clusters.length} theme cluster(s).`,
  );

  let synthesis = null;
  let skippedReason: string | undefined;

  if (values["no-llm"]) {
    skippedReason = "--no-llm";
  } else if (!process.env.ANTHROPIC_API_KEY) {
    skippedReason = "no ANTHROPIC_API_KEY";
  } else {
    const traceDir = join(workDir, "traces", "raw");
    mkdirSync(traceDir, { recursive: true });
    const stamp = generatedAt.replace(/[:.]/g, "-");
    const traceFile = join(traceDir, `watch-meta-${stamp}.jsonl`);
    const model = recording(realModel(client), traceFile, {
      env: { kind: "watch-meta", model: META_MODEL, script: "scripts/watch-meta.ts", repos: packets.length },
    });
    console.log(`Synthesizing cross-repo meta brief with ${META_MODEL}...`);
    synthesis = await synthesizeCrossRepoMeta({
      model,
      modelName: META_MODEL,
      packets,
      telemetry,
      patternsIndex,
      revisitTriggers,
    });
    console.log(
      `Meta done: ${synthesis.convergences.length} convergences, ${synthesis.top_track_b_candidates.length} Track B picks, ${synthesis.proposed_patterns.length} proposed patterns (in=${synthesis.input_tokens}, out=${synthesis.output_tokens}, $${synthesis.cost_usd.toFixed(4)}, trace=${relative(workDir, traceFile)})`,
    );
  }

  const artifact: CrossRepoMetaArtifact = {
    kind: "cross-repo-meta",
    generated_at: generatedAt,
    telemetry,
    synthesis,
    ...(skippedReason ? { synthesis_skipped_reason: skippedReason } : {}),
  };

  const outPath = values.out ?? join(workDir, "scratch", "meta", `${generatedAt.slice(0, 10)}.md`);
  const jsonPath = outPath.endsWith(".md") ? outPath.slice(0, -3) + ".json" : outPath + ".json";
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, renderMetaMarkdown(artifact), "utf8");
  writeFileSync(jsonPath, JSON.stringify(artifact, null, 2) + "\n", "utf8");
  console.log(`Wrote meta brief: ${relative(workDir, outPath)} (+ ${relative(workDir, jsonPath)})`);
});
