// Parameterized sweep templates for rioja (Combined Launch PR generator).
//
// Shared by `npm run rioja -- plan --from <params.json> [--write]` and the
// future private Tasting Room control plane (`:8788`). Accepts only strict,
// allowlisted structured parameters — never raw shell commands or arbitrary
// argv — and validates both the generated `QueueOpenedEvent` (Ground Rule 8)
// and `RiojaJob` before anything is written.

import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type DerivedQueue,
  deriveQueue,
  parseQueueText,
  QUEUE_LIMITS,
  type QueueEvent,
  type QueueOpenedEvent,
  type QueueSource,
  todayIso,
  validateOpenedEvent,
  type WatchBrief,
} from "../queue.ts";
import { CANARY_SUITE, planCanarySweep } from "../observatory/canaries.ts";
import { EXPERIMENT_HARNESS_ID, LAB_SWEEP_DIR, type RiojaJob, validateJob } from "./job.ts";

export const ALLOWED_WORKERS = ["france", "italy"] as const;
export type AllowedWorker = (typeof ALLOWED_WORKERS)[number];

export const ALLOWED_OLLAMA_MODELS = [
  "gemma4:e2b-lab16k",
  "gemma4:e4b-lab16k",
  "qwen3:8b-lab16k",
  "qwen3:14b-lab16k",
  "llama3.1:8b-lab16k",
  "mistral-nemo:12b-lab16k",
] as const;
export type AllowedOllamaModel = (typeof ALLOWED_OLLAMA_MODELS)[number];

/** Workers expected to host each allowlisted model (12B–14B models live on 12 GB france only). */
export const OLLAMA_MODEL_WORKERS: Record<AllowedOllamaModel, readonly AllowedWorker[]> = {
  "gemma4:e2b-lab16k": ["france", "italy"],
  "gemma4:e4b-lab16k": ["france", "italy"],
  "qwen3:8b-lab16k": ["france", "italy"],
  "qwen3:14b-lab16k": ["france"],
  "llama3.1:8b-lab16k": ["france", "italy"],
  "mistral-nemo:12b-lab16k": ["france"],
};

/** Must stay aligned with `MIXED_ARMS` in `field/customer-ops/compare-mixed-models.ts`. */
export const ALLOWED_MIXED_ARMS = [
  "haiku+fts5-claims",
  "haiku+retrieve-gate",
  "gemma4+fts5-claims",
  "gemma4+fts5-prefetch",
  "gemma4+fts5-prefetch-structured",
  "gemma4+fts5-prefetch-checked",
  "gemma4+retrieve-gate",
  "qwen3+fts5-claims",
  "qwen3+fts5-prefetch",
  "qwen3+fts5-prefetch-checked",
  "qwen3+retrieve-gate",
  "llama3+fts5-claims",
  "llama3+fts5-prefetch",
  "llama3+fts5-prefetch-checked",
  "llama3+retrieve-gate",
  "mistral+fts5-claims",
  "mistral+fts5-prefetch",
  "mistral+fts5-prefetch-checked",
  "mistral+retrieve-gate",
] as const;
export type AllowedMixedArm = (typeof ALLOWED_MIXED_ARMS)[number];

export const ALLOWED_RUN_COUNTS = [5, 10] as const;
export const MIN_TEMPLATE_USD = 0.5;
export const MAX_TEMPLATE_USD = 10;
export const MIN_TIMEOUT_MIN = 15;
export const MAX_TIMEOUT_MIN = 180;

export const ALLOWED_CLOUD_MODELS = [
  "claude-haiku-5-5",
  "claude-sonnet-5-5",
  "claude-opus-5-5",
  "claude-haiku-5-6",
  "claude-sonnet-5-6",
  "claude-opus-5-6",
] as const;
export type AllowedCloudModel = (typeof ALLOWED_CLOUD_MODELS)[number];

const MIXED_MODEL_SCRIPT = "field/customer-ops/compare-mixed-models.ts";
const CANARY_SWEEP_SCRIPT = "scripts/sweeps/run-canaries.ts";
const DEFAULT_PREFLIGHT_SCENARIO = "mm-01-acme-collision";
const SLUG_RE = /^[a-z0-9-]+$/;

