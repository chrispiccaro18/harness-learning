// `brie` — French cheese fresh-context skeptical receipt & guide auditor
// running on `spain` and calling `france`'s `qwen3:14b-lab16k` over Tailscale
// ($0 API cost, cooperative `/srv/chorizo/lock/owner.json` + NUT UPS yield).
//
// Applies Harness Lab's own disprove-framed reviewer findings (`sc-017`/`sc-019`)
// to recently closed `q-NNN` receipts:
//   1. Deterministically collects the most recent closed `q-NNN` items from
//      `origin/master:docs/queue.jsonl` (prioritizing `guide-changed` and
//      `inconclusive`), reads their report excerpts, and runs hard rule checks
//      (underpowered guide change `n < 10`, banned certainty wording, missing
//      Ground Rule 8 `expect`/`falsified_if`, over-budget spend).
//   2. Audits each receipt with `france`'s `qwen3:14b-lab16k` inside
//      `runWithCheeseYield()` using a disprove-framed prompt that hunts for
//      overclaims, ceiling effects, and expect/falsified_if mismatches.
//   3. Falls back deterministically if `france` is busy, offline, or `--no-llm`.
//   4. Writes `<workDir>/scratch/brie/YYYY-MM-DD.json` for Private Tasting Room
//      (`:8443` Observatory tab).
//
// Usage:
//   npm run ops:brie
//   npm run ops:brie -- --work-dir /srv/observatory --max-items 8 --no-llm

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { textOf } from "../../kit/anthropic/blocks.ts";
import type { Model } from "../../kit/anthropic/fakes.ts";
import { ollamaModel } from "../../kit/ollama/model.ts";
import { deriveQueue, parseQueueText, type QueueEvent } from "../queue.ts";
import { type CheeseGuardOptions, runWithCheeseYield } from "./cheese-guard.ts";

export const BRIE_VERDICTS = ["flag", "caveat", "clean"] as const;
export type BrieVerdict = (typeof BRIE_VERDICTS)[number];
const VERDICT_SET = new Set<string>(BRIE_VERDICTS);

export type BrieAuditTarget = {
  id: string;
  outcome: string;
  claim: string;
  expect: string | null;
  falsified_if: string | null;
  control: string;
  n: number;
  models: string[];
  spent_usd: number;
  budget_usd: number;
  closed_at: string;
  changed: string[];
  runs_path: string;
  result_summary: string;
  report_excerpt: string;
  rule_flags: string[];
};

export type BrieAuditItem = BrieAuditTarget & {
  verdict: BrieVerdict;
  findings: string[];
  revisit_suggestion?: string;
  audited_by: "llm" | "deterministic";
};

export type BrieReport = {
  kind: "brie-receipt-audit";
  agent: "brie";
  generated_at: string;
  model: string | null;
  wall_s: number;
  items_audited: number;
  audited_llm: number;
  audited_deterministic: number;
  yielded?: string;
  by_verdict: Record<BrieVerdict, number>;
  items: BrieAuditItem[];
};

const BANNED_CERTAINTY_RE = /\b(refuted|proved|proves|settled|strictly better|reversed course)\b/i;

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

function sanitizeLine(raw: string, maxLen = 180): string {
  return raw.replace(/\s+/g, " ").trim().slice(0, maxLen);
}

