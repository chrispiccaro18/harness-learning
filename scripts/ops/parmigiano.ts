// `parmigiano` — Italian cheese failed-trace classifier on `italy`'s GPU
// (`gemma4:e4b-lab16k`), orchestrated from `spain` over Tailscale (zero file
// sync, zero API cost, cooperative `.sweep.lock` + NUT UPS yield).
//
// 1. Streams recent `/srv/traces/q-*/*.jsonl` trace files deterministically and
//    extracts anomalous traces (API errors, tool errors, max_tokens truncation,
//    high turn count >= 12, or repeated identical tool loops >= 4).
// 2. Classifies the top anomalous traces into a fixed 6-category harness
//    failure taxonomy using `italy`'s `gemma4:e4b-lab16k` via `runWithCheeseYield()`
//    (checking `/srv/chorizo/lock/owner.json` for `italy` + NUT UPS before every
//    Ollama call so it yields cleanly if `rioja` starts a sweep on `italy`).
// 3. Falls back deterministically if `italy` is busy, offline, or `--no-llm`.
// 4. Writes `<workDir>/scratch/parmigiano/YYYY-MM-DD.json` for Private Tasting
//    Room (`:8443` Health & Telemetry tab).
//
// Usage:
//   npm run ops:parmigiano
//   npm run ops:parmigiano -- --traces /srv/traces --work-dir /srv/observatory --recent-jobs 12 --max-traces 15

import { createReadStream, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { textOf } from "../../kit/anthropic/blocks.ts";
import type { Model } from "../../kit/anthropic/fakes.ts";
import { ollamaModel } from "../../kit/ollama/model.ts";
import { type CheeseGuardOptions, runWithCheeseYield } from "./cheese-guard.ts";

export const FAILURE_MODES = [
  "tool_arg_error",
  "gate_denial",
  "loop_spin",
  "skipped_tool_or_context",
  "api_or_transport",
  "other_or_benign",
] as const;
export type FailureMode = (typeof FAILURE_MODES)[number];

const FAILURE_MODE_SET = new Set<string>(FAILURE_MODES);

export type AnomalySignal = "api_error" | "tool_error" | "max_tokens" | "high_turns" | "repeated_tool_loop";

export type TraceAnomaly = {
  job: string;
  file: string;
  model: string;
  turns: number;
  api_errors: number;
  tool_errors: number;
  max_tokens_hits: number;
  max_consecutive_tool: { name: string; count: number } | null;
  signals: AnomalySignal[];
  severity_score: number;
  error_snippets: string[];
  tool_sequence: string[];
};

export type ClassifiedAnomaly = TraceAnomaly & {
  category: FailureMode;
  reason: string;
  harness_fix_hint?: string;
  classified_by: "llm" | "deterministic";
};

export type ParmigianoReport = {
  kind: "parmigiano-trace-audit";
  agent: "parmigiano";
  generated_at: string;
  traces_root: string;
  model: string | null;
  wall_s: number;
  jobs_scanned: string[];
  traces_scanned: number;
  anomalies_found: number;
  classified_llm: number;
  classified_deterministic: number;
  yielded?: string;
  by_category: Record<FailureMode, number>;
  top_category: FailureMode | null;
  items: ClassifiedAnomaly[];
};

type RawTraceLine = {
  error?: unknown;
  request?: {
    model?: string;
    messages?: { role?: string; content?: unknown }[];
  };
  response?: {
    model?: string;
    stop_reason?: string | null;
    content?: { type?: string; name?: string; input?: unknown }[];
  };
};

function sanitizeSnippet(raw: string, maxLen = 150): string {
  return raw.replace(/\s+/g, " ").trim().slice(0, maxLen);
}

function collectJsonlFiles(dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) collectJsonlFiles(full, out);
    else if (entry.isFile() && entry.name.endsWith(".jsonl")) out.push(full);
  }
}