export const SWEEP_TEMPLATES = {
  "mixed-model-sweep": {
    id: "mixed-model-sweep",
    harnessDir: "customer-ops",
    script: MIXED_MODEL_SCRIPT,
    description: "Customer-ops mixed-model sweep (Haiku orchestrator + local Ollama workers on france/italy).",
  },
  "cloud-sweep": {
    id: "cloud-sweep",
    harnessDir: "customer-ops",
    script: "",
    description: "Cloud / Haiku-only headless sweep running directly on spain (no Ollama GPU worker; budget-capped Anthropic proxy).",
  },
  "canary-sweep": {
    id: "canary-sweep",
    harnessDir: "lab",
    script: CANARY_SWEEP_SCRIPT,
    description: "Model-drift Canary Suite (06a, 07h, 07i, 09c) comparing a candidate cloud model against an in-sweep control on spain.",
  },
} as const;

export type CloudScriptEntry = {
  harnessDir: "customer-ops" | "spygame" | "chem-erp" | "experiment" | "lab";
  description: string;
  estimatePerBatchUsd: number;
  claims?: readonly string[];
};

export const CLOUD_SWEEP_SCRIPTS_PATH = "docs/cloud-sweep-scripts.json";

const VALID_HARNESS_DIRS = new Set<CloudScriptEntry["harnessDir"]>([
  "customer-ops",
  "spygame",
  "chem-erp",
  "experiment",
  "lab",
]);
const SAFE_CLOUD_SCRIPT_RE = /^(?:field|scripts|experiments)\/[a-z0-9_./-]+\.ts$/i;

