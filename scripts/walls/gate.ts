// The walls that need a PR's diff and labels (docs/walls.md, "Where the walls
// run"): W2's slice budget, W8's kit label, the allow.json ratchet, and the
// label on changes to the walls themselves.
//
// CI runs this from master on `pull_request_target`, so a PR can't edit the
// check that judges it. It reads the PR through the API and never checks out
// or runs the PR's code: allow.json is parsed as data. Run it locally with
//   GH_TOKEN=... PR_NUMBER=40 GITHUB_REPOSITORY=owner/repo node scripts/walls/gate.ts
import { appendFileSync } from "node:fs";
import type { Allow } from "./checks.ts";

export type PrFile = { filename: string; additions: number; status: string; previous_filename?: string };

/** Labels only the repo owner adds. Each one lets a person decide an exception. */
export const LABELS = { bigSlice: "big-slice", kitReviewed: "kit-reviewed", wallsChange: "walls-change" } as const;

export const SLICE_BUDGET = 1500;
export const SLICE_DIRS = ["lessons/", "field/", "replications/"];
/** Sweep outputs under field/<name>/runs/ (.log, .md, .job.json, .receipt.json) are not code slices. */
const FIELD_RUN_ARTIFACT = /^field\/[^/]+\/runs\/.+\.(log|md|json)$/;
export const ALLOW_FILE = "scripts/walls/allow.json";
export const QUEUE_FILE = "docs/queue.jsonl";
/** The walls themselves. allow.json is judged by the ratchet instead, so removing entries needs no label. */
export const WALL_FILES = [
  ".github/",
  "scripts/walls/",
  "scripts/queue.ts",
  "scripts/retire-guard.ts",
  "scripts/rioja/job.ts",
  "kit/kit.test.ts",
  "tsconfig.json",
  ".agents/hooks.json",
  ".agents/scripts/",
  ".claude/settings.json",
  ".claude/hooks/",
  ".githooks/",
];

export type Finding = { wall: string; message: string; overriddenBy?: string };

const paths = (f: PrFile) => [f.filename, ...(f.previous_filename ? [f.previous_filename] : [])];

export function isSliceFile(filename: string): boolean {
  return SLICE_DIRS.some((d) => filename.startsWith(d)) && !filename.endsWith(".test.ts") && !FIELD_RUN_ARTIFACT.test(filename);
}

/** W2: added non-test, non-run-artifact lines under lessons/, field/ and replications/. */
export function sliceBudget(files: readonly PrFile[], labels: readonly string[]): Finding[] {
  const counted = files.filter((f) => isSliceFile(f.filename));
  const added = counted.reduce((n, f) => n + f.additions, 0);
  if (added <= SLICE_BUDGET) return [];
  return [{
    wall: "W2",
    message:
      `This PR adds ${added.toLocaleString("en-US")} lines to lessons/, field/ and replications/ (budget ` +
      `${SLICE_BUDGET.toLocaleString("en-US")}, tests and field/*/runs/ outputs not counted). Land one slice per PR, measured before the ` +
      `next. If this really is one slice, ask the repo owner for the ${LABELS.bigSlice} label.`,
    ...(labels.includes(LABELS.bigSlice) ? { overriddenBy: LABELS.bigSlice } : {}),
  }];
}

/** W8: a person looks at every change to kit/. */
export function kitLabel(files: readonly PrFile[], labels: readonly string[]): Finding[] {
  const kit = files.filter((f) => paths(f).some((p) => p.startsWith("kit/")));
  if (kit.length === 0) return [];
  return [{
    wall: "W8",
    message:
      `This PR changes kit/ (${kit.map((f) => f.filename).join(", ")}). The kit only takes code that was written ` +
      `once and is needed again, and that's a judgment, so a person reviews each change. Ask the repo owner ` +
      `for the ${LABELS.kitReviewed} label.`,
    ...(labels.includes(LABELS.kitReviewed) ? { overriddenBy: LABELS.kitReviewed } : {}),
  }];
}

