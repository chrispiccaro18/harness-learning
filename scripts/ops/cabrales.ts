// `cabrales` — Spanish blue-cheese weekly lab catch-up digest agent on `spain`.
//
// 1. Deterministically collects the last N days (default 7) of `docs/queue.jsonl`
//    transitions (opened, ran, closed, spend, awaiting-close items) plus the
//    latest Observatory drift alerts, field trace counters, and watch meta picks
//    from `<workDir>/scratch/`.
// 2. Checks NUT UPS power via `scripts/ops/cheese-guard.ts` (skips `.sweep.lock`
//    since `spain`'s GTX 1660 Ti has zero contention with `france`/`italy`).
// 3. Hands the compact structured JSON snapshot to `spain`'s local Ollama
//    (`http://127.0.0.1:11434`, default `gemma4:e2b-lab16k`, $0 API cost) to
//    write a crisp 1-page "what moved this week & what needs your eyes" brief.
//    Falls back cleanly to a deterministic brief if Ollama is unavailable or
//    the UPS is on battery.
// 4. Writes `<workDir>/scratch/cabrales/YYYY-MM-DD.json` for the Private
//    Tasting Room (`:8443`).
//
// Usage:
//   npm run ops:cabrales
//   npm run ops:cabrales -- --work-dir /srv/observatory --days 7 --no-llm

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { textOf } from "../../kit/anthropic/blocks.ts";
import type { Model } from "../../kit/anthropic/fakes.ts";
import { ollamaModel } from "../../kit/ollama/model.ts";
import { deriveQueue, parseQueueText, QUEUE_LIMITS, type QueueEvent } from "../queue.ts";
import { checkCheeseGuard, type CheeseGuardOptions } from "./cheese-guard.ts";

export type CabralesClosedItem = {
  id: string;
  outcome: string;
  claim: string;
  spent_usd: number;
  closed_at: string;
  changed: string[];
};

export type CabralesOpenItem = {
  id: string;
  claim: string;
  age_days: number;
  spent_usd: number;
  budget_usd: number;
  expired: boolean;
  over_budget: boolean;
  has_ran: boolean;
};

export type CabralesSnapshot = {
  collected_at: string;
  window_days: number;
  since: string;
  queue: {
    open_count: number;
    max_open: number;
    opened_count: number;
    closed_count: number;
    guide_changed_count: number;
    no_change_count: number;
    inconclusive_count: number;
    open: CabralesOpenItem[];
    opened_in_window: { id: string; claim: string; ts: string; source: string }[];
    closed_in_window: CabralesClosedItem[];
    ran_events_in_window: number;
    spent_usd_in_window: number;
  };
  observatory: {
    drift_warn_count: number;
    drift_alerts: string[];
    decision_gap_count: number;
    counters_sweeps_scanned: number;
    counters_est_api_usd: number;
    dead_rules: string[];
    drifted_lockfiles: string[];
    meta_top_picks: string[];
  };
  needs_eyes: string[];
};

export type CabralesAttentionLevel = "quiet" | "review" | "action";

export type CabralesBrief = {
  kind: "cabrales-weekly-brief";
  agent: "cabrales";
  generated_at: string;
  attention: CabralesAttentionLevel;
  model: string | null;
  wall_s: number;
  summary_markdown: string;
  llm_error?: string;
  guard_yielded?: string;
  snapshot: CabralesSnapshot;
};

function defaultGitShow(repo: string): (relPath: string) => string | null {
  return (relPath: string) => {
    try {
      return execFileSync("git", ["-C", repo, "show", `origin/master:${relPath}`], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        maxBuffer: 16 * 1024 * 1024,
      });
    } catch {
      const localPath = join(repo, relPath);
      return existsSync(localPath) ? readFileSync(localPath, "utf8") : null;
    }
  };
}

