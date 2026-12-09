// Deterministic Observatory Drift & Revisit-When Checker (zero LLM cost).
//
// Implements `docs/ecosystem.md#noticing-drift-rules-and-canaries`:
// 1. Local Ollama model digest & worker-parity checks (france vs. italy vs. baseline)
// 2. `@anthropic-ai/sdk` version & default `MODEL` drift checks
// 3. Open `*Revisit when*` triggers in `docs/sources.md`
// 4. `outside` / `partial` decision gaps in `field/*/DECISIONS.md`
//
// Usage:
//   npm run observatory:drift
//   npm run observatory:drift -- --work-dir /srv/observatory --update-baseline
//   npm run observatory:drift -- --no-ollama

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { MODEL } from "../../kit/anthropic/client.ts";
import { ALLOWED_OLLAMA_MODELS } from "../rioja/templates.ts";
import { extractRevisitWhenTriggers } from "../watch/meta.ts";

export type RevisitTrigger = ReturnType<typeof extractRevisitWhenTriggers>[number];

export type DriftSeverity = "warn" | "info";

export type DriftAlert = {
  severity: DriftSeverity;
  kind: "ollama-unreachable" | "ollama-missing-model" | "ollama-worker-mismatch" | "ollama-digest-drift" | "sdk-drift" | "model-drift" | "decision-outside";
  message: string;
};

export type OllamaModelDigest = {
  name: string;
  digest: string;
  size: number;
};

export type WorkerOllamaSnapshot = {
  worker: string;
  url: string;
  reachable: boolean;
  error?: string;
  models: Record<string, OllamaModelDigest>;
};

export type DecisionGap = {
  harness: string;
  id: string;
  fit: "outside" | "partial";
  choice: string;
  gap: string;
};

export type DriftBaseline = {
  updated_at: string;
  sdk_version: string;
  default_model: string;
  ollama_digests: Record<string, string>; // model -> digest
};

export type DriftReport = {
  kind: "observatory-drift";
  generated_at: string;
  sdk_version: string;
  default_model: string;
  alerts: DriftAlert[];
  ollama: WorkerOllamaSnapshot[];
  revisit_triggers: RevisitTrigger[];
  decision_gaps: DecisionGap[];
};