/** Changes to the walls themselves (workflows, checks, guards) need the owner's label. */
export function wallsChanged(files: readonly PrFile[], labels: readonly string[]): Finding[] {
  const changed = files.filter((f) => paths(f).some((p) => p !== ALLOW_FILE && WALL_FILES.some((w) => p === w || p.startsWith(w))));
  if (changed.length === 0) return [];
  return [{
    wall: "walls",
    message:
      `This PR changes the walls (${changed.map((f) => f.filename).join(", ")}). The checks that judge PRs ` +
      `change only with the repo owner's ${LABELS.wallsChange} label.`,
    ...(labels.includes(LABELS.wallsChange) ? { overriddenBy: LABELS.wallsChange } : {}),
  }];
}

/**
 * allow.json may lose entries and lower numbers. It gains entries only when a
 * PR puts up a new wall (a key the base branch's copy doesn't have), with the
 * owner's label. No label lets an existing wall's list grow, and a wall keeps
 * its key once emptied, so it can't come back later as "new".
 */
export function ratchet(base: Allow, head: Allow, labels: readonly string[]): Finding[] {
  const walls = (a: Allow) => Object.keys(a).filter((k) => !k.startsWith("_") && typeof a[k] !== "string");
  const added = walls(head).filter((w) => !(w in base));
  const dropped = walls(base).filter((w) => !(w in head));
  const grown: string[] = [];
  for (const wall of walls(head).filter((w) => w in base)) {
    const listed = head[wall];
    const before = base[wall];
    if (Array.isArray(listed)) {
      const had = Array.isArray(before) ? before : [];
      for (const key of listed) if (!had.includes(key)) grown.push(`${wall} adds "${key}"`);
    } else if (listed && typeof listed === "object") {
      const had = before && typeof before === "object" && !Array.isArray(before) ? before : {};
      for (const [key, n] of Object.entries(listed)) {
        const was = had[key];
        if (was === undefined) grown.push(`${wall} adds "${key}" at ${n}`);
        else if (n > was) grown.push(`${wall} raises "${key}" from ${was} to ${n}`);
      }
    }
  }
  const findings: Finding[] = [];
  // Never overridden: a label can't grow an existing wall's list.
  if (grown.length > 0) {
    findings.push({
      wall: "ratchet",
      message:
        `${ALLOW_FILE} grows an existing wall's list: ${grown.join("; ")}. The list holds the violations that ` +
        `existed when each wall went up, and it only shrinks. Fix the new violation. If the wall is wrong ` +
        `for this case, change the check in scripts/walls/checks.ts instead, which needs the repo owner's ` +
        `${LABELS.wallsChange} label. No label lets the list grow.`,
    });
  }
  if (dropped.length > 0) {
    findings.push({
      wall: "ratchet",
      message: `${ALLOW_FILE} drops ${dropped.join(", ")}. Keep an emptied wall's key as [] (or {}), so it can't come back later as a new wall with new entries.`,
    });
  }
  if (added.length > 0) {
    findings.push({
      wall: "ratchet",
      message:
        `${ALLOW_FILE} adds ${added.join(", ")}: a new wall, which may list the violations it finds on the day ` +
        `it goes up. That needs the repo owner's ${LABELS.wallsChange} label. From then on its list only shrinks.`,
      ...(labels.includes(LABELS.wallsChange) ? { overriddenBy: LABELS.wallsChange } : {}),
    });
  }
  return findings;
}

/**
 * docs/queue.jsonl is strictly append-only (Ground Rule 8): existing lines
 * (especially pre-registered `opened` expectations and falsifiers) may never be
 * modified, reordered, or deleted without the repo owner's `walls-change` label.
 * Appending new lines needs no label, enabling a Combined Launch PR (Pass 1 + Stage 2).
 */