/** Parse and strictly validate a `docs/cloud-sweep-scripts.json` registry payload. */
export function parseCloudSweepScripts(text: string): Record<string, CloudScriptEntry> {
  const raw = JSON.parse(text) as unknown;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${CLOUD_SWEEP_SCRIPTS_PATH} must be a JSON object`);
  }
  const out: Record<string, CloudScriptEntry> = {};
  for (const [script, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!SAFE_CLOUD_SCRIPT_RE.test(script) || script.includes("..")) continue;
    if (!val || typeof val !== "object" || Array.isArray(val)) continue;
    const rec = val as Record<string, unknown>;
    const harnessDir = rec.harnessDir as CloudScriptEntry["harnessDir"];
    if (!VALID_HARNESS_DIRS.has(harnessDir)) continue;
    if (typeof rec.description !== "string" || !rec.description.trim()) continue;
    if (typeof rec.estimatePerBatchUsd !== "number" || !Number.isFinite(rec.estimatePerBatchUsd) || rec.estimatePerBatchUsd <= 0) {
      continue;
    }
    const claims =
      Array.isArray(rec.claims) && rec.claims.every((c) => typeof c === "string" && c.trim() !== "")
        ? (rec.claims as string[])
        : undefined;
    out[script] = {
      harnessDir,
      description: rec.description,
      estimatePerBatchUsd: rec.estimatePerBatchUsd,
      ...(claims && claims.length > 0 ? { claims } : {}),
    };
  }
  return out;
}

/** Load the cloud sweep registry from disk at `repoRoot`. */
export function loadCloudSweepScriptsFromDisk(repoRoot: string): Record<string, CloudScriptEntry> {
  const p = join(repoRoot, CLOUD_SWEEP_SCRIPTS_PATH);
  if (!existsSync(p)) return {};
  try {
    return parseCloudSweepScripts(readFileSync(p, "utf8"));
  } catch {
    return {};
  }
}

const DEFAULT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

export const CLOUD_SWEEP_SCRIPTS: Record<string, CloudScriptEntry> = loadCloudSweepScriptsFromDisk(DEFAULT_REPO_ROOT);
export type AllowedCloudScript = keyof typeof CLOUD_SWEEP_SCRIPTS;

export type SweepTemplateId = keyof typeof SWEEP_TEMPLATES;

export type CloudSweepParams = {
  template: "cloud-sweep";
  script: AllowedCloudScript;
  runs: (typeof ALLOWED_RUN_COUNTS)[number];
  workers?: readonly ("spain" | "france" | "italy")[];
  max_usd: number;
  estimate_usd?: number;
  budget_usd?: number;
  timeout_min?: number;
  harness?: string;
  slug?: string;
  source: QueueSource;
  claim: string;
  expect: string;
  falsified_if: string;
  control: string;
  lands_in: string[];
  detail?: string;
  data?: string;
  brief?: WatchBrief;
};

export type MixedModelSweepParams = {
  template: "mixed-model-sweep";
  ollama_model: AllowedOllamaModel;
  arms: AllowedMixedArm[];
  runs: (typeof ALLOWED_RUN_COUNTS)[number];
  thinking?: boolean;
  workers: AllowedWorker[];
  per_worker?: "parallel" | "sequential";
  max_usd: number;
  estimate_usd?: number;
  budget_usd?: number;
  timeout_min?: number;
  harness?: string;
  slug?: string;
  source: QueueSource;
  claim: string;
  expect: string;
  falsified_if: string;
  control: string;
  lands_in: string[];
  detail?: string;
  data?: string;
  brief?: WatchBrief;
};

export type CanarySweepParams = {
  template: "canary-sweep";
  candidate_model: AllowedCloudModel;
  control_model?: AllowedCloudModel;
  canaries?: string[];
  runs: (typeof ALLOWED_RUN_COUNTS)[number];
  max_usd: number;
  estimate_usd?: number;
  budget_usd?: number;
  timeout_min?: number;
  harness?: string;
  slug?: string;
  source: QueueSource;
  claim: string;
  expect: string;
  falsified_if: string;
  control: string;
  lands_in: string[];
  detail?: string;
  data?: string;
  brief?: WatchBrief;
};

export type PlanContext = {
  events: readonly QueueEvent[];
  derived: DerivedQueue;
  harnessVersions: ReadonlySet<string>;
  latestHarnessVersion: string | null;
  /** Optional per-harness version sets keyed by `field/<dir>` name (e.g. `"customer-ops"`, `"spygame"`). */
  harnessVersionsByDir?: Record<string, ReadonlySet<string>>;
  /** Optional latest version id keyed by `field/<dir>` name. */
  latestHarnessVersionByDir?: Record<string, string | null>;
  /** Optional cloud sweep script registry (defaults to `CLOUD_SWEEP_SCRIPTS`, refreshed from `origin/master:docs/cloud-sweep-scripts.json`). */
  cloudScripts?: Record<string, CloudScriptEntry>;
  exists: (relPath: string) => boolean;
  today?: string;
};

export type LaunchPlan = {
  template: SweepTemplateId;
  queueId: string;
  openedEvent: QueueOpenedEvent;
  jobPath: string;
  job: RiojaJob;
  branch: string;
  prTitle: string;
  prBody: string;
};

function isFiniteNum(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function nonEmptyStr(v: unknown): v is string {
  return typeof v === "string" && v.trim() !== "";
}

/** Conservative heuristic estimate (~$0.0025 per scenario-arm-run) capped at max_usd. */
function defaultEstimateUsd(armsCount: number, runs: number, workersCount: number, maxUsd: number): number {
  const totalScenarioRuns = armsCount * 4 * runs * workersCount;
  const est = Math.round(totalScenarioRuns * 0.0025 * 100) / 100;
  return Math.min(maxUsd, Math.max(0.05, est));
}

function pickPreflightArm(arms: readonly AllowedMixedArm[]): AllowedMixedArm {
  return arms.find((a) => !a.startsWith("haiku+")) ?? arms[0]!;
}

/** Validate structured sweep parameters and build a Combined Launch PR plan. */
export function buildLaunchPlan(raw: unknown, ctx: PlanContext): { plan?: LaunchPlan; problems: string[] } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { problems: ["sweep parameters must be a JSON object"] };
  }
  const p = raw as Record<string, unknown>;
  const problems: string[] = [];

  const isCloud = p.template === "cloud-sweep";
  const isCanary = p.template === "canary-sweep";
  if (p.template !== "mixed-model-sweep" && !isCloud && !isCanary) {
    problems.push(`unknown template "${String(p.template)}" (allowed: ${Object.keys(SWEEP_TEMPLATES).join(", ")})`);
  }

  if (ctx.derived.open.length >= QUEUE_LIMITS.maxOpen) {
    problems.push(`queue already has ${ctx.derived.open.length}/${QUEUE_LIMITS.maxOpen} open items; close or drop one first`);
  }

  let cloudScript: AllowedCloudScript | null = null;
  let candidateModel: AllowedCloudModel | null = null;
  let controlModel: AllowedCloudModel = "claude-haiku-5-5";
  let selectedCanaries: string[] = [];
  let ollamaModel: unknown = undefined;
  let arms: AllowedMixedArm[] = [];
  let thinking: unknown = false;
  let workers: string[] = [];
  let perWorker: unknown = isCloud || isCanary ? "sequential" : (p.per_worker ?? "parallel");

  const cloudScripts = ctx.cloudScripts ?? CLOUD_SWEEP_SCRIPTS;

  if (isCloud) {
    if (typeof p.script !== "string" || !(p.script in cloudScripts)) {
      problems.push(`script "${String(p.script)}" is not allowlisted (allowed: ${Object.keys(cloudScripts).join(", ")})`);
    } else {
      cloudScript = p.script as AllowedCloudScript;
    }
    workers = ["spain"];
    perWorker = "sequential";
  } else if (isCanary) {
    if (typeof p.candidate_model !== "string" || !(ALLOWED_CLOUD_MODELS as readonly string[]).includes(p.candidate_model)) {
      problems.push(`candidate_model "${String(p.candidate_model)}" is not allowlisted (allowed: ${ALLOWED_CLOUD_MODELS.join(", ")})`);
    } else {
      candidateModel = p.candidate_model as AllowedCloudModel;
    }
    if (p.control_model !== undefined) {
      if (typeof p.control_model !== "string" || !(ALLOWED_CLOUD_MODELS as readonly string[]).includes(p.control_model)) {
        problems.push(`control_model "${String(p.control_model)}" is not allowlisted (allowed: ${ALLOWED_CLOUD_MODELS.join(", ")})`);
      } else {
        controlModel = p.control_model as AllowedCloudModel;
      }
    }
    if (p.canaries !== undefined) {
      const validIds = new Set(CANARY_SUITE.map((c) => c.id));
      if (!Array.isArray(p.canaries) || p.canaries.length === 0) {
        problems.push(`canaries must be a non-empty subset of [${[...validIds].join(", ")}]`);
      } else {
        const seen = new Set<string>();
        for (const id of p.canaries) {
          if (typeof id !== "string" || !validIds.has(id)) {
            problems.push(`canary "${String(id)}" is not allowlisted (allowed: ${[...validIds].join(", ")})`);
          } else if (seen.has(id)) {
            problems.push(`canary "${id}" is repeated`);
          } else {
            seen.add(id);
            selectedCanaries.push(id);
          }
        }
      }
    }
    workers = ["spain"];
    perWorker = "sequential";
  } else {
    // Model allowlist
    ollamaModel = p.ollama_model;
    if (typeof ollamaModel !== "string" || !(ALLOWED_OLLAMA_MODELS as readonly string[]).includes(ollamaModel)) {
      problems.push(`ollama_model "${String(ollamaModel)}" is not allowlisted (allowed: ${ALLOWED_OLLAMA_MODELS.join(", ")})`);
    }

    // Arms allowlist
    if (!Array.isArray(p.arms) || p.arms.length < 2) {
      problems.push("arms must be a list of at least 2 allowlisted arms (treatment + in-sweep control)");
    } else {
      const seen = new Set<string>();
      for (const a of p.arms) {
        if (typeof a !== "string" || !(ALLOWED_MIXED_ARMS as readonly string[]).includes(a)) {
          problems.push(`arm "${String(a)}" is not allowlisted`);
        } else if (seen.has(a)) {
          problems.push(`arm "${a}" is repeated`);
        } else {
          seen.add(a);
          arms.push(a as AllowedMixedArm);
        }
      }
    }

    // Thinking flag
    thinking = p.thinking ?? false;
    if (typeof thinking !== "boolean") {
      problems.push("thinking must be a boolean");
    }

    // Workers allowlist
    if (!Array.isArray(p.workers) || p.workers.length === 0) {
      problems.push(`workers must be a non-empty subset of [${ALLOWED_WORKERS.join(", ")}]`);
    } else {
      const seen = new Set<string>();
      for (const w of p.workers) {
        if (typeof w !== "string" || !(ALLOWED_WORKERS as readonly string[]).includes(w)) {
          problems.push(`worker "${String(w)}" is not allowlisted (allowed: ${ALLOWED_WORKERS.join(", ")})`);
        } else if (seen.has(w)) {
          problems.push(`worker "${w}" is repeated`);
        } else {
          seen.add(w);
          workers.push(w as AllowedWorker);
        }
      }
    }

    if (perWorker !== "parallel" && perWorker !== "sequential") {
      problems.push(`per_worker must be "parallel" or "sequential"`);
    }
  }

  // Runs allowlist (5 = screen, 10 = guide-change)
  const runs = p.runs;
  if (typeof runs !== "number" || !(ALLOWED_RUN_COUNTS as readonly number[]).includes(runs)) {
    problems.push(`runs must be one of ${ALLOWED_RUN_COUNTS.join(" or ")} (got ${String(runs)})`);
  }

  const maxUsd = p.max_usd;
  if (!isFiniteNum(maxUsd) || maxUsd < MIN_TEMPLATE_USD || maxUsd > MAX_TEMPLATE_USD) {
    problems.push(`max_usd must be a number between ${MIN_TEMPLATE_USD} and ${MAX_TEMPLATE_USD} (got ${String(maxUsd)})`);
  }

  const budgetUsd = p.budget_usd ?? maxUsd;
  if (!isFiniteNum(budgetUsd) || budgetUsd <= 0 || budgetUsd > QUEUE_LIMITS.maxBudgetUsd) {
    problems.push(`budget_usd must be between 0 and ${QUEUE_LIMITS.maxBudgetUsd}`);
  } else if (isFiniteNum(maxUsd) && maxUsd > budgetUsd) {
    problems.push(`max_usd ($${maxUsd}) exceeds budget_usd ($${budgetUsd})`);
  }

  const timeoutMin = p.timeout_min ?? 90;
  if (!isFiniteNum(timeoutMin) || !Number.isInteger(timeoutMin) || timeoutMin < MIN_TIMEOUT_MIN || timeoutMin > MAX_TIMEOUT_MIN) {
    problems.push(`timeout_min must be an integer between ${MIN_TIMEOUT_MIN} and ${MAX_TIMEOUT_MIN}`);
  }

  const slug = p.slug;
  if (slug !== undefined && (typeof slug !== "string" || !SLUG_RE.test(slug))) {
    problems.push(`slug "${String(slug)}" must match /^[a-z0-9-]+$/`);
  }

  const harnessDir = isCanary
    ? "lab"
    : isCloud && cloudScript
      ? cloudScripts[cloudScript]!.harnessDir
      : "customer-ops";
  const isUnversioned = harnessDir === "experiment" || harnessDir === "lab";
  const dirVersions: ReadonlySet<string> = isUnversioned
    ? new Set([EXPERIMENT_HARNESS_ID])
    : (ctx.harnessVersionsByDir?.[harnessDir] ?? (harnessDir === "customer-ops" ? ctx.harnessVersions : new Set<string>()));
  const dirLatest: string | null = isUnversioned
    ? EXPERIMENT_HARNESS_ID
    : (ctx.latestHarnessVersionByDir?.[harnessDir] ?? (harnessDir === "customer-ops" ? ctx.latestHarnessVersion : null));

  const harness = p.harness ?? dirLatest ?? undefined;
  if (!nonEmptyStr(harness)) {
    problems.push(`harness version id is required (no versions logged in field/${harnessDir}/versions.jsonl)`);
  } else if (!dirVersions.has(harness)) {
    problems.push(
      isUnversioned
        ? `harness "${harness}" must be "${EXPERIMENT_HARNESS_ID}" for experiment/lab sweeps`
        : `harness "${harness}" is not logged in field/${harnessDir}/versions.jsonl`,
    );
  }

  if (problems.length > 0) return { problems };

  const today = ctx.today ?? todayIso();
  const queueId = ctx.derived.nextId;
  const estimateUsd = isFiniteNum(p.estimate_usd)
    ? p.estimate_usd
    : isCanary && candidateModel
      ? (() => {
          const plan = planCanarySweep(candidateModel, controlModel);
          const subset = selectedCanaries.length > 0 ? plan.canaries.filter((c) => selectedCanaries.includes(c.id)) : plan.canaries;
          const scale = (runs as number) / 5;
          const rawEst = subset.reduce((s, c) => s + (c.kind === "behavior" ? c.est_usd_both * scale : c.est_usd_both), 0);
          return Math.min(maxUsd as number, Math.max(0.05, Math.round(rawEst * 100) / 100));
        })()
      : isCloud && cloudScript
        ? Math.min(maxUsd as number, Math.max(0.05, Math.round(cloudScripts[cloudScript]!.estimatePerBatchUsd * (runs as number) * 100) / 100))
        : defaultEstimateUsd(arms.length, runs as number, workers.length, maxUsd as number);

  const openedEvent: QueueOpenedEvent = {
    ts: today,
    id: queueId,
    event: "opened",
    source: p.source as QueueSource,
    claim: p.claim as string,
    expect: p.expect as string,
    falsified_if: p.falsified_if as string,
    control: p.control as string,
    budget_usd: budgetUsd as number,
    estimate_usd: estimateUsd,
    lands_in: p.lands_in as string[],
    ...(nonEmptyStr(p.detail) ? { detail: p.detail } : {}),
    ...(nonEmptyStr(p.data) ? { data: p.data } : isCanary ? { data: CANARY_SWEEP_SCRIPT } : isCloud && cloudScript ? { data: cloudScript } : {}),
    ...(p.brief && typeof p.brief === "object" ? { brief: p.brief as WatchBrief } : {}),
  };

  problems.push(...validateOpenedEvent(openedEvent, "planned queue event"));
  if (problems.length > 0) return { problems };

  const slugSuffix = typeof slug === "string" ? `.${slug}` : "";
  const jobPath =
    harnessDir === "lab"
      ? posix.join(LAB_SWEEP_DIR, `${queueId}${slugSuffix}.job.json`)
      : harnessDir === "experiment" && cloudScript
        ? posix.join(posix.dirname(cloudScript), `${queueId}${slugSuffix}.job.json`)
        : `field/${harnessDir}/runs/${queueId}${slugSuffix}.job.json`;

  const job: RiojaJob = isCanary && candidateModel
    ? {
        queue_id: queueId,
        harness: harness as string,
        workers: ["spain"],
        per_worker: "sequential",
        argv: [
          "./run",
          CANARY_SWEEP_SCRIPT,
          "--candidate",
          candidateModel,
          "--control",
          controlModel,
          "--runs",
          String(runs),
          ...(selectedCanaries.length > 0 ? ["--canaries", selectedCanaries.join(",")] : []),
          "--max-usd",
          String(maxUsd),
          "--log",
          "{out}/{worker}.log",
        ],
        estimate_usd: estimateUsd,
        max_usd: maxUsd as number,
        timeout_min: timeoutMin as number,
      }
    : isCloud && cloudScript
    ? (() => {
        const rawWorkers = (raw as Record<string, unknown>).workers;
        const requestedWorkers = Array.isArray(rawWorkers)
          ? rawWorkers.filter(
              (w): w is "spain" | "france" | "italy" => w === "spain" || w === "france" || w === "italy",
            )
          : [];
        const cloudWorkers = requestedWorkers.length > 0 ? [...new Set(requestedWorkers)] : ["spain"];
        return {
          queue_id: queueId,
          harness: harness as string,
          workers: cloudWorkers,
          per_worker: cloudWorkers.length > 1 ? ("parallel" as const) : ("sequential" as const),
          argv: ["./run", cloudScript, "--runs", String(runs), "--log", "{out}/{worker}.log"],
          estimate_usd: estimateUsd,
          max_usd: maxUsd as number,
          timeout_min: timeoutMin as number,
        };
      })()
    : (() => {
        const thinkingFlag = thinking ? ["--thinking"] : [];
        const preflightArm = pickPreflightArm(arms);
        return {
          queue_id: queueId,
          harness: harness as string,
          workers,
          per_worker: perWorker as "parallel" | "sequential",
          argv: [
            "./run",
            MIXED_MODEL_SCRIPT,
            "--arms",
            arms.join(","),
            "--runs",
            String(runs),
            "--ollama-model",
            ollamaModel as string,
            ...thinkingFlag,
            "--log",
            "{out}/{worker}.log",
          ],
          preflight_argv: [
            "./run",
            MIXED_MODEL_SCRIPT,
            "--arms",
            preflightArm,
            "--runs",
            "1",
            "--scenario",
            DEFAULT_PREFLIGHT_SCENARIO,
            "--ollama-model",
            ollamaModel as string,
            ...thinkingFlag,
            "--log",
            "{out}/{worker}-preflight.log",
          ],
          estimate_usd: estimateUsd,
          max_usd: maxUsd as number,
          timeout_min: timeoutMin as number,
        };
      })();

  const nextDerived = deriveQueue([...ctx.events, openedEvent], today);
  const jobCheck = validateJob(job, jobPath, {
    derived: nextDerived,
    harnessVersions: dirVersions,
    exists: ctx.exists,
  });
  problems.push(...jobCheck.problems);
  if (problems.length > 0) return { problems };

  const branch = `launch-${queueId}${typeof slug === "string" ? `-${slug}` : ""}`;
  const prTitle = isCanary && candidateModel
    ? `${queueId}: launch canary sweep ${candidateModel} vs ${controlModel} (${runs} runs on spain)`
    : isCloud && cloudScript
      ? `${queueId}: launch cloud sweep ${cloudScript.split("/").at(-1)} (${runs} runs on spain)`
      : `${queueId}: launch ${ollamaModel} sweep (${arms.length} arms × ${runs} runs)`;
  const prBody = isCanary && candidateModel
    ? [
        `Combined Launch PR generated by \`rioja plan\` (\`canary-sweep\` template on \`spain\`).`,
        "",
        `- **Queue item:** \`${queueId}\` (appended to \`docs/queue.jsonl\`)`,
        `- **Job file:** \`${jobPath}\``,
        `- **Models:** candidate \`${candidateModel}\` vs. in-sweep control \`${controlModel}\``,
        `- **Canaries:** ${selectedCanaries.length > 0 ? selectedCanaries.map((c) => `\`${c}\``).join(", ") : "all 4 (`06a`, `07h`, `07i`, `09c`)"} (\`${runs}\` behavior runs on \`spain\`)`,
        `- **Budget:** estimate \`$${estimateUsd.toFixed(2)}\`, hard cap \`$${(maxUsd as number).toFixed(2)}\`, timeout \`${timeoutMin}m\``,
        "",
        `Once merged, \`rioja\` on \`spain\` will pick up \`${jobPath}\` automatically.`,
      ].join("\n")
    : isCloud && cloudScript
    ? [
        `Combined Launch PR generated by \`rioja plan\` (\`cloud-sweep\` template on \`spain\`).`,
        "",
        `- **Queue item:** \`${queueId}\` (appended to \`docs/queue.jsonl\`)`,
        `- **Job file:** \`${jobPath}\``,
        `- **Script:** \`${cloudScript}\` (\`${runs}\` batches on \`spain\`, Haiku-only via budget-capped proxy)`,
        `- **Budget:** estimate \`$${estimateUsd.toFixed(2)}\`, hard cap \`$${(maxUsd as number).toFixed(2)}\`, timeout \`${timeoutMin}m\``,
        "",
        `Once merged, \`rioja\` on \`spain\` will pick up \`${jobPath}\` automatically.`,
      ].join("\n")
    : [
        `Combined Launch PR generated by \`rioja plan\` (\`mixed-model-sweep\` template).`,
        "",
        `- **Queue item:** \`${queueId}\` (appended to \`docs/queue.jsonl\`)`,
        `- **Job file:** \`${jobPath}\``,
        `- **Model:** \`${ollamaModel}\` (\`thinking=${String(thinking)}\`)`,
        `- **Arms:** ${arms.map((a) => `\`${a}\``).join(", ")}`,
        `- **Workers:** ${workers.join(", ")} (\`${perWorker}\`, \`${runs}\` batches/worker)`,
        `- **Budget:** estimate \`$${estimateUsd.toFixed(2)}\`, hard cap \`$${(maxUsd as number).toFixed(2)}\`, timeout \`${timeoutMin}m\``,
        "",
        `Once merged, \`rioja\` on \`spain\` will pick up \`${jobPath}\` automatically.`,
      ].join("\n");

  return {
    plan: {
      template: isCanary ? "canary-sweep" : isCloud ? "cloud-sweep" : "mixed-model-sweep",
      queueId,
      openedEvent,
      jobPath,
      job,
      branch,
      prTitle,
      prBody,
    },
    problems: [],
  };
}

