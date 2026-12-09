// Field -> Observatory Privacy-Safe Trace Counter Derivation (zero LLM cost).
//
// Implements `docs/ecosystem.md#field--observatory-three-kinds-of-signal`:
// - Streams trace JSONL files locally (e.g., `/srv/traces/q-*/`) and derives
//   purely numeric counters (turns, tokens, cache hit rate, estimated API cost,
//   stop reasons, tool calls, tool errors, API errors, mean turn ms) grouped by
//   model and by sweep job.
// - Exports ONLY aggregated numeric summaries — zero prompts, customer text, or
//   tool payloads cross the privacy boundary.
// - Also scans `field/*/versions.jsonl` for unqueued general harness claims
//   (`claim !== "domain only"` and no `lab` queue link).
//
// Usage:
//   npm run observatory:counters
//   npm run observatory:counters -- --traces /srv/traces --work-dir /srv/observatory --recent-jobs 10

import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { cost } from "../../kit/anthropic/usage.ts";

export type CounterBucket = {
  files: number;
  turns: number;
  api_errors: number;
  input_tokens: number;
  output_tokens: number;
  cache_creation_tokens: number;
  cache_read_tokens: number;
  cache_hit_pct: number;
  est_cost_usd: number;
  total_ms: number;
  mean_ms: number;
  tool_calls: number;
  tool_errors: number;
  stop_reasons: Record<string, number>;
};

export type UnqueuedFieldClaim = {
  harness: string;
  version_id: string;
  ts: string;
  origin: string;
  claim: string;
};

export type FieldCountersReport = {
  kind: "observatory-field-counters";
  generated_at: string;
  traces_root: string;
  jobs_scanned: string[];
  totals: CounterBucket;
  by_harness: Record<string, CounterBucket>;
  by_version: Record<string, CounterBucket>;
  by_model: Record<string, CounterBucket>;
  by_job: Record<string, CounterBucket>;
  unqueued_field_claims: UnqueuedFieldClaim[];
};

export function emptyBucket(): CounterBucket {
  return {
    files: 0,
    turns: 0,
    api_errors: 0,
    input_tokens: 0,
    output_tokens: 0,
    cache_creation_tokens: 0,
    cache_read_tokens: 0,
    cache_hit_pct: 0,
    est_cost_usd: 0,
    total_ms: 0,
    mean_ms: 0,
    tool_calls: 0,
    tool_errors: 0,
    stop_reasons: {},
  };
}

export function finalizeBucket(b: CounterBucket): CounterBucket {
  const totalIn = b.input_tokens + b.cache_creation_tokens + b.cache_read_tokens;
  b.cache_hit_pct = totalIn > 0 ? Math.round((b.cache_read_tokens / totalIn) * 1000) / 10 : 0;
  b.mean_ms = b.turns > 0 ? Math.round(b.total_ms / b.turns) : 0;
  b.est_cost_usd = Math.round(b.est_cost_usd * 10000) / 10000;
  return b;
}

type RawTraceLine = {
  ms?: number;
  error?: unknown;
  env?: {
    kind?: string;
    harness?: { id?: string };
  };
  request?: {
    model?: string;
    messages?: { role?: string; content?: unknown }[];
  };
  response?: {
    model?: string;
    stop_reason?: string | null;
    content?: { type?: string }[];
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cache_creation_input_tokens?: number | null;
      cache_read_input_tokens?: number | null;
    };
  };
};

function inferHarnessName(line: RawTraceLine, defaultHarness: string): string {
  const kind = line.env?.kind ?? "";
  if (kind.startsWith("spygame")) return "spygame";
  if (kind.startsWith("customer-ops")) return "customer-ops";
  return defaultHarness;
}

/** Count `tool_result` blocks with `is_error === true` on the latest user message only (avoids double-counting history). */
function countLatestToolErrors(messages: readonly { role?: string; content?: unknown }[] | undefined): number {
  if (!messages || messages.length === 0) return 0;
  const last = messages[messages.length - 1];
  if (!last || last.role !== "user" || !Array.isArray(last.content)) return 0;
  let count = 0;
  for (const block of last.content) {
    if (block && typeof block === "object" && (block as { type?: unknown }).type === "tool_result" && (block as { is_error?: unknown }).is_error === true) {
      count++;
    }
  }
  return count;
}