/** Stream a single trace `.jsonl` file and return a compact `TraceAnomaly` if any anomaly signal fires. */
export async function scanTraceFileForAnomaly(
  filePath: string,
  job: string,
  relFile: string,
): Promise<TraceAnomaly | null> {
  let turns = 0;
  let apiErrors = 0;
  let toolErrors = 0;
  let maxTokensHits = 0;
  let model = "unknown";
  const toolCalls: string[] = [];
  const errorSnippets: string[] = [];
  let prevTool = "";
  let curRun = 0;
  let bestToolRun: { name: string; count: number } | null = null;

  const rl = createInterface({
    input: createReadStream(filePath, { encoding: "utf8" }),
    crlfDelay: Infinity,
  });

  for await (const rawLine of rl) {
    const line = rawLine.trim();
    if (!line) continue;
    let parsed: RawTraceLine;
    try {
      parsed = JSON.parse(line) as RawTraceLine;
    } catch {
      continue;
    }

    turns++;
    const lineModel = parsed.response?.model ?? parsed.request?.model;
    if (lineModel && model === "unknown") model = lineModel;

    if (parsed.error !== undefined && parsed.error !== null) {
      apiErrors++;
      if (errorSnippets.length < 3) {
        const msg =
          typeof parsed.error === "string"
            ? parsed.error
            : typeof (parsed.error as { message?: unknown }).message === "string"
              ? (parsed.error as { message: string }).message
              : JSON.stringify(parsed.error);
        errorSnippets.push(`api_error: ${sanitizeSnippet(msg)}`);
      }
    }

    if (parsed.response?.stop_reason === "max_tokens") {
      maxTokensHits++;
    }

    // Inspect tool calls in response.content — key by (name + serialized input)
    // so meta-dispatchers (`call_tool` with different inner tools/args) and normal
    // multi-turn game tools (`record_monitor_verdict` on different turns) are NOT
    // falsely flagged as identical loop spins.
    if (Array.isArray(parsed.response?.content)) {
      for (const blk of parsed.response.content) {
        if (blk && blk.type === "tool_use" && typeof blk.name === "string") {
          toolCalls.push(blk.name);
          let callSig = blk.name;
          if (blk.input !== undefined) {
            try {
              callSig = `${blk.name}:${JSON.stringify(blk.input).slice(0, 240)}`;
            } catch {
              callSig = blk.name;
            }
          }
          if (callSig === prevTool) {
            curRun++;
          } else {
            prevTool = callSig;
            curRun = 1;
          }
          if (!bestToolRun || curRun > bestToolRun.count) {
            bestToolRun = { name: blk.name, count: curRun };
          }
        }
      }
    }

    // Inspect last user message for tool_result errors (only new turn's tool results to avoid recounting)
    const msgs = parsed.request?.messages;
    if (Array.isArray(msgs) && msgs.length > 0) {
      const lastMsg = msgs[msgs.length - 1];
      if (lastMsg && lastMsg.role === "user" && Array.isArray(lastMsg.content)) {
        for (const blk of lastMsg.content as { type?: string; is_error?: boolean; content?: unknown }[]) {
          if (blk && blk.type === "tool_result" && blk.is_error) {
            toolErrors++;
            if (errorSnippets.length < 3) {
              const txt =
                typeof blk.content === "string"
                  ? blk.content
                  : Array.isArray(blk.content)
                    ? blk.content
                        .map((c: { text?: string }) => (typeof c?.text === "string" ? c.text : ""))
                        .join(" ")
                    : JSON.stringify(blk.content ?? "");
              errorSnippets.push(`tool_error: ${sanitizeSnippet(txt)}`);
            }
          }
        }
      }
    }
  }

  const signals: AnomalySignal[] = [];
  if (apiErrors > 0) signals.push("api_error");
  if (toolErrors > 0) signals.push("tool_error");
  if (maxTokensHits > 0) signals.push("max_tokens");
  if (turns >= 12) signals.push("high_turns");
  if (bestToolRun && bestToolRun.count >= 4) signals.push("repeated_tool_loop");

  if (signals.length === 0) return null;

  // Prioritize real API/tool errors and truncations above turn-count or loop heuristics
  const severity =
    apiErrors * 20 +
    toolErrors * 10 +
    maxTokensHits * 10 +
    (bestToolRun && bestToolRun.count >= 4 ? Math.min(bestToolRun.count, 10) : 0) +
    (turns >= 12 ? 1 : 0);

  return {
    job,
    file: relFile,
    model,
    turns,
    api_errors: apiErrors,
    tool_errors: toolErrors,
    max_tokens_hits: maxTokensHits,
    max_consecutive_tool: bestToolRun && bestToolRun.count >= 4 ? bestToolRun : null,
    signals,
    severity_score: severity,
    error_snippets: errorSnippets,
    tool_sequence: toolCalls.slice(-8),
  };
}