/** Parse `field/<harness>/DECISIONS.md` table rows with `outside` or `partial` fit. */
export function parseDecisionGaps(markdown: string, harness: string): DecisionGap[] {
  const gaps: DecisionGap[] = [];
  for (const line of markdown.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("|")) continue;
    const cols = trimmed.split("|").slice(1, -1).map((c) => c.trim());
    if (cols.length < 7) continue;
    const id = cols[0]!.replace(/`/g, "");
    if (!/^D-\d+$/i.test(id)) continue;
    const choice = cols[2]!;
    const fitCol = cols[5]!.toLowerCase();
    const gap = cols[6]!;
    let fit: "outside" | "partial" | null = null;
    if (/\boutside\b/.test(fitCol)) fit = "outside";
    else if (/\bpartial\b/.test(fitCol)) fit = "partial";
    if (fit) {
      gaps.push({ harness, id, fit, choice, gap });
    }
  }
  return gaps;
}

/** Pure drift evaluation comparing current Ollama worker tags + SDK/model against baseline. */
export function evaluateDrift(input: {
  sdkVersion: string;
  defaultModel: string;
  ollama: readonly WorkerOllamaSnapshot[];
  allowedModels: readonly string[];
  decisionGaps: readonly DecisionGap[];
  baseline: DriftBaseline | null;
}): DriftAlert[] {
  const alerts: DriftAlert[] = [];

  if (input.baseline) {
    if (input.baseline.sdk_version !== input.sdkVersion) {
      alerts.push({
        severity: "warn",
        kind: "sdk-drift",
        message: `@anthropic-ai/sdk changed from ${input.baseline.sdk_version} to ${input.sdkVersion} — check dependency-layers.md & API changelogs`,
      });
    }
    if (input.baseline.default_model !== input.defaultModel) {
      alerts.push({
        severity: "warn",
        kind: "model-drift",
        message: `Default MODEL changed from ${input.baseline.default_model} to ${input.defaultModel} — run canary checks before updating guides`,
      });
    }
  }

  for (const w of input.ollama) {
    if (!w.reachable) {
      alerts.push({
        severity: "warn",
        kind: "ollama-unreachable",
        message: `Worker ${w.worker} (${w.url}) unreachable: ${w.error ?? "unknown error"}`,
      });
      continue;
    }
    for (const model of input.allowedModels) {
      if (!w.models[model]) {
        alerts.push({
          severity: "warn",
          kind: "ollama-missing-model",
          message: `Allowlisted model ${model} missing on worker ${w.worker}`,
        });
      }
    }
  }

  // Cross-worker digest parity + drift vs. baseline for each allowlisted model
  const reachableWorkers = input.ollama.filter((w) => w.reachable);
  for (const model of input.allowedModels) {
    const digestsByWorker = new Map<string, string>();
    for (const w of reachableWorkers) {
      const m = w.models[model];
      if (m?.digest) digestsByWorker.set(w.worker, m.digest);
    }
    const uniqueDigests = new Set(digestsByWorker.values());
    if (uniqueDigests.size > 1) {
      const detail = [...digestsByWorker.entries()].map(([w, d]) => `${w}=${d.slice(0, 12)}`).join(", ");
      alerts.push({
        severity: "warn",
        kind: "ollama-worker-mismatch",
        message: `Model ${model} digest mismatch across workers (${detail})`,
      });
    } else if (uniqueDigests.size === 1 && input.baseline?.ollama_digests[model]) {
      const current = [...uniqueDigests][0]!;
      const prev = input.baseline.ollama_digests[model]!;
      if (current !== prev) {
        alerts.push({
          severity: "warn",
          kind: "ollama-digest-drift",
          message: `Model ${model} digest drifted (${prev.slice(0, 12)} -> ${current.slice(0, 12)}) — re-run regression screen`,
        });
      }
    }
  }

  for (const gap of input.decisionGaps) {
    if (gap.fit === "outside") {
      alerts.push({
        severity: "info",
        kind: "decision-outside",
        message: `${gap.harness} ${gap.id} is outside tested envelope: ${gap.gap}`,
      });
    }
  }

  return alerts;
}

export function readInstalledSdkVersion(repoRoot: string): string {
  const installedPkg = join(repoRoot, "node_modules", "@anthropic-ai", "sdk", "package.json");
  if (existsSync(installedPkg)) {
    try {
      const parsed = JSON.parse(readFileSync(installedPkg, "utf8")) as { version?: string };
      if (parsed.version) return parsed.version;
    } catch {
      // fall through
    }
  }
  const rootPkg = join(repoRoot, "package.json");
  if (existsSync(rootPkg)) {
    try {
      const parsed = JSON.parse(readFileSync(rootPkg, "utf8")) as { dependencies?: Record<string, string> };
      const spec = parsed.dependencies?.["@anthropic-ai/sdk"];
      if (spec) return spec;
    } catch {
      // fall through
    }
  }
  return "unknown";
}

export async function probeWorkerOllama(
  worker: string,
  url: string,
  fetchFn: typeof fetch = fetch,
): Promise<WorkerOllamaSnapshot> {
  const cleanUrl = url.replace(/\/+$/, "");
  try {
    const res = await fetchFn(`${cleanUrl}/api/tags`, { signal: AbortSignal.timeout(5_000) });
    if (!res.ok) {
      return { worker, url: cleanUrl, reachable: false, error: `HTTP ${res.status}`, models: {} };
    }
    const data = (await res.json()) as { models?: { name?: string; digest?: string; size?: number }[] };
    const models: Record<string, OllamaModelDigest> = {};
    for (const m of data.models ?? []) {
      if (m.name) {
        models[m.name] = { name: m.name, digest: m.digest ?? "", size: m.size ?? 0 };
      }
    }
    return { worker, url: cleanUrl, reachable: true, models };
  } catch (err) {
    return {
      worker,
      url: cleanUrl,
      reachable: false,
      error: err instanceof Error ? err.message : String(err),
      models: {},
    };
  }
}

export function collectDecisionGapsFromDisk(repoRoot: string): DecisionGap[] {
  const fieldDir = join(repoRoot, "field");
  if (!existsSync(fieldDir)) return [];
  const gaps: DecisionGap[] = [];
  for (const entry of readdirSync(fieldDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const decPath = join(fieldDir, entry.name, "DECISIONS.md");
    if (!existsSync(decPath)) continue;
    gaps.push(...parseDecisionGaps(readFileSync(decPath, "utf8"), entry.name));
  }
  return gaps;
}

export function buildBaseline(report: DriftReport, allowedModels: readonly string[]): DriftBaseline {
  const ollamaDigests: Record<string, string> = {};
  for (const model of allowedModels) {
    for (const w of report.ollama) {
      if (w.reachable && w.models[model]?.digest) {
        ollamaDigests[model] = w.models[model]!.digest;
        break;
      }
    }
  }
  return {
    updated_at: report.generated_at,
    sdk_version: report.sdk_version,
    default_model: report.default_model,
    ollama_digests: ollamaDigests,
  };
}

export async function runDriftCheck(opts: {
  repoRoot: string;
  workDir: string;
  workers: { name: string; url: string }[];
  updateBaseline?: boolean;
  fetchFn?: typeof fetch;
  now?: Date;
}): Promise<{ report: DriftReport; outPath: string; baselinePath: string }> {
  const now = opts.now ?? new Date();
  const generatedAt = now.toISOString();
  const baselinePath = join(opts.workDir, "state", "drift-baseline.json");
  const baseline: DriftBaseline | null = existsSync(baselinePath)
    ? (JSON.parse(readFileSync(baselinePath, "utf8")) as DriftBaseline)
    : null;

  const sdkVersion = readInstalledSdkVersion(opts.repoRoot);
  const defaultModel = MODEL;
  const ollama = await Promise.all(
    opts.workers.map((w) => probeWorkerOllama(w.name, w.url, opts.fetchFn)),
  );
  const sourcesPath = join(opts.repoRoot, "docs", "sources.md");
  const revisitTriggers = existsSync(sourcesPath)
    ? extractRevisitWhenTriggers(readFileSync(sourcesPath, "utf8"))
    : [];
  const decisionGaps = collectDecisionGapsFromDisk(opts.repoRoot);

  const alerts = evaluateDrift({
    sdkVersion,
    defaultModel,
    ollama,
    allowedModels: ALLOWED_OLLAMA_MODELS,
    decisionGaps,
    baseline,
  });

  const report: DriftReport = {
    kind: "observatory-drift",
    generated_at: generatedAt,
    sdk_version: sdkVersion,
    default_model: defaultModel,
    alerts,
    ollama,
    revisit_triggers: revisitTriggers,
    decision_gaps: decisionGaps,
  };

  const outPath = join(opts.workDir, "scratch", "drift", `${generatedAt.slice(0, 10)}.json`);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");

  if (opts.updateBaseline || !baseline) {
    mkdirSync(dirname(baselinePath), { recursive: true });
    writeFileSync(baselinePath, `${JSON.stringify(buildBaseline(report, ALLOWED_OLLAMA_MODELS), null, 2)}\n`, "utf8");
  }

  return { report, outPath, baselinePath };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const ROOT = fileURLToPath(new URL("../..", import.meta.url));
  const { values } = parseArgs({
    options: {
      "work-dir": { type: "string" },
      "update-baseline": { type: "boolean", default: false },
      "no-ollama": { type: "boolean", default: false },
    },
  });

  const workDir = values["work-dir"] ?? process.env.OBSERVATORY_DIR ?? ROOT;
  const workers: { name: string; url: string }[] = [];
  if (!values["no-ollama"]) {
    if (process.env.OLLAMA_FRANCE_URL) workers.push({ name: "france", url: process.env.OLLAMA_FRANCE_URL });
    if (process.env.OLLAMA_ITALY_URL) workers.push({ name: "italy", url: process.env.OLLAMA_ITALY_URL });
    if (workers.length === 0 && process.env.OLLAMA_HOST) {
      workers.push({ name: "ollama", url: process.env.OLLAMA_HOST });
    }
  }

  runDriftCheck({
    repoRoot: ROOT,
    workDir,
    workers,
    updateBaseline: Boolean(values["update-baseline"]),
  }).then(({ report, outPath }) => {
    const warns = report.alerts.filter((a) => a.severity === "warn");
    const infos = report.alerts.filter((a) => a.severity === "info");
    console.log(
      `observatory-drift: sdk=${report.sdk_version}, model=${report.default_model}, workers=${report.ollama.length}, revisit_triggers=${report.revisit_triggers.length}, decision_gaps=${report.decision_gaps.length}, alerts=${warns.length} warn / ${infos.length} info`,
    );
    for (const a of report.alerts) {
      console.log(`  [${a.severity.toUpperCase()}] (${a.kind}) ${a.message}`);
    }
    console.log(`wrote ${relative(workDir, outPath)}`);
  });
}