/** Accumulate a single parsed trace JSONL line into a counter bucket. */
export function accumulateTraceLine(bucket: CounterBucket, line: RawTraceLine): string {
  bucket.turns += 1;
  if (typeof line.ms === "number" && Number.isFinite(line.ms) && line.ms >= 0) {
    bucket.total_ms += line.ms;
  }
  if (line.error) {
    bucket.api_errors += 1;
  }
  bucket.tool_errors += countLatestToolErrors(line.request?.messages);

  const model = line.response?.model ?? line.request?.model ?? "unknown";
  const usage = line.response?.usage;
  if (usage) {
    const inp = usage.input_tokens ?? 0;
    const out = usage.output_tokens ?? 0;
    const cc = usage.cache_creation_input_tokens ?? 0;
    const cr = usage.cache_read_input_tokens ?? 0;
    bucket.input_tokens += inp;
    bucket.output_tokens += out;
    bucket.cache_creation_tokens += cc;
    bucket.cache_read_tokens += cr;
    const est = cost(
      {
        input_tokens: inp,
        output_tokens: out,
        cache_creation_input_tokens: cc,
        cache_read_input_tokens: cr,
      },
      model,
    );
    if (typeof est === "number" && Number.isFinite(est)) {
      bucket.est_cost_usd += est;
    }
  }

  const stop = line.response?.stop_reason;
  if (stop) {
    bucket.stop_reasons[stop] = (bucket.stop_reasons[stop] ?? 0) + 1;
  }

  const content = line.response?.content;
  if (Array.isArray(content)) {
    for (const block of content) {
      if (block?.type === "tool_use") bucket.tool_calls += 1;
    }
  }

  return model;
}

/** Stream-read a single `.jsonl` trace file into totals, by-harness, by-version, by-model, and job buckets. */
export async function processTraceFile(
  filePath: string,
  jobKey: string,
  defaultHarness: string,
  totals: CounterBucket,
  byHarness: Record<string, CounterBucket>,
  byVersion: Record<string, CounterBucket>,
  byModel: Record<string, CounterBucket>,
  byJob: Record<string, CounterBucket>,
): Promise<void> {
  totals.files += 1;
  const jobBucket = (byJob[jobKey] ??= emptyBucket());
  jobBucket.files += 1;
  const modelsSeen = new Set<string>();
  const harnessesSeen = new Set<string>();
  const versionsSeen = new Set<string>();

  const rl = createInterface({ input: createReadStream(filePath, { encoding: "utf8" }), crlfDelay: Infinity });
  for await (const raw of rl) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    let parsed: RawTraceLine;
    try {
      parsed = JSON.parse(trimmed) as RawTraceLine;
    } catch {
      continue;
    }
    const model = accumulateTraceLine(totals, parsed);
    accumulateTraceLine(jobBucket, parsed);
    const modelBucket = (byModel[model] ??= emptyBucket());
    accumulateTraceLine(modelBucket, parsed);
    modelsSeen.add(model);

    const harness = inferHarnessName(parsed, defaultHarness);
    const harnessBucket = (byHarness[harness] ??= emptyBucket());
    accumulateTraceLine(harnessBucket, parsed);
    harnessesSeen.add(harness);

    const versionId = parsed.env?.harness?.id ?? "unversioned";
    const versionKey = `${harness}@${versionId}`;
    const versionBucket = (byVersion[versionKey] ??= emptyBucket());
    accumulateTraceLine(versionBucket, parsed);
    versionsSeen.add(versionKey);
  }
  for (const m of modelsSeen) byModel[m]!.files += 1;
  for (const h of harnessesSeen) byHarness[h]!.files += 1;
  for (const v of versionsSeen) byVersion[v]!.files += 1;
}

function walkJsonlFiles(dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkJsonlFiles(full, out);
    } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      out.push(full);
    }
  }
}