/** Deterministic fallback classifier when `italy` is busy, offline, or `--no-llm`. */
export function classifyAnomalyDeterministic(a: TraceAnomaly): {
  category: FailureMode;
  reason: string;
  harness_fix_hint?: string;
} {
  const joined = a.error_snippets.join(" ").toLowerCase();
  if (a.api_errors > 0 || a.max_tokens_hits > 0) {
    return {
      category: "api_or_transport",
      reason:
        a.api_errors > 0
          ? `${a.api_errors} provider/API error(s) during run`
          : `Hit max_tokens truncation ${a.max_tokens_hits} time(s)`,
      harness_fix_hint: "Check retry/timeout bounds or raise max_tokens cap.",
    };
  }
  if (/denied|blocked|forbidden|not allowed|gate|policy|permission|cannot_answer/i.test(joined)) {
    return {
      category: "gate_denial",
      reason: `${a.tool_errors} tool error(s) matching harness gate/policy denial`,
      harness_fix_hint: "Inspect gate rejection message for clarity or false positives.",
    };
  }
  if (/invalid|schema|required|missing|expected|type|arg|param|unknown field|json/i.test(joined)) {
    return {
      category: "tool_arg_error",
      reason: `${a.tool_errors} tool argument/schema validation error(s)`,
      harness_fix_hint: "Tighten tool description or add single-reading arg repair.",
    };
  }
  if (a.max_consecutive_tool && a.max_consecutive_tool.count >= 4) {
    return {
      category: "loop_spin",
      reason: `Repeated ${a.max_consecutive_tool.name} ${a.max_consecutive_tool.count}x in a row (${a.turns} turns)`,
      harness_fix_hint: "Add duplicate-call guard or clearer empty-result hint.",
    };
  }
  if (a.turns >= 12) {
    return {
      category: "loop_spin",
      reason: `High turn count (${a.turns} turns) with ${a.tool_errors} tool error(s)`,
      harness_fix_hint: "Inspect trace for stalled progress or missing stopWhen guard.",
    };
  }
  if (a.tool_errors > 0) {
    return {
      category: "tool_arg_error",
      reason: `${a.tool_errors} tool error(s) recorded across ${a.turns} turns`,
    };
  }
  return {
    category: "other_or_benign",
    reason: `Flagged by signals: ${a.signals.join(", ")}`,
  };
}

/** Parse strict JSON classification from local LLM response. */
export function parseLlmClassification(
  raw: string,
): { category: FailureMode; reason: string; harness_fix_hint?: string } | null {
  const m = /\{[\s\S]*\}/.exec(raw);
  if (!m) return null;
  try {
    const parsed = JSON.parse(m[0]) as {
      category?: unknown;
      reason?: unknown;
      harness_fix_hint?: unknown;
    };
    if (typeof parsed.category !== "string" || !FAILURE_MODE_SET.has(parsed.category)) return null;
    if (typeof parsed.reason !== "string" || parsed.reason.trim().length < 4) return null;
    const hint =
      typeof parsed.harness_fix_hint === "string" && parsed.harness_fix_hint.trim().length > 3
        ? sanitizeSnippet(parsed.harness_fix_hint, 140)
        : undefined;
    return {
      category: parsed.category as FailureMode,
      reason: sanitizeSnippet(parsed.reason, 160),
      ...(hint ? { harness_fix_hint: hint } : {}),
    };
  } catch {
    return null;
  }
}

const PARMIGIANO_SYSTEM = `You are Parmigiano, a trace failure-mode classifier for Harness Lab.
Given a compact JSON anomaly digest from a single agent trace, classify the primary failure mode into EXACTLY ONE of:
- tool_arg_error (bad arguments, schema mismatch, missing fields)
- gate_denial (blocked by policy hook, role check, or harness gate)
- loop_spin (repeated identical tool calls or stalled high-turn loop)
- skipped_tool_or_context (missed a required lookup or context step)
- api_or_transport (provider HTTP/timeout error or max_tokens truncation)
- other_or_benign (none of the above)

Respond with ONLY valid JSON (no prose, no markdown fences):
{"category":"<one_of_six>","reason":"<concise <=18 word reason grounded in the digest>","harness_fix_hint":"<optional <=16 word code/check fix>"}`;