function readNewestJson(workDir: string, sub: string): Record<string, unknown> | null {
  const dir = join(workDir, "scratch", sub);
  if (!existsSync(dir)) return null;
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .reverse();
  for (const f of files) {
    try {
      const parsed = JSON.parse(readFileSync(join(dir, f), "utf8"));
      if (parsed && typeof parsed === "object") return parsed as Record<string, unknown>;
    } catch {
      // skip unreadable json
    }
  }
  return null;
}

/** Compute deterministic attention level from a collected weekly snapshot. */
export function computeAttentionLevel(snapshot: CabralesSnapshot): CabralesAttentionLevel {
  if (snapshot.needs_eyes.length > 0) return "action";
  if (
    snapshot.queue.closed_in_window.length > 0 ||
    snapshot.queue.opened_in_window.length > 0 ||
    snapshot.queue.open_count > 0
  ) {
    return "review";
  }
  return "quiet";
}

/** Deterministically collect the rolling weekly snapshot from `docs/queue.jsonl` and `<workDir>/scratch/`. */
export function collectCabralesSnapshot(opts: {
  workDir: string;
  repoDir?: string;
  windowDays?: number;
  now?: Date;
  queueText?: string | null;
  gitShow?: (relPath: string) => string | null;
}): CabralesSnapshot {
  const now = opts.now ?? new Date();
  const windowDays = Math.max(1, Math.min(30, Math.round(opts.windowDays ?? 7)));
  const sinceDate = new Date(now.getTime() - windowDays * 86_400_000);
  const sinceIso = sinceDate.toISOString();

  const repoDir = opts.repoDir ?? opts.workDir;
  const readRepoFile = opts.gitShow ?? defaultGitShow(repoDir);
  const rawQueue = opts.queueText !== undefined ? opts.queueText : readRepoFile("docs/queue.jsonl");
  const events: QueueEvent[] = rawQueue ? parseQueueText(rawQueue).events : [];
  const derived = deriveQueue(events, now.toISOString());

  let ranEventsInWindow = 0;
  let spentInWindow = 0;
  const openedInWindow: CabralesSnapshot["queue"]["opened_in_window"] = [];

  for (const ev of events) {
    if (ev.event === "ran") {
      if (ev.ts >= sinceIso) {
        ranEventsInWindow++;
        spentInWindow += ev.spent_usd;
      }
    } else if (ev.event === "opened" && ev.ts >= sinceIso) {
      openedInWindow.push({
        id: ev.id,
        claim: ev.claim.slice(0, 140),
        ts: ev.ts,
        source: `${ev.source.kind}:${ev.source.ref}`,
      });
    }
  }

  const open: CabralesOpenItem[] = derived.open.map((item) => ({
    id: item.id,
    claim: item.opened.claim.slice(0, 140),
    age_days: item.age_days,
    spent_usd: Math.round(item.spent_usd * 100) / 100,
    budget_usd: item.opened.budget_usd,
    expired: item.expired,
    over_budget: item.over_budget,
    has_ran: item.runs.length > 0,
  }));

  const closedInWindow: CabralesClosedItem[] = derived.items
    .filter((item) => item.status !== "open" && item.last_ts >= sinceIso)
    .sort((a, b) => b.last_ts.localeCompare(a.last_ts))
    .map((item) => {
      const outcome =
        item.terminal?.event === "closed"
          ? item.terminal.outcome
          : item.status;
      const changed =
        item.terminal?.event === "closed" && item.terminal.changed
          ? item.terminal.changed
          : [];
      return {
        id: item.id,
        outcome,
        claim: item.opened.claim.slice(0, 140),
        spent_usd: Math.round(item.spent_usd * 100) / 100,
        closed_at: item.last_ts,
        changed,
      };
    });

  // Observatory scratch telemetry (optional — degrades gracefully when absent)
  const drift = readNewestJson(opts.workDir, "drift");
  const rawAlerts = Array.isArray(drift?.alerts) ? (drift.alerts as { severity?: string; message?: string }[]) : [];
  const warnAlerts = rawAlerts.filter((a) => a.severity === "warn" && typeof a.message === "string");
  const decisionGaps = Array.isArray(drift?.decision_gaps) ? drift.decision_gaps.length : 0;

  const counters = readNewestJson(opts.workDir, "counters");
  const jobsScanned = Array.isArray(counters?.jobs_scanned) ? counters.jobs_scanned.length : 0;
  const totals = (counters?.totals && typeof counters.totals === "object" ? counters.totals : {}) as {
    est_cost_usd?: number;
  };
  const deadRules: string[] = [];
  const epMap = (counters?.episodes_by_harness && typeof counters.episodes_by_harness === "object"
    ? counters.episodes_by_harness
    : {}) as Record<string, { dead_rules?: string[] }>;
  for (const [h, ep] of Object.entries(epMap)) {
    for (const r of ep.dead_rules ?? []) deadRules.push(`${h}:${r}`);
  }
  const driftedLockfiles: string[] = [];
  const lkMap = (counters?.lockfiles_by_harness && typeof counters.lockfiles_by_harness === "object"
    ? counters.lockfiles_by_harness
    : {}) as Record<string, { status?: string; drifted_kit_files?: string[] }>;
  for (const [h, lk] of Object.entries(lkMap)) {
    if (lk.status && lk.status !== "up-to-date") {
      driftedLockfiles.push(`${h} (${(lk.drifted_kit_files ?? []).length} kit file(s))`);
    }
  }

  const meta = readNewestJson(opts.workDir, "meta");
  const rawPicks = Array.isArray(meta?.top_picks) ? (meta.top_picks as { title?: string; repo?: string }[]) : [];
  const metaTopPicks = rawPicks
    .slice(0, 3)
    .map((p) => (p.repo && p.title ? `${p.repo}: ${p.title}` : p.title ?? ""))
    .filter(Boolean);

  // Deterministic "needs your eyes" checklist
  const needsEyes: string[] = [];
  for (const item of open) {
    if (item.expired) needsEyes.push(`${item.id} is expired (${item.age_days}d old) — close or drop.`);
    if (item.over_budget) needsEyes.push(`${item.id} exceeded budget ($${item.spent_usd}/$${item.budget_usd}).`);
    if (item.has_ran) needsEyes.push(`${item.id} has completed runs awaiting close/synthesis.`);
  }
  for (const item of closedInWindow) {
    if (item.outcome === "guide-changed") {
      needsEyes.push(`${item.id} changed guides (${item.changed.join(", ") || "see receipt"}) — review diff.`);
    } else if (item.outcome === "inconclusive") {
      needsEyes.push(`${item.id} closed inconclusive — decide whether to re-scope or drop.`);
    }
  }
  if (warnAlerts.length > 0) {
    needsEyes.push(`${warnAlerts.length} Observatory drift warning(s): ${warnAlerts[0]!.message}`);
  }
  if (driftedLockfiles.length > 0) {
    needsEyes.push(`Drifted field lockfiles: ${driftedLockfiles.join(", ")}.`);
  }

  const guideChangedCount = closedInWindow.filter((c) => c.outcome === "guide-changed").length;
  const noChangeCount = closedInWindow.filter((c) => c.outcome === "no-change").length;
  const inconclusiveCount = closedInWindow.filter((c) => c.outcome === "inconclusive").length;

  return {
    collected_at: now.toISOString(),
    window_days: windowDays,
    since: sinceIso.slice(0, 10),
    queue: {
      open_count: open.length,
      max_open: QUEUE_LIMITS.maxOpen,
      opened_count: openedInWindow.length,
      closed_count: closedInWindow.length,
      guide_changed_count: guideChangedCount,
      no_change_count: noChangeCount,
      inconclusive_count: inconclusiveCount,
      open,
      opened_in_window: openedInWindow,
      closed_in_window: closedInWindow,
      ran_events_in_window: ranEventsInWindow,
      spent_usd_in_window: Math.round(spentInWindow * 100) / 100,
    },
    observatory: {
      drift_warn_count: warnAlerts.length,
      drift_alerts: warnAlerts.slice(0, 5).map((a) => a.message!),
      decision_gap_count: decisionGaps,
      counters_sweeps_scanned: jobsScanned,
      counters_est_api_usd: Math.round((totals.est_cost_usd ?? 0) * 10000) / 10000,
      dead_rules: deadRules,
      drifted_lockfiles: driftedLockfiles,
      meta_top_picks: metaTopPicks,
    },
    needs_eyes: needsEyes,
  };
}