// Scan `field/<harness>/versions.jsonl` for general harness claims not yet linked to a `q-NNN` lab item.
export function collectUnqueuedFieldClaims(repoRoot: string): UnqueuedFieldClaim[] {
  const fieldDir = join(repoRoot, "field");
  if (!existsSync(fieldDir)) return [];
  const claims: UnqueuedFieldClaim[] = [];
  for (const entry of readdirSync(fieldDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const vPath = join(fieldDir, entry.name, "versions.jsonl");
    if (!existsSync(vPath)) continue;
    for (const raw of readFileSync(vPath, "utf8").split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      try {
        const rec = JSON.parse(line) as {
          ts?: string;
          id?: string;
          origin?: string;
          claim?: string;
          lab?: string | null;
        };
        const claimText = (rec.claim ?? "").trim();
        if (!claimText || /^domain[- ]only\b/i.test(claimText)) continue;
        if (rec.lab) continue;
        claims.push({
          harness: entry.name,
          version_id: rec.id ?? "unknown",
          ts: rec.ts ?? "",
          origin: rec.origin ?? "unknown",
          claim: claimText,
        });
      } catch {
        // skip malformed line
      }
    }
  }
  return claims;
}

export async function runFieldCounters(opts: {
  repoRoot: string;
  tracesRoot: string;
  workDir: string;
  recentJobs?: number;
  now?: Date;
}): Promise<{ report: FieldCountersReport; outPath: string }> {
  const now = opts.now ?? new Date();
  const generatedAt = now.toISOString();
  const recentJobs = opts.recentJobs ?? 8;

  const totals = emptyBucket();
  const byHarness: Record<string, CounterBucket> = {};
  const byVersion: Record<string, CounterBucket> = {};
  const byModel: Record<string, CounterBucket> = {};
  const byJob: Record<string, CounterBucket> = {};
  const jobsScanned: string[] = [];

  if (existsSync(opts.tracesRoot)) {
    // 1. Most recent `q-*` sweep trace directories by mtime (newest first).
    const qDirs = readdirSync(opts.tracesRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory() && /^q-\d+/.test(e.name))
      .map((e) => ({ name: e.name, path: join(opts.tracesRoot, e.name), mtime: statSync(join(opts.tracesRoot, e.name)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime || b.name.localeCompare(a.name))
      .slice(0, recentJobs);

    for (const qd of qDirs) {
      jobsScanned.push(qd.name);
      const files: string[] = [];
      walkJsonlFiles(qd.path, files);
      for (const f of files) {
        const rel = relative(qd.path, f);
        const firstSeg = rel.split(/[\\/]/)[0] ?? qd.name;
        const jobKey = firstSeg.endsWith(".jsonl") ? qd.name : basename(firstSeg);
        await processTraceFile(f, jobKey, "customer-ops", totals, byHarness, byVersion, byModel, byJob);
      }
    }

    // 2. Spygame trace files under `<tracesRoot>/spygame/` or `<tracesRoot>/raw/spygame-*.jsonl`.
    const spyFiles: string[] = [];
    walkJsonlFiles(join(opts.tracesRoot, "spygame"), spyFiles);
    const rawDir = join(opts.tracesRoot, "raw");
    if (existsSync(rawDir)) {
      for (const entry of readdirSync(rawDir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.startsWith("spygame-") && entry.name.endsWith(".jsonl")) {
          spyFiles.push(join(rawDir, entry.name));
        }
      }
    }
    if (spyFiles.length > 0) {
      jobsScanned.push("spygame");
      for (const f of spyFiles) {
        await processTraceFile(f, "spygame", "spygame", totals, byHarness, byVersion, byModel, byJob);
      }
    }
  }

  finalizeBucket(totals);
  for (const b of Object.values(byHarness)) finalizeBucket(b);
  for (const b of Object.values(byVersion)) finalizeBucket(b);
  for (const b of Object.values(byModel)) finalizeBucket(b);
  for (const b of Object.values(byJob)) finalizeBucket(b);

  const unqueuedClaims = collectUnqueuedFieldClaims(opts.repoRoot);

  const report: FieldCountersReport = {
    kind: "observatory-field-counters",
    generated_at: generatedAt,
    traces_root: opts.tracesRoot,
    jobs_scanned: jobsScanned,
    totals,
    by_harness: byHarness,
    by_version: byVersion,
    by_model: byModel,
    by_job: byJob,
    unqueued_field_claims: unqueuedClaims,
  };

  const outPath = join(opts.workDir, "scratch", "counters", `${generatedAt.slice(0, 10)}.json`);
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
      "recent-jobs": { type: "string", default: "8" },
    },
  });

  const tracesRoot = values.traces ?? process.env.RIOJA_TRACES ?? process.env.HARNESS_TRACES_DIR ?? "/srv/traces";
  const workDir = values["work-dir"] ?? process.env.OBSERVATORY_DIR ?? ROOT;
  const recentJobs = Math.max(1, Number.parseInt(values["recent-jobs"] ?? "8", 10) || 8);

  runFieldCounters({ repoRoot: ROOT, tracesRoot, workDir, recentJobs }).then(({ report, outPath }) => {
    const t = report.totals;
    console.log(
      `observatory-counters: jobs=${report.jobs_scanned.length}, files=${t.files}, turns=${t.turns}, cache_hit=${t.cache_hit_pct}%, tool_calls=${t.tool_calls}, tool_errors=${t.tool_errors}, api_errors=${t.api_errors}, est_cost=$${t.est_cost_usd.toFixed(4)}, unqueued_claims=${report.unqueued_field_claims.length}`,
    );
    console.log(`wrote ${relative(workDir, outPath)}`);
  });
}
