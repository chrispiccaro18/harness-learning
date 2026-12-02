// What still cites an experiment, checked before `npm run retire` deletes it.
//
// Agents run hypothesis tests in experiments/ (docs/ecosystem.md), and a guide,
// a source's status or a template candidate may cite one as its evidence.
// Deleting the folder would leave that claim pointing at nothing, so retire
// refuses while any file outside the logs still names it. Logs record history
// and keep the path on purpose: the commit in JOURNAL.md still recovers the code.
import { execFileSync } from "node:child_process";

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

/** Tracked files, outside the logs and the folder itself, whose text names `rel`. */
export function findCiting(root: string, rel: string): string[] {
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
  return citing(out.split("\n").filter(Boolean), rel);
}