function parseVersionIds(text: string): string[] {
  const versionIds: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const obj = JSON.parse(line) as { id?: unknown; version?: unknown };
    const id = typeof obj.id === "string" && obj.id !== "" ? obj.id : typeof obj.version === "string" && obj.version !== "" ? obj.version : "";
    if (id) versionIds.push(id);
  }
  return versionIds;
}

function readVersionIds(versionsPath: string): string[] {
  if (!existsSync(versionsPath)) return [];
  return parseVersionIds(readFileSync(versionsPath, "utf8"));
}

/** Load queue + per-harness version context from a git ref (e.g. `origin/master`), falling back to disk. */
export function loadPlanContextFromRef(repoRoot: string, ref = "origin/master", today = todayIso()): PlanContext {
  const gitShow = (relPath: string): string | null => {
    try {
      return execFileSync("git", ["-C", repoRoot, "show", `${ref}:${relPath}`], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        maxBuffer: 16 * 1024 * 1024,
      });
    } catch {
      return null;
    }
  };
  const queueText = gitShow("docs/queue.jsonl");
  if (queueText === null) return loadPlanContextFromDisk(repoRoot, today);

  const { events } = parseQueueText(queueText);
  const derived = deriveQueue(events, today);

  const harnessVersionsByDir: Record<string, ReadonlySet<string>> = {};
  const latestHarnessVersionByDir: Record<string, string | null> = {};
  let fieldEntries: string[] = [];
  try {
    fieldEntries = execFileSync("git", ["-C", repoRoot, "ls-tree", "--name-only", ref, "field/"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s.startsWith("field/"));
  } catch {
    fieldEntries = [];
  }
  for (const entry of fieldEntries) {
    const dir = entry.slice("field/".length);
    if (!dir || dir.includes("/")) continue;
    const vText = gitShow(`field/${dir}/versions.jsonl`);
    if (vText === null) continue;
    const ids = parseVersionIds(vText);
    harnessVersionsByDir[dir] = new Set(ids);
    latestHarnessVersionByDir[dir] = ids.at(-1) ?? null;
  }

  const custVersions = harnessVersionsByDir["customer-ops"] ?? new Set<string>();
  const custLatest = latestHarnessVersionByDir["customer-ops"] ?? null;
  const cloudScriptsText = gitShow(CLOUD_SWEEP_SCRIPTS_PATH);
  let cloudScripts = CLOUD_SWEEP_SCRIPTS;
  if (cloudScriptsText !== null) {
    try {
      cloudScripts = parseCloudSweepScripts(cloudScriptsText);
    } catch {
      cloudScripts = CLOUD_SWEEP_SCRIPTS;
    }
  }
  return {
    events,
    derived,
    harnessVersions: custVersions,
    latestHarnessVersion: custLatest,
    harnessVersionsByDir,
    latestHarnessVersionByDir,
    cloudScripts,
    exists: (relPath) => {
      try {
        execFileSync("git", ["-C", repoRoot, "cat-file", "-e", `${ref}:${relPath}`], { stdio: "ignore" });
        return true;
      } catch {
        return false;
      }
    },
    today,
  };
}