/** Deterministic fallback brief when local Ollama is skipped, unavailable, or UPS is on battery. */
export function renderDeterministicCabralesBrief(
  snapshot: CabralesSnapshot,
  attention: CabralesAttentionLevel,
): string {
  const q = snapshot.queue;
  const o = snapshot.observatory;
  const guideChanged = q.closed_in_window.filter((c) => c.outcome === "guide-changed").length;
  const noChange = q.closed_in_window.filter((c) => c.outcome === "no-change").length;
  const inconclusive = q.closed_in_window.filter((c) => c.outcome === "inconclusive").length;

  const lines: string[] = [
    `- **Weekly Catch-Up (${attention.toUpperCase()} · last ${snapshot.window_days}d since ${snapshot.since}):** ${q.closed_in_window.length} closed (${guideChanged} guide-changed, ${noChange} no-change, ${inconclusive} inconclusive), ${q.opened_in_window.length} opened, ${q.open_count}/${q.max_open} currently open, $${q.spent_usd_in_window.toFixed(2)} logged spend across ${q.ran_events_in_window} run(s).`,
  ];

  if (q.closed_in_window.length > 0) {
    const top = q.closed_in_window
      .slice(0, 4)
      .map((c) => `\`${c.id}\` (${c.outcome})`)
      .join(", ");
    lines.push(`- **Recently closed:** ${top}${q.closed_in_window.length > 4 ? ` (+${q.closed_in_window.length - 4} more)` : ""}.`);
  }

  if (o.drift_warn_count > 0 || o.drifted_lockfiles.length > 0 || o.dead_rules.length > 0) {
    lines.push(
      `- **Observatory & field:** ${o.drift_warn_count} drift warning(s), ${o.decision_gap_count} decision gap(s), ${o.dead_rules.length} dead rule(s), ${o.drifted_lockfiles.length} drifted lockfile(s).`,
    );
  } else {
    lines.push(`- **Observatory & field:** 0 drift warnings, ${o.decision_gap_count} decision gap(s), ${o.counters_sweeps_scanned} recent sweep(s) scanned.`);
  }

  if (snapshot.needs_eyes.length === 0) {
    lines.push("- **Needs your eyes:** none.");
  } else {
    lines.push(`- **Needs your eyes (${snapshot.needs_eyes.length}):** ${snapshot.needs_eyes.slice(0, 3).join(" | ")}`);
  }

  return lines.join("\n");
}