export function queueAppendOnly(baseText: string, headText: string, labels: readonly string[]): Finding[] {
  const nonEmpty = (t: string) => t.split(/\r?\n/).filter((l) => l.trim() !== "");
  const baseLines = nonEmpty(baseText);
  const headLines = nonEmpty(headText);
  for (let i = 0; i < baseLines.length; i++) {
    if (headLines[i] === baseLines[i]) continue;
    let tag = `line ${i + 1}`;
    try {
      const parsed = JSON.parse(baseLines[i]!) as { id?: string; event?: string };
      if (parsed.id && parsed.event) tag = `line ${i + 1} (${parsed.id} ${parsed.event})`;
    } catch {}
    const what = i >= headLines.length ? "deletes" : "modifies";
    return [{
      wall: "queue-append-only",
      message:
        `${QUEUE_FILE} ${what} existing ${tag}. docs/queue.jsonl is append-only so pre-registered ` +
        `hypotheses (expect, falsified_if, control) cannot be edited after opening. Append new events ` +
        `at the end, or ask the repo owner for the ${LABELS.wallsChange} label to repair history.`,
      ...(labels.includes(LABELS.wallsChange) ? { overriddenBy: LABELS.wallsChange } : {}),
    }];
  }
  return [];
}

export function gate(input: {
  files: readonly PrFile[];
  labels: readonly string[];
  baseAllow: Allow;
  headAllow: Allow;
  baseQueue?: string;
  headQueue?: string;
}): Finding[] {
  const { files, labels, baseAllow, headAllow, baseQueue = "", headQueue = "" } = input;
  return [
    ...sliceBudget(files, labels),
    ...kitLabel(files, labels),
    ...wallsChanged(files, labels),
    ...(files.some((f) => paths(f).includes(ALLOW_FILE)) ? ratchet(baseAllow, headAllow, labels) : []),
    ...(files.some((f) => paths(f).includes(QUEUE_FILE)) ? queueAppendOnly(baseQueue, headQueue, labels) : []),
  ];
}

// ── CLI: read the PR from the API, report, and fail on anything not overridden ──

async function main() {
  const repo = process.env.GITHUB_REPOSITORY;
  const pr = process.env.PR_NUMBER;
  const token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN;
  if (!repo || !pr || !token) throw new Error("set GITHUB_REPOSITORY, PR_NUMBER and GH_TOKEN");
  const api = async (path: string): Promise<Response> => {
    const res = await fetch(`https://api.github.com/repos/${repo}${path}`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
    });
    if (!res.ok && res.status !== 404) throw new Error(`GET ${path}: ${res.status} ${await res.text()}`);
    return res;
  };
  const pull = (await (await api(`/pulls/${pr}`)).json()) as { labels: { name: string }[]; base: { sha: string }; head: { sha: string } };
  const files: PrFile[] = [];
  for (let page = 1; ; page++) {
    const batch = (await (await api(`/pulls/${pr}/files?per_page=100&page=${page}`)).json()) as PrFile[];
    files.push(...batch);
    if (batch.length < 100) break;
  }
  const textAt = async (sha: string, filePath: string): Promise<string | null> => {
    const res = await api(`/contents/${filePath}?ref=${sha}`);
    if (res.status === 404) return null;
    const { content } = (await res.json()) as { content: string };
    return Buffer.from(content, "base64").toString("utf8");
  };
  const allowAt = async (sha: string): Promise<Allow> => {
    const raw = await textAt(sha, ALLOW_FILE);
    return raw === null ? {} : (JSON.parse(raw) as Allow);
  };
  const touchesQueue = files.some((f) => paths(f).includes(QUEUE_FILE));
  const labels = pull.labels.map((l) => l.name);
  const findings = gate({
    files,
    labels,
    baseAllow: await allowAt(pull.base.sha),
    headAllow: await allowAt(pull.head.sha),
    baseQueue: touchesQueue ? (await textAt(pull.base.sha, QUEUE_FILE)) ?? "" : "",
    headQueue: touchesQueue ? (await textAt(pull.head.sha, QUEUE_FILE)) ?? "" : "",
  });

  const added = files.filter((f) => isSliceFile(f.filename)).reduce((n, f) => n + f.additions, 0);
  const lines = [
    `walls-gate for PR #${pr}: ${files.length} files; ${added} of ${SLICE_BUDGET} slice lines; labels: ${labels.join(", ") || "none"}`,
    ...findings.map((f) => (f.overriddenBy ? `overridden by ${f.overriddenBy}: ${f.wall} ${f.message}` : `FAIL ${f.wall} ${f.message}`)),
  ];
  console.log(lines.join("\n\n"));
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join("\n\n")}\n`);
  if (findings.some((f) => !f.overriddenBy)) process.exitCode = 1;
}

if (import.meta.main) await main();
