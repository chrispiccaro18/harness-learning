// Potential `q-NNN` candidate loader for the Private Tasting Room Control Plane.
//
// Combines two complementary sources:
// 1. Curated ready-to-launch presets in `docs/sweep-candidates.json` (full
//    MixedModelSweepParams drafts, automatically hidden once their claim is
//    already opened in `docs/queue.jsonl`).
// 2. Live repo digest candidates from `scripts/queue.ts` (unlinked field claims,
//    `field/*/PLAN.md` open items, and unqueued watch Track B picks) that
//    pre-fill `source`, `claim`, `detail`, `data`, and `lands_in`.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  classifyFieldClaims,
  deriveQueue,
  loadUnqueuedWatchPicks,
  parseQueueText,
  readFieldHarnesses,
  scanFieldPlanOpenItems,
} from "../queue.ts";
import { listUntestedClaims, parseSourcesJsonl } from "../sources.ts";
import type { CanarySweepParams, CloudSweepParams, MixedModelSweepParams } from "./templates.ts";

export type SweepCandidateOrigin = "preset" | "field-claim" | "field-plan" | "watch" | "source-claim";

export type SweepCandidate = {
  id: string;
  origin: SweepCandidateOrigin;
  title: string;
  summary: string;
  /** True when the candidate carries a full launchable preset (including Ground Rule 8). */
  ready: boolean;
  prefill: Partial<MixedModelSweepParams> | Partial<CloudSweepParams> | Partial<CanarySweepParams>;
};

type RawPreset = {
  id: string;
  title: string;
  summary?: string;
  params: Partial<MixedModelSweepParams> | Partial<CloudSweepParams> | Partial<CanarySweepParams>;
};

export type LoadCandidatesOpts = {
  /** Optional reader for repo-relative files (defaults to `git show origin/master:<path>` with disk fallback). */
  gitShow?: (relPath: string) => string | null;
  /** Claims currently in open/pending Launch PRs, excluded so they cannot be queued twice. */
  excludeClaims?: ReadonlySet<string>;
};

function defaultGitShow(repoRoot: string): (relPath: string) => string | null {
  return (relPath: string) => {
    try {
      return execFileSync("git", ["-C", repoRoot, "show", `origin/master:${relPath}`], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        maxBuffer: 16 * 1024 * 1024,
      });
    } catch {
      const localPath = join(repoRoot, relPath);
      return existsSync(localPath) ? readFileSync(localPath, "utf8") : null;
    }
  };
}

function loadPresets(show: (relPath: string) => string | null, existingClaims: ReadonlySet<string>): SweepCandidate[] {
  const text = show("docs/sweep-candidates.json");
  if (!text) return [];
  try {
    const raw = JSON.parse(text) as unknown;
    if (!Array.isArray(raw)) return [];
    const out: SweepCandidate[] = [];
    for (const item of raw as RawPreset[]) {
      if (!item || typeof item.id !== "string" || typeof item.title !== "string" || !item.params) continue;
      const claim = typeof item.params.claim === "string" ? item.params.claim.trim() : "";
      if (claim && existingClaims.has(claim)) continue;
      out.push({
        id: item.id,
        origin: "preset",
        title: item.title,
        summary: item.summary ?? claim,
        ready: true,
        prefill: item.params,
      });
    }
    return out;
  } catch {
    return [];
  }
}

/** Load potential `q-NNN` sweep candidates from presets + live repo digest scanners. */
export function loadSweepCandidates(repoRoot: string, opts: LoadCandidatesOpts = {}): SweepCandidate[] {
  const show = opts.gitShow ?? defaultGitShow(repoRoot);
  const queueText = show("docs/queue.jsonl") ?? "";
  const derived = deriveQueue(parseQueueText(queueText).events);
  const existingClaims = new Set(derived.items.map((i) => i.opened.claim.trim()));
  for (const c of opts.excludeClaims ?? []) {
    if (c.trim()) existingClaims.add(c.trim());
  }

  const candidates: SweepCandidate[] = [...loadPresets(show, existingClaims)];

  // 1. Unlinked field harness claims (new + watching)
  const harnesses = readFieldHarnesses(repoRoot);
  const fieldClaims = classifyFieldClaims(harnesses, derived.items, null);
  for (const c of [...fieldClaims.newClaims, ...fieldClaims.watchingClaims]) {
    if (existingClaims.has(c.claim.trim())) continue;
    candidates.push({
      id: `field-claim:${c.harness}:${c.id}`,
      origin: "field-claim",
      title: `${c.harness} (${c.id.slice(0, 7)})`,
      summary: c.claim,
      ready: false,
      prefill: {
        template: "mixed-model-sweep",
        source: { kind: "field", ref: `${c.harness}:${c.id}` },
        claim: c.claim,
        detail: `Field claim from ${c.harness} version ${c.id}: ${c.what}`,
        data: `field/${c.harness}/versions.jsonl`,
        lands_in: ["docs/guides/providers.md"],
      },
    });
  }

  // 2. Open items from field/*/PLAN.md
  for (const p of scanFieldPlanOpenItems(repoRoot, derived.items)) {
    if (existingClaims.has(p.title.trim())) continue;
    candidates.push({
      id: `field-plan:${p.harness}:${p.title}`,
      origin: "field-plan",
      title: `${p.harness} PLAN: ${p.title}`,
      summary: p.summary,
      ready: false,
      prefill: {
        template: "mixed-model-sweep",
        source: { kind: "field", ref: p.path },
        claim: p.title,
        detail: p.summary,
        data: p.path,
        lands_in: ["docs/guides/providers.md"],
      },
    });
  }

  // 3. Unqueued Track B watch picks
  const watch = loadUnqueuedWatchPicks(repoRoot, derived.items);
  for (const w of watch.candidates) {
    const claim = w.minimal_trap_hypothesis || w.title;
    if (existingClaims.has(claim.trim())) continue;
    const ref = `${w.repo}:${w.id}`;
    candidates.push({
      id: `watch:${ref}`,
      origin: "watch",
      title: `Watch pick: ${w.repo} (${w.id})`,
      summary: w.title,
      ready: false,
      prefill: {
        template: "mixed-model-sweep",
        source: { kind: "watch", ref },
        claim,
        detail: w.promotion_reason,
        data: watch.meta_file ?? "docs/sources.md",
        lands_in: ["docs/sources.md"],
      },
    });
  }

  // 4. Untested source claims from docs/sources.jsonl (top 15 so UI stays crisp)
  const sourcesJsonlText = show("docs/sources.jsonl");
  if (sourcesJsonlText) {
    const parsedSources = parseSourcesJsonl(sourcesJsonlText);
    const untested = listUntestedClaims(parsedSources.claims);
    let added = 0;
    for (const sc of untested) {
      if (added >= 15) break;
      if (existingClaims.has(sc.claim.trim())) continue;
      added += 1;
      candidates.push({
        id: `source-claim:${sc.id}`,
        origin: "source-claim",
        title: `Source claim ${sc.id} (${sc.where_to_test || "lab"})`,
        summary: sc.claim,
        ready: false,
        prefill: {
          template: "cloud-sweep",
          source: { kind: "lab", ref: `docs/sources.jsonl#${sc.id}` },
          claim: sc.claim,
          detail: `Untested claim from ${sc.from} (${sc.evidence}). Target: ${sc.where_to_test}.`,
          data: "docs/sources.jsonl",
          lands_in: ["docs/sources.jsonl", "docs/sources.md"],
        },
      });
    }
  }

  return candidates;
}