/**
 * UI display contract shared between `cabrales` and Private Tasting Room (`:8443`).
 * Deterministic UI panels render KPIs, the interactive Needs-Your-Eyes checklist,
 * and the expandable Closed-Items table directly from `brief.snapshot`; the local
 * LLM only writes concise takeaway bullets in the supported Markdown subset.
 */
export const CABRALES_UI_CONTRACT = {
  deterministicPanels: [
    "kpi-strip (closed, guide-changed, inconclusive, open queue, spend)",
    "needs-your-eyes interactive checklist with GitHub links and reviewed toggles",
    "expandable filterable closed-items table",
  ],
  supportedMarkdown: ["- bullet lines", "**bold** emphasis", "`inline-code` (e.g. `q-079`)"],
} as const;

const CABRALES_SYSTEM = `You are Cabrales, the concise weekly lab catch-up steward on spain for Harness Lab.
The Tasting Room web UI ALREADY renders the KPI strip, the interactive Needs Your Eyes checklist, and the full Closed Items table directly from JSON.
Your job is ONLY to write 3-4 crisp, human-readable Markdown takeaway bullets explaining what mattered this week:
- Bullet 1: **Summary:** plain-English pace & outcome takeaway (e.g. "32 sweeps closed over 7d ($17.62), with 2 guide updates and 1 inconclusive.").
- Bullet 2: **Guide & Outcome Highlights:** name the specific \`q-NNN\` guide-changed or inconclusive items and briefly state what each one was about (from notable_closed[].claim).
- Bullet 3: **Observatory & Field:** one short line on drift warnings, dead rules, or drifted lockfiles (or "All clear" if 0).
- Bullet 4 (optional): **Next up:** 1 short sentence if anything is open or waiting on review.
Formatting rules (strict):
- Output ONLY lines starting with "- " (one bullet per line, NO greeting/preamble, NO raw HTML).
- Supported formatting: **bold** and \`inline code\` for IDs like \`q-079\`.
- NEVER echo raw JSON field names (never write "closed_count", "guide_changed_count", "spent_usd_in_window", etc.) — use plain English.
- NEVER invent q-NNN IDs, numbers, outcomes, or alerts not in the JSON. Keep under 130 words.`;

