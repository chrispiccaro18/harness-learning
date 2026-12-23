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
import {
  type AllowedCloudScript,
  type CanarySweepParams,
  CLOUD_SWEEP_SCRIPTS,
  CLOUD_SWEEP_SCRIPTS_PATH,
  type CloudSweepParams,
  MAX_TEMPLATE_USD,
  type MixedModelSweepParams,
  parseCloudSweepScripts,
} from "./templates.ts";

export type SweepCandidateOrigin = "preset" | "confirm-n10" | "field-claim" | "field-plan" | "watch" | "source-claim";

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
  const cloudScriptsText = show(CLOUD_SWEEP_SCRIPTS_PATH);
  let cloudScripts = CLOUD_SWEEP_SCRIPTS;
  if (cloudScriptsText) {
    try {
      cloudScripts = parseCloudSweepScripts(cloudScriptsText);
    } catch {
      cloudScripts = CLOUD_SWEEP_SCRIPTS;
    }
  }

  // 0. Ready-to-batch n=10 confirmations for closed n=5 cloud screens (round-robin spain/france/italy)
  const confirmedOrOpenScripts = new Set<string>();
  for (const item of derived.items) {
    const dataScript = typeof item.opened.data === "string" ? item.opened.data.trim() : "";
    if (!dataScript || !(dataScript in cloudScripts)) continue;
    const maxN = item.runs.reduce((m, r) => Math.max(m, r.n ?? 0), 0);
    if (item.status === "open" || maxN >= 10) confirmedOrOpenScripts.add(dataScript);
  }
  const latestScreenByScript = new Map<string, (typeof derived.items)[number]>();
  for (const item of derived.items) {
    if (item.status !== "closed") continue;
    const dataScript = typeof item.opened.data === "string" ? item.opened.data.trim() : "";
    if (!dataScript || !(dataScript in cloudScripts) || confirmedOrOpenScripts.has(dataScript)) continue;
    const maxN = item.runs.reduce((m, r) => Math.max(m, r.n ?? 0), 0);
    if (maxN >= 5 && maxN < 10) latestScreenByScript.set(dataScript, item);
  }
  const workerCycle: readonly ("spain" | "france" | "italy")[] = ["spain", "france", "italy"];
  let confirmIdx = 0;
  for (const [script, item] of [...latestScreenByScript.entries()].reverse()) {
    const meta = cloudScripts[script as AllowedCloudScript];
    if (!meta) continue;
    const baseName = script.split("/").pop() ?? script;
    const slugBase = baseName.replace(/^compare-/, "").replace(/\.ts$/, "");
    const worker = workerCycle[confirmIdx % workerCycle.length]!;
    const confirmClaim = `Confirm ${item.id} (${slugBase}) at n=10: ${item.opened.claim}`;
    if (existingClaims.has(confirmClaim.trim())) continue;
    confirmIdx += 1;
    const suggestedMaxUsd = Math.min(MAX_TEMPLATE_USD, Math.max(1, Math.ceil(meta.estimatePerBatchUsd * 10 * 3 * 2) / 2));
    const landsIn = Array.isArray(item.opened.lands_in)
      ? item.opened.lands_in
      : typeof item.opened.lands_in === "string"
        ? [item.opened.lands_in]
        : ["docs/sources.jsonl", "docs/lab.md"];
    candidates.push({
      id: `confirm-n10:${item.id}:${slugBase}`,
      origin: "confirm-n10",
      title: `Confirm ${item.id} at n=10 (${slugBase} · ${worker})`,
      summary: meta.description,
      ready: true,
      prefill: {
        template: "cloud-sweep",
        script: script as AllowedCloudScript,
        runs: 10,
        workers: [worker],
        max_usd: suggestedMaxUsd,
        timeout_min: meta.harnessDir === "spygame" ? 180 : meta.estimatePerBatchUsd >= 0.1 ? 120 : 60,
        slug: `${slugBase}-confirm`,
        source: { kind: "lab", ref: `n=10 confirmation of ${item.id} (${script})` },
        claim: confirmClaim,
        control: item.opened.control,
        expect: `Fresh n=10 confirmation of ${item.id}: ${item.opened.expect ?? "treatment arm holds screened tradeoff."}`,
        falsified_if:
          item.opened.falsified_if ??
          "Treatment arm trails the in-sweep control on pass rate (07e permutation p < 0.05) or loses its cost/latency advantage.",
        detail: `1-click n=10 confirmation of ${item.id} (${baseName}) on ${worker}.`,
        data: script,
        lands_in: landsIn,
      },
    });
  }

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

  // 4. All untested source claims from docs/sources.jsonl (scripted/ready first, then newest sc-NNN first)
  const claimToScript = new Map<string, string>();
  for (const [script, meta] of Object.entries(cloudScripts)) {
    for (const cid of meta.claims ?? []) claimToScript.set(cid, script);
  }
  const sourcesJsonlText = show("docs/sources.jsonl");
  if (sourcesJsonlText) {
    const parsedSources = parseSourcesJsonl(sourcesJsonlText);
    const claimNum = (id: string): number => {
      const m = /^sc-(\d+)$/.exec(id);
      return m ? Number(m[1]) : 0;
    };
    const untested = listUntestedClaims(parsedSources.claims)
      .filter((sc) => !existingClaims.has(sc.claim.trim()))
      .sort((a, b) => {
        const aReady = claimToScript.has(a.id) ? 1 : 0;
        const bReady = claimToScript.has(b.id) ? 1 : 0;
        if (aReady !== bReady) return bReady - aReady;
        return claimNum(b.id) - claimNum(a.id);
      });
    let readyClaimIdx = 0;
    const cloudWorkerRing = ["spain", "france", "italy"] as const;
    for (const sc of untested) {
      const mappedScript = claimToScript.get(sc.id);
      const mappedMeta = mappedScript ? cloudScripts[mappedScript] : undefined;
      if (mappedScript && mappedMeta) {
        const baseName = mappedScript.split("/").pop() ?? mappedScript;
        const slug = baseName.replace(/^compare-/, "").replace(/\.ts$/, "");
        const worker = cloudWorkerRing[readyClaimIdx % cloudWorkerRing.length]!;
        readyClaimIdx += 1;
        const maxUsd = Math.min(10, Math.max(1, Math.ceil(mappedMeta.estimatePerBatchUsd * 5 * 3 * 2) / 2));
        candidates.push({
          id: `source-claim:${sc.id}`,
          origin: "source-claim",
          title: `Source claim ${sc.id} (${sc.where_to_test || "lab"})`,
          summary: `${sc.claim} · Script: ${baseName} (n=5 on ${worker})`,
          ready: true,
          prefill: {
            template: "cloud-sweep",
            script: mappedScript,
            workers: [worker],
            runs: 5,
            max_usd: maxUsd,
            timeout_min: mappedMeta.harnessDir === "spygame" ? 120 : 60,
            slug,
            source: { kind: "lab", ref: `docs/sources.jsonl#${sc.id}` },
            claim: sc.claim,
            control: `In-sweep baseline control arm interleaved batch-by-batch in ${baseName}`,
            expect: `At n=5: treatment arm(s) match or beat inline/baseline accuracy while delivering the expected cost/context/latency tradeoff in ${baseName}.`,
            falsified_if: `Treatment arm trails the in-sweep control on pass rate (07e permutation p < 0.05) or fails to deliver its expected cost/latency tradeoff.`,
            detail: `Screen n=5 for ${sc.id} from ${sc.from} (${sc.evidence}). Target: ${sc.where_to_test}.`,
            data: mappedScript,
            lands_in: ["docs/sources.jsonl", "docs/sources.md", "docs/lab.md"],
          },
        });
      } else {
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
  }

  return candidates;
}