/** Collect recent anomalous traces across `/srv/traces/q-*` directories. */
export async function collectTraceAnomalies(opts: {
  tracesRoot: string;
  recentJobs?: number;
}): Promise<{ jobsScanned: string[]; tracesScanned: number; anomalies: TraceAnomaly[] }> {
  const recentJobs = Math.max(1, Math.min(50, Math.round(opts.recentJobs ?? 12)));
  if (!existsSync(opts.tracesRoot)) {
    return { jobsScanned: [], tracesScanned: 0, anomalies: [] };
  }

  const jobDirs = readdirSync(opts.tracesRoot, { withFileTypes: true })
    .filter((e) => e.isDirectory() && /^q-\d+/.test(e.name))
    .map((e) => ({
      name: e.name,
      full: join(opts.tracesRoot, e.name),
      mtimeMs: statSync(join(opts.tracesRoot, e.name)).mtimeMs,
    }))
    .sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name))
    .slice(0, recentJobs);

  const anomalies: TraceAnomaly[] = [];
  let tracesScanned = 0;

  for (const jd of jobDirs) {
    const files: string[] = [];
    collectJsonlFiles(jd.full, files);
    for (const f of files) {
      tracesScanned++;
      const anomaly = await scanTraceFileForAnomaly(f, jd.name, relative(opts.tracesRoot, f));
      if (anomaly) anomalies.push(anomaly);
    }
  }

  anomalies.sort((a, b) => b.severity_score - a.severity_score || b.job.localeCompare(a.job));
  return {
    jobsScanned: jobDirs.map((j) => j.name),
    tracesScanned,
    anomalies,
  };
}

