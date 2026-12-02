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
export const ALLOW_FILE = "scripts/walls/allow.json";
/** The walls themselves. allow.json is judged by the ratchet instead, so removing entries needs no label. */
export const WALL_FILES = [".github/", "scripts/walls/", "kit/kit.test.ts", ".agents/scripts/guard-command.mjs", ".claude/settings.json"];

export type Finding = { wall: string; message: string; overriddenBy?: string };

const paths = (f: PrFile) => [f.filename, ...(f.previous_filename ? [f.previous_filename] : [])];

/** W2: added non-test lines under lessons/, field/ and replications/. */
export function sliceBudget(files: readonly PrFile[], labels: readonly string[]): Finding[] {
  const counted = files.filter((f) => SLICE_DIRS.some((d) => f.filename.startsWith(d)) && !f.filename.endsWith(".test.ts"));
  const added = counted.reduce((n, f) => n + f.additions, 0);
  if (added <= SLICE_BUDGET) return [];
  return [{
    wall: "W2",
    message:
      `This PR adds ${added.toLocaleString("en-US")} lines to lessons/, field/ and replications/ (budget ` +
      `${SLICE_BUDGET.toLocaleString("en-US")}, tests not counted). Land one slice per PR, measured before the ` +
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

/** allow.json may lose entries and lower numbers, never gain or raise them. */
export function ratchet(base: Allow, head: Allow, labels: readonly string[]): Finding[] {
  const grown: string[] = [];
  for (const [wall, listed] of Object.entries(head)) {
    if (wall.startsWith("_") || typeof listed === "string") continue;
    const before = base[wall];
    if (Array.isArray(listed)) {
      const had = Array.isArray(before) ? before : [];
      for (const key of listed) if (!had.includes(key)) grown.push(`${wall} adds "${key}"`);
    } else {
      const had = before && typeof before === "object" && !Array.isArray(before) ? before : {};
      for (const [key, n] of Object.entries(listed)) {
        const was = had[key];
        if (was === undefined) grown.push(`${wall} adds "${key}" at ${n}`);
        else if (n > was) grown.push(`${wall} raises "${key}" from ${was} to ${n}`);
      }
    }
  }
  if (grown.length === 0) return [];
  return [{
    wall: "ratchet",
    message:
      `${ALLOW_FILE} grows: ${grown.join("; ")}. It lists the violations that existed when the walls went up, ` +
      `and each step only removes them. Fix the new violation instead, or ask the repo owner for the ` +
      `${LABELS.wallsChange} label if the wall is wrong.`,
    ...(labels.includes(LABELS.wallsChange) ? { overriddenBy: LABELS.wallsChange } : {}),
  }];
}

export function gate(input: { files: readonly PrFile[]; labels: readonly string[]; baseAllow: Allow; headAllow: Allow }): Finding[] {
  const { files, labels, baseAllow, headAllow } = input;
  return [
    ...sliceBudget(files, labels),
    ...kitLabel(files, labels),
    ...wallsChanged(files, labels),
    ...(files.some((f) => f.filename === ALLOW_FILE) ? ratchet(baseAllow, headAllow, labels) : []),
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
  const allowAt = async (sha: string): Promise<Allow> => {
    const res = await api(`/contents/${ALLOW_FILE}?ref=${sha}`);
    if (res.status === 404) return {};
    const { content } = (await res.json()) as { content: string };
    return JSON.parse(Buffer.from(content, "base64").toString("utf8")) as Allow;
  };
  const labels = pull.labels.map((l) => l.name);
  const findings = gate({ files, labels, baseAllow: await allowAt(pull.base.sha), headAllow: await allowAt(pull.head.sha) });

  const added = files.filter((f) => SLICE_DIRS.some((d) => f.filename.startsWith(d)) && !f.filename.endsWith(".test.ts")).reduce((n, f) => n + f.additions, 0);
  const lines = [
    `walls-gate for PR #${pr}: ${files.length} files; ${added} of ${SLICE_BUDGET} slice lines; labels: ${labels.join(", ") || "none"}`,
    ...findings.map((f) => (f.overriddenBy ? `overridden by ${f.overriddenBy}: ${f.wall} ${f.message}` : `FAIL ${f.wall} ${f.message}`)),
  ];
  console.log(lines.join("\n\n"));
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join("\n\n")}\n`);
  if (findings.some((f) => !f.overriddenBy)) process.exitCode = 1;
}

if (import.meta.main) await main();