/** Compact LLM-facing payload with precomputed integer counts so small local models don't miscount arrays. */
export function buildCabralesPromptPayload(snapshot: CabralesSnapshot): Record<string, unknown> {
  const q = snapshot.queue;
  return {
    window_days: snapshot.window_days,
    since: snapshot.since,
    counts: {
      open_count: q.open_count,
      max_open: q.max_open,
      opened_count: q.opened_count,
      closed_count: q.closed_count,
      guide_changed_count: q.guide_changed_count,
      no_change_count: q.no_change_count,
      inconclusive_count: q.inconclusive_count,
      ran_events_in_window: q.ran_events_in_window,
      spent_usd_in_window: q.spent_usd_in_window,
    },
    notable_closed: q.closed_in_window.filter((c) => c.outcome !== "no-change"),
    open_items: q.open,
    observatory: snapshot.observatory,
    needs_eyes: snapshot.needs_eyes,
  };
}

/** Normalize inline `* **...**` or `. - ...` bullets emitted on one line into newline-separated `- ` bullets. */
export function normalizeCabralesBullets(raw: string): string {
  const trimmed = raw.trim();
  // Split inline bullets like "... * **Guide Changes:** ..." or "... 17.62. - Guide changes..." onto separate lines
  const split = trimmed
    .replace(/\s+[*•-]\s+(\*\*[^*]+\*\*)/g, "\n- $1")
    .replace(/([.!?])\s+[-*•]\s+([A-Z*`])/g, "$1\n- $2");
  const lines = split
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => l.replace(/^[*•]\s+/, "- "));
  // Drop a chatty single-line greeting preamble if followed by actual bullet lines
  if (lines.length > 1 && !lines[0]!.startsWith("- ") && lines[1]!.startsWith("- ")) {
    lines.shift();
  }
  return lines.join("\n");
}

export async function generateCabralesBrief(opts: {
  snapshot: CabralesSnapshot;
  model?: Model;
  modelName?: string;
  guardYielded?: string;
  now?: Date;
}): Promise<CabralesBrief> {
  const t0 = Date.now();
  const attention = computeAttentionLevel(opts.snapshot);
  let summaryMarkdown = renderDeterministicCabralesBrief(opts.snapshot, attention);
  let usedModel: string | null = null;
  let llmError: string | undefined;

  if (opts.model && opts.modelName && !opts.guardYielded) {
    try {
      const payload = buildCabralesPromptPayload(opts.snapshot);
      const res = await opts.model({
        model: opts.modelName,
        max_tokens: 1024,
        thinking: { type: "disabled" },
        system: CABRALES_SYSTEM,
        messages: [
          {
            role: "user",
            content: `Deterministic attention level: ${attention.toUpperCase()}\n\nWeekly lab summary JSON:\n${JSON.stringify(payload, null, 2)}`,
          },
        ],
      });
      const text = normalizeCabralesBullets(textOf(res));
      if (text.length > 20) {
        summaryMarkdown = text;
        usedModel = opts.modelName;
      } else {
        llmError = "empty LLM summary; used deterministic fallback";
      }
    } catch (err) {
      llmError = err instanceof Error ? err.message : String(err);
    }
  }

  return {
    kind: "cabrales-weekly-brief",
    agent: "cabrales",
    generated_at: (opts.now ?? new Date()).toISOString(),
    attention,
    model: usedModel,
    wall_s: Math.round((Date.now() - t0) / 100) / 10,
    summary_markdown: summaryMarkdown,
    ...(llmError ? { llm_error: llmError } : {}),
    ...(opts.guardYielded ? { guard_yielded: opts.guardYielded } : {}),
    snapshot: opts.snapshot,
  };
}

export async function runCabrales(opts: {
  workDir: string;
  repoDir?: string;
  windowDays?: number;
  ollamaHost?: string;
  modelName?: string;
  noLlm?: boolean;
  nutUps?: string;
  guardOpts?: CheeseGuardOptions;
  now?: Date;
}): Promise<{ brief: CabralesBrief; outPath: string }> {
  const snapshot = collectCabralesSnapshot({
    workDir: opts.workDir,
    ...(opts.repoDir ? { repoDir: opts.repoDir } : {}),
    ...(opts.windowDays !== undefined ? { windowDays: opts.windowDays } : {}),
    ...(opts.now ? { now: opts.now } : {}),
  });

  // spain has its own GPU (no .sweep.lock contention), but still respects NUT UPS battery state.
  const guard = await checkCheeseGuard({
    checkLock: false,
    ...(opts.nutUps !== undefined ? { nutUps: opts.nutUps } : {}),
    ...opts.guardOpts,
  });

  const modelName = opts.modelName ?? process.env.CABRALES_MODEL ?? "gemma4:e2b-lab16k";
  const ollamaHost = opts.ollamaHost ?? process.env.CABRALES_OLLAMA_HOST ?? "http://127.0.0.1:11434";
  const model = opts.noLlm || !guard.ok ? undefined : ollamaModel({ host: ollamaHost, model: modelName });

  const brief = await generateCabralesBrief({
    snapshot,
    ...(model ? { model, modelName } : {}),
    ...(!guard.ok ? { guardYielded: `${guard.reason}: ${guard.detail}` } : {}),
    ...(opts.now ? { now: opts.now } : {}),
  });

  const date = brief.generated_at.slice(0, 10);
  const outPath = join(opts.workDir, "scratch", "cabrales", `${date}.json`);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(brief, null, 2)}\n`, "utf8");
  return { brief, outPath };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const ROOT = fileURLToPath(new URL("../..", import.meta.url));
  const { values } = parseArgs({
    options: {
      "work-dir": { type: "string" },
      "repo-dir": { type: "string" },
      days: { type: "string" },
      model: { type: "string" },
      "ollama-host": { type: "string" },
      "no-llm": { type: "boolean", default: false },
    },
  });
  const workDir = values["work-dir"] ?? process.env.OBSERVATORY_DIR ?? ROOT;
  const repoDir = values["repo-dir"] ?? process.env.RIOJA_REPO ?? ROOT;
  const windowDays = values.days ? Number.parseInt(values.days, 10) : 7;
  runCabrales({
    workDir,
    repoDir,
    ...(Number.isFinite(windowDays) ? { windowDays } : {}),
    ...(values.model ? { modelName: values.model } : {}),
    ...(values["ollama-host"] ? { ollamaHost: values["ollama-host"] } : {}),
    noLlm: Boolean(values["no-llm"]),
  }).then(({ brief, outPath }) => {
    console.log(
      `cabrales: attention=${brief.attention} model=${brief.model ?? "deterministic"} wall=${brief.wall_s}s${brief.guard_yielded ? ` (yielded: ${brief.guard_yielded})` : ""}${brief.llm_error ? ` (fallback: ${brief.llm_error})` : ""}`,
    );
    console.log(brief.summary_markdown);
    console.log(`wrote ${relative(workDir, outPath)}`);
  });
}
