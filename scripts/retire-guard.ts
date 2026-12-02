// What still cites an experiment, checked before `npm run retire` deletes it.
//
// Agents run hypothesis tests in experiments/ (docs/ecosystem.md), and a guide,
// a source's status or a template candidate may cite one as its evidence.
// Experiments stay disposable, so a durable file cites one through a link pinned
// to a commit (`…/tree/<sha>/experiments/NN-name`), which still resolves after the
// folder is deleted (decided 2026-12-02). Retire refuses while any file outside the
// logs names the folder without a pin, or pins it to a commit that doesn't hold it.
// Logs record history and keep the plain path on purpose: the commit in
// JOURNAL.md still recovers the code.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Files and folders that record history. They may name a retired folder forever. */
export const LOGS = [
  "JOURNAL.md",
  "docs/changes.md",
  "docs/queue.jsonl",
  "watch/decisions.jsonl",
  "watch/memory/",
];

/** The paths in `hits` that still cite `rel`: everything except the folder itself and the logs. */
export function citing(hits: readonly string[], rel: string): string[] {
  return hits.filter(
    (path) =>
      path !== rel &&
      !path.startsWith(`${rel}/`) &&
      !LOGS.some((log) => (log.endsWith("/") ? path.startsWith(log) : path === log)),
  );
}

/** A pattern for `rel` that won't match a longer name: `experiments/02-x` misses `experiments/02-xy`. */
export function citePattern(rel: string): string {
  const escaped = rel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return `${escaped}([^A-Za-z0-9_-]|$)`;
}

/** What a link has right before the path when it's pinned: `/blob/<sha>/` or `/tree/<sha>/`. */
const PINNED = /\/(?:blob|tree)\/([0-9a-f]{7,40})\/$/;

export interface Citation {
  line: number;
  /** The commit the link is pinned to; absent for a plain path. */
  pin?: string;
}

/** Every place `text` names `rel`, with the commit each one is pinned to, if any. */
export function citationsIn(text: string, rel: string): Citation[] {
  const out: Citation[] = [];
  for (const m of text.matchAll(new RegExp(citePattern(rel), "g"))) {
    const before = text.slice(0, m.index);
    const pin = PINNED.exec(before.slice(-64))?.[1];
    const line = before.split("\n").length;
    out.push(pin ? { line, pin } : { line });
  }
  return out;
}

/**
 * Why deleting `rel` would break each citation in `files`, one line per citation:
 * a plain path, or a pin to a commit that doesn't hold the folder. Empty means
 * every citation survives the delete.
 */
export function blockers(
  files: readonly { path: string; text: string }[],
  rel: string,
  holds: (sha: string) => boolean,
): string[] {
  const out: string[] = [];
  for (const { path, text } of files) {
    for (const c of citationsIn(text, rel)) {
      if (!c.pin) out.push(`${path}:${c.line} names it without a pinned link`);
      else if (!holds(c.pin)) out.push(`${path}:${c.line} pins it to ${c.pin}, which doesn't hold ${rel}`);
    }
  }
  return out;
}

/** The citations, in tracked files outside the logs and the folder itself, that deleting `rel` would break. */
export function findBlockers(root: string, rel: string): string[] {
  let out = "";
  try {
    out = execFileSync("git", ["grep", "-l", "-E", citePattern(rel)], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    // git grep exits 1 when nothing matches.
    return [];
  }
  const files = citing(out.split("\n").filter(Boolean), rel).map((path) => ({
    path,
    text: readFileSync(join(root, path), "utf8"),
  }));
  const seen = new Map<string, boolean>();
  const holds = (sha: string) => {
    if (!seen.has(sha)) {
      try {
        execFileSync("git", ["cat-file", "-e", `${sha}:${rel}`], { cwd: root, stdio: "ignore" });
        seen.set(sha, true);
      } catch {
        seen.set(sha, false);
      }
    }
    return seen.get(sha) ?? false;
  };
  return blockers(files, rel, holds);
}