export async function runParmigiano(opts: {
  tracesRoot: string;
  workDir: string;
  recentJobs?: number;
  maxTraces?: number;
  ollamaHost?: string;
  modelName?: string;
  model?: Model;
  noLlm?: boolean;
  guardOpts?: CheeseGuardOptions;
  now?: Date;
}): Promise<{ report: ParmigianoReport; outPath: string }> {
  const t0 = Date.now();
  const maxTraces = Math.max(1, Math.min(50, Math.round(opts.maxTraces ?? 15)));
  const { jobsScanned, tracesScanned, anomalies } = await collectTraceAnomalies({
    tracesRoot: opts.tracesRoot,
    ...(opts.recentJobs !== undefined ? { recentJobs: opts.recentJobs } : {}),
  });

  const selected = anomalies.slice(0, maxTraces);
  const modelName = opts.modelName ?? process.env.PARMIGIANO_MODEL ?? "gemma4:e4b-lab16k";
  const ollamaHost = opts.ollamaHost ?? process.env.PARMIGIANO_OLLAMA_HOST ?? "http://100.98.166.20:11434";
  const model: Model | undefined = opts.noLlm
    ? undefined
    : (opts.model ?? ollamaModel({ host: ollamaHost, model: modelName }));

  const items: ClassifiedAnomaly[] = [];
  let yieldedNote: string | undefined;

  if (model && selected.length > 0) {
    const yieldRes = await runWithCheeseYield(
      selected,
      async (anomaly) => {
        try {
          const res = await model({
            model: modelName,
            max_tokens: 256,
            thinking: { type: "disabled" },
            system: PARMIGIANO_SYSTEM,
            messages: [{ role: "user", content: JSON.stringify(anomaly) }],
          });
          const parsed = parseLlmClassification(textOf(res));
          if (parsed) {
            return { ...anomaly, ...parsed, classified_by: "llm" as const };
          }
        } catch {
          // fall through to deterministic classification
        }
        return { ...anomaly, ...classifyAnomalyDeterministic(anomaly), classified_by: "deterministic" as const };
      },
      {
        // Default to checking spain's riojaHome lock for italy (zero SSH); callers on italy can pass checkLock: true
        checkLock: false,
        riojaHome: process.env.RIOJA_HOME?.trim() || "/srv/chorizo",
        workerName: "italy",
        ...opts.guardOpts,
      },
    );

    items.push(...yieldRes.completed);
    if (yieldRes.yielded) {
      yieldedNote = `${yieldRes.yieldReason}: ${yieldRes.yieldDetail} (${yieldRes.remainingCount} fell back to deterministic)`;
      for (const rem of selected.slice(yieldRes.completed.length)) {
        items.push({ ...rem, ...classifyAnomalyDeterministic(rem), classified_by: "deterministic" });
      }
    }
  } else {
    for (const anomaly of selected) {
      items.push({ ...anomaly, ...classifyAnomalyDeterministic(anomaly), classified_by: "deterministic" });
    }
  }

  const byCategory: Record<FailureMode, number> = {
    tool_arg_error: 0,
    gate_denial: 0,
    loop_spin: 0,
    skipped_tool_or_context: 0,
    api_or_transport: 0,
    other_or_benign: 0,
  };
  let llmCount = 0;
  let detCount = 0;
  for (const it of items) {
    byCategory[it.category]++;
    if (it.classified_by === "llm") llmCount++;
    else detCount++;
  }

  let topCategory: FailureMode | null = null;
  let topCount = 0;
  for (const mode of FAILURE_MODES) {
    if (byCategory[mode] > topCount) {
      topCount = byCategory[mode];
      topCategory = mode;
    }
  }

  const now = opts.now ?? new Date();
  const report: ParmigianoReport = {
    kind: "parmigiano-trace-audit",
    agent: "parmigiano",
    generated_at: now.toISOString(),
    traces_root: opts.tracesRoot,
    model: llmCount > 0 ? modelName : null,
    wall_s: Math.round((Date.now() - t0) / 100) / 10,
    jobs_scanned: jobsScanned,
    traces_scanned: tracesScanned,
    anomalies_found: anomalies.length,
    classified_llm: llmCount,
    classified_deterministic: detCount,
    ...(yieldedNote ? { yielded: yieldedNote } : {}),
    by_category: byCategory,
    top_category: topCategory,
    items,
  };

  const date = report.generated_at.slice(0, 10);
  const outPath = join(opts.workDir, "scratch", "parmigiano", `${date}.json`);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  return { report, outPath };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const ROOT = fileURLToPath(new URL("../..", import.meta.url));
  const { values } = parseArgs({
    options: {
      traces: { type: "string" },
      "work-dir": { type: "string" },
      "recent-jobs": { type: "string" },
      "max-traces": { type: "string" },
      model: { type: "string" },
      "ollama-host": { type: "string" },
      "no-llm": { type: "boolean", default: false },
    },
  });
  const tracesRoot = values.traces ?? process.env.RIOJA_TRACES ?? "/srv/traces";
  const workDir = values["work-dir"] ?? process.env.OBSERVATORY_DIR ?? ROOT;
  const recentJobs = values["recent-jobs"] ? Number.parseInt(values["recent-jobs"], 10) : 12;
  const maxTraces = values["max-traces"] ? Number.parseInt(values["max-traces"], 10) : 15;

  runParmigiano({
    tracesRoot,
    workDir,
    ...(Number.isFinite(recentJobs) ? { recentJobs } : {}),
    ...(Number.isFinite(maxTraces) ? { maxTraces } : {}),
    ...(values.model ? { modelName: values.model } : {}),
    ...(values["ollama-host"] ? { ollamaHost: values["ollama-host"] } : {}),
    noLlm: Boolean(values["no-llm"]),
  }).then(({ report, outPath }) => {
    console.log(
      `parmigiano: jobs=${report.jobs_scanned.length} traces=${report.traces_scanned} anomalies=${report.anomalies_found} llm=${report.classified_llm} det=${report.classified_deterministic} top=${report.top_category ?? "none"} wall=${report.wall_s}s${report.yielded ? ` (yielded: ${report.yielded})` : ""}`,
    );
    console.log(`wrote ${basename(dirname(outPath))}/${basename(outPath)} (${relative(workDir, outPath)})`);
  });
}