/** Load queue + per-harness version context from a repo root on disk. */
export function loadPlanContextFromDisk(repoRoot: string, today = todayIso()): PlanContext {
  const queuePath = join(repoRoot, "docs", "queue.jsonl");
  const queueText = existsSync(queuePath) ? readFileSync(queuePath, "utf8") : "";
  const { events } = parseQueueText(queueText);
  const derived = deriveQueue(events, today);

  const harnessVersionsByDir: Record<string, ReadonlySet<string>> = {};
  const latestHarnessVersionByDir: Record<string, string | null> = {};
  const fieldDir = join(repoRoot, "field");
  if (existsSync(fieldDir)) {
    for (const entry of readdirSync(fieldDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const ids = readVersionIds(join(fieldDir, entry.name, "versions.jsonl"));
      harnessVersionsByDir[entry.name] = new Set(ids);
      latestHarnessVersionByDir[entry.name] = ids.at(-1) ?? null;
    }
  }
  const custVersions = harnessVersionsByDir["customer-ops"] ?? new Set<string>();
  const custLatest = latestHarnessVersionByDir["customer-ops"] ?? null;
  const diskCloudScripts = loadCloudSweepScriptsFromDisk(repoRoot);
  return {
    events,
    derived,
    harnessVersions: custVersions,
    latestHarnessVersion: custLatest,
    harnessVersionsByDir,
    latestHarnessVersionByDir,
    cloudScripts: Object.keys(diskCloudScripts).length > 0 ? diskCloudScripts : CLOUD_SWEEP_SCRIPTS,
    exists: (relPath) => existsSync(join(repoRoot, relPath)),
    today,
  };
}

/** Append the planned `opened` event to `docs/queue.jsonl` and write the job file. */
export function writeLaunchPlan(repoRoot: string, plan: LaunchPlan): { queuePath: string; jobFullPath: string } {
  const queuePath = join(repoRoot, "docs", "queue.jsonl");
  const jobFullPath = join(repoRoot, plan.jobPath);
  if (existsSync(jobFullPath)) {
    throw new Error(`job file already exists: ${plan.jobPath}`);
  }
  mkdirSync(dirname(jobFullPath), { recursive: true });
  appendFileSync(queuePath, `${JSON.stringify(plan.openedEvent)}\n`, "utf8");
  writeFileSync(jobFullPath, `${JSON.stringify(plan.job, null, 2)}\n`, "utf8");
  return { queuePath, jobFullPath };
}