/** Run deterministic hard checks on a closed queue item + its report excerpt. */
export function computeDeterministicRuleFlags(target: {
  outcome: string;
  expect: string | null;
  falsified_if: string | null;
  n: number;
  spent_usd: number;
  budget_usd: number;
  result_summary: string;
  report_excerpt: string;
}): string[] {
  const flags: string[] = [];
  if (target.outcome === "guide-changed" && target.n > 0 && target.n < 10) {
    flags.push(`underpowered_guide_change: outcome=guide-changed with n=${target.n} (< 10 confirmation bar)`);
  }
  if (!target.expect || !target.falsified_if) {
    flags.push("missing_ground_rule_8: missing pre-registered expect or falsified_if");
  }
  if (target.spent_usd > target.budget_usd) {
    flags.push(`over_budget: spent $${target.spent_usd.toFixed(2)} > budget $${target.budget_usd.toFixed(2)}`);
  }
  const combined = `${target.result_summary}\n${target.report_excerpt}`;
  const m = BANNED_CERTAINTY_RE.exec(combined);
  if (m) {
    flags.push(`banned_certainty_wording: contains "${m[1]}" (frame as tradeoffs per AGENTS.md)`);
  }
  const armScores = [...target.result_summary.matchAll(/\b(\d+)\/(\d+)\s+(?:wins\s+)?\((\d+(?:\.\d+)?)%/g)].map(
    (x) => ({ passed: Number(x[1]), total: Number(x[2]) }),
  );
  if (armScores.length >= 2 && armScores.every((a) => a.total > 0 && a.passed === a.total)) {
    flags.push(
      `ceiling_effect: all ${armScores.length} arms scored 100% (scenarios may be too easy to separate arms; consider harder traps or a smaller model)`,
    );
  } else if (armScores.length >= 2 && armScores.every((a) => a.total > 0 && a.passed === 0)) {
    flags.push(
      `floor_effect: all ${armScores.length} arms scored 0% (scenarios may be unsolvable or mis-graded)`,
    );
  }
  return flags;
}

/** Deterministically collect recent closed `q-NNN` items for skeptical audit. */
export function collectBrieAuditTargets(opts: {
  repoDir: string;
  maxItems?: number;
  queueText?: string | null;
  gitShow?: (relPath: string) => string | null;
  now?: Date;
}): BrieAuditTarget[] {
  const maxItems = Math.max(1, Math.min(20, Math.round(opts.maxItems ?? 8)));
  const readRepoFile = opts.gitShow ?? defaultGitShow(opts.repoDir);
  const rawQueue = opts.queueText !== undefined ? opts.queueText : readRepoFile("docs/queue.jsonl");
  const events: QueueEvent[] = rawQueue ? parseQueueText(rawQueue).events : [];
  const derived = deriveQueue(events, (opts.now ?? new Date()).toISOString());

  const closedItems = derived.items
    .filter((it) => it.status === "closed" && it.terminal?.event === "closed")
    .sort((a, b) => {
      // Prioritize guide-changed and inconclusive, then newest closed_at
      const prio = (x: typeof a) => {
        const out = x.terminal?.event === "closed" ? x.terminal.outcome : "";
        return out === "guide-changed" ? 2 : out === "inconclusive" ? 1 : 0;
      };
      return prio(b) - prio(a) || b.last_ts.localeCompare(a.last_ts);
    })
    .slice(0, maxItems);

  return closedItems.map((it) => {
    const outcome = it.terminal?.event === "closed" ? it.terminal.outcome : it.status;
    const changed = it.terminal?.event === "closed" && it.terminal.changed ? it.terminal.changed : [];
    const lastRun = it.runs[it.runs.length - 1];
    const maxN = it.runs.reduce((acc, r) => Math.max(acc, r.n), 0);
    const models = [
      ...new Set(it.runs.flatMap((r) => (Array.isArray(r.model) ? r.model : [r.model]))),
    ];
    const runsPath = lastRun?.runs ?? "";
    const rawReport = runsPath && runsPath.endsWith(".md") ? (readRepoFile(runsPath) ?? "") : "";
    const reportExcerpt = rawReport.slice(0, 1200).trim();
    const resultSummary = lastRun?.result ?? "";

    const base = {
      id: it.id,
      outcome,
      claim: it.opened.claim.slice(0, 200),
      expect: it.opened.expect,
      falsified_if: it.opened.falsified_if,
      control: it.opened.control,
      n: maxN,
      models,
      spent_usd: Math.round(it.spent_usd * 100) / 100,
      budget_usd: it.opened.budget_usd,
      closed_at: it.last_ts,
      changed,
      runs_path: runsPath,
      result_summary: resultSummary.slice(0, 400),
      report_excerpt: reportExcerpt,
    };

    return {
      ...base,
      rule_flags: computeDeterministicRuleFlags(base),
    };
  });
}

/** Deterministic fallback audit when `france` is busy, offline, or `--no-llm`. */
export function auditTargetDeterministic(target: BrieAuditTarget): {
  verdict: BrieVerdict;
  findings: string[];
  revisit_suggestion?: string;
} {
  if (target.rule_flags.length > 0) {
    const hasHard = target.rule_flags.some(
      (f) => f.startsWith("underpowered_guide_change") || f.startsWith("over_budget"),
    );
    return {
      verdict: hasHard ? "flag" : "caveat",
      findings: [...target.rule_flags],
    };
  }
  if (target.outcome === "inconclusive") {
    return {
      verdict: "caveat",
      findings: ["Closed inconclusive — verify whether scenario ceiling or trap design needs adjustment."],
    };
  }
  return {
    verdict: "clean",
    findings: [`Passed deterministic checks (n=${target.n}, outcome=${target.outcome}, within budget).`],
  };
}

/** Parse strict JSON audit verdict from `qwen3:14b-lab16k`. */
export function parseBrieAuditJson(
  raw: string,
): { verdict: BrieVerdict; findings: string[]; revisit_suggestion?: string } | null {
  const m = /\{[\s\S]*\}/.exec(raw);
  if (!m) return null;
  try {
    const parsed = JSON.parse(m[0]) as {
      verdict?: unknown;
      findings?: unknown;
      revisit_suggestion?: unknown;
    };
    if (typeof parsed.verdict !== "string" || !VERDICT_SET.has(parsed.verdict)) return null;
    const findings = Array.isArray(parsed.findings)
      ? parsed.findings
          .filter((x): x is string => typeof x === "string" && x.trim().length > 3)
          .slice(0, 4)
          .map((x) => sanitizeLine(x, 160))
      : [];
    if (findings.length === 0) return null;
    const revisit =
      typeof parsed.revisit_suggestion === "string" && parsed.revisit_suggestion.trim().length > 3
        ? sanitizeLine(parsed.revisit_suggestion, 150)
        : undefined;
    return {
      verdict: parsed.verdict as BrieVerdict,
      findings,
      ...(revisit ? { revisit_suggestion: revisit } : {}),
    };
  } catch {
    return null;
  }
}

const BRIE_SYSTEM = `You are Brie, a fresh-context skeptical receipt & guide auditor for Harness Lab.
Your job is to DISPROVE or stress-test a closed sweep receipt — assume it may overclaim, hit a ceiling effect (all arms ~100%), violate n>=10 for guide changes, or mismatch its pre-registered expect/falsified_if.
Important domain conventions:
- "n=10" means 10 batches per scenario (so e.g. 3 scenarios x n=10 = 30 runs/arm, or 4 scenarios x n=10 = 40 runs/arm — do NOT flag total runs/arm != n as a mismatch).
- Check the DIRECTION of expect vs falsified_if carefully (e.g. if falsified_if says "treatment LIFTS pass rate by >=15 pp", a -20 pp DROP confirms rather than falsifies the hypothesis).
Verdicts:
- "flag": clear methodological flaw, overclaim, underpowered guide change (n<10), or contradiction between result and outcome.
- "caveat": valid overall, but has a notable limitation (ceiling effect, single model, small n=5 screen, or inconclusive gap).
- "clean": numbers, sample size, and pre-registered expect/falsified_if genuinely support the logged outcome.

Respond with ONLY valid JSON (no prose, no markdown fences):
{"verdict":"flag|caveat|clean","findings":["<=20 word concrete finding"],"revisit_suggestion":"<optional <=18 word revisit-when condition>"}`;

export async function runBrie(opts: {
  workDir: string;
  repoDir?: string;
  maxItems?: number;
  ollamaHost?: string;
  modelName?: string;
  model?: Model;
  noLlm?: boolean;
  queueText?: string | null;
  gitShow?: (relPath: string) => string | null;
  guardOpts?: CheeseGuardOptions;
  now?: Date;
}): Promise<{ report: BrieReport; outPath: string }> {
  const t0 = Date.now();
  const repoDir = opts.repoDir ?? opts.workDir;
  const targets = collectBrieAuditTargets({
    repoDir,
    ...(opts.maxItems !== undefined ? { maxItems: opts.maxItems } : {}),
    ...(opts.queueText !== undefined ? { queueText: opts.queueText } : {}),
    ...(opts.gitShow ? { gitShow: opts.gitShow } : {}),
    ...(opts.now ? { now: opts.now } : {}),
  });

  const modelName = opts.modelName ?? process.env.BRIE_MODEL ?? "qwen3:14b-lab16k";
  const ollamaHost = opts.ollamaHost ?? process.env.BRIE_OLLAMA_HOST ?? "http://100.64.92.4:11434";
  const model: Model | undefined = opts.noLlm
    ? undefined
    : (opts.model ?? ollamaModel({ host: ollamaHost, model: modelName }));

  const items: BrieAuditItem[] = [];
  let yieldedNote: string | undefined;

  if (model && targets.length > 0) {
    const yieldRes = await runWithCheeseYield(
      targets,
      async (target) => {
        try {
          const res = await model({
            model: modelName,
            max_tokens: 512,
            thinking: { type: "disabled" },
            system: BRIE_SYSTEM,
            messages: [{ role: "user", content: JSON.stringify(target) }],
          });
          const parsed = parseBrieAuditJson(textOf(res));
          if (parsed) {
            // Hard deterministic flags can escalate "clean" to at least "caveat"
            let verdict = parsed.verdict;
            if (verdict === "clean" && target.rule_flags.length > 0) verdict = "caveat";
            const mergedFindings = [...target.rule_flags, ...parsed.findings].slice(0, 5);
            return {
              ...target,
              verdict,
              findings: mergedFindings,
              ...(parsed.revisit_suggestion ? { revisit_suggestion: parsed.revisit_suggestion } : {}),
              audited_by: "llm" as const,
            };
          }
        } catch {
          // fall through to deterministic audit
        }
        return { ...target, ...auditTargetDeterministic(target), audited_by: "deterministic" as const };
      },
      {
        checkLock: false,
        riojaHome: process.env.RIOJA_HOME?.trim() || "/srv/chorizo",
        workerName: "france",
        ...opts.guardOpts,
      },
    );

    items.push(...yieldRes.completed);
    if (yieldRes.yielded) {
      yieldedNote = `${yieldRes.yieldReason}: ${yieldRes.yieldDetail} (${yieldRes.remainingCount} fell back to deterministic)`;
      for (const rem of targets.slice(yieldRes.completed.length)) {
        items.push({ ...rem, ...auditTargetDeterministic(rem), audited_by: "deterministic" });
      }
    }
  } else {
    for (const target of targets) {
      items.push({ ...target, ...auditTargetDeterministic(target), audited_by: "deterministic" });
    }
  }

  const byVerdict: Record<BrieVerdict, number> = { flag: 0, caveat: 0, clean: 0 };
  let llmCount = 0;
  let detCount = 0;
  for (const it of items) {
    byVerdict[it.verdict]++;
    if (it.audited_by === "llm") llmCount++;
    else detCount++;
  }

  const now = opts.now ?? new Date();
  const report: BrieReport = {
    kind: "brie-receipt-audit",
    agent: "brie",
    generated_at: now.toISOString(),
    model: llmCount > 0 ? modelName : null,
    wall_s: Math.round((Date.now() - t0) / 100) / 10,
    items_audited: items.length,
    audited_llm: llmCount,
    audited_deterministic: detCount,
    ...(yieldedNote ? { yielded: yieldedNote } : {}),
    by_verdict: byVerdict,
    items,
  };

  const date = report.generated_at.slice(0, 10);
  const outPath = join(opts.workDir, "scratch", "brie", `${date}.json`);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  return { report, outPath };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const ROOT = fileURLToPath(new URL("../..", import.meta.url));
  const { values } = parseArgs({
    options: {
      "work-dir": { type: "string" },
      "repo-dir": { type: "string" },
      "max-items": { type: "string" },
      model: { type: "string" },
      "ollama-host": { type: "string" },
      "no-llm": { type: "boolean", default: false },
    },
  });
  const workDir = values["work-dir"] ?? process.env.OBSERVATORY_DIR ?? ROOT;
  const repoDir = values["repo-dir"] ?? process.env.RIOJA_REPO ?? ROOT;
  const maxItems = values["max-items"] ? Number.parseInt(values["max-items"], 10) : 8;

  runBrie({
    workDir,
    repoDir,
    ...(Number.isFinite(maxItems) ? { maxItems } : {}),
    ...(values.model ? { modelName: values.model } : {}),
    ...(values["ollama-host"] ? { ollamaHost: values["ollama-host"] } : {}),
    noLlm: Boolean(values["no-llm"]),
  }).then(({ report, outPath }) => {
    console.log(
      `brie: audited=${report.items_audited} flag=${report.by_verdict.flag} caveat=${report.by_verdict.caveat} clean=${report.by_verdict.clean} llm=${report.audited_llm} det=${report.audited_deterministic} wall=${report.wall_s}s${report.yielded ? ` (yielded: ${report.yielded})` : ""}`,
    );
    console.log(`wrote ${basename(dirname(outPath))}/${basename(outPath)} (${relative(workDir, outPath)})`);
  });
}
