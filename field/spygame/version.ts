// Which version of the spygame harness produced a run.
//
// Mirrors `field/customer-ops/version.ts` (docs/ecosystem.md#changes-made-in-the-field):
// every spygame trace carries its version stamp (`env.harness`), and
// `versions.jsonl` beside this file records each version's parent, origin,
// eval basis, and general harness claim (or "domain only").
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { fileURLToPath } from "node:url";

export type VersionOrigin = "built" | "field-fix" | "lab-upgrade" | "upstream";

export const ORIGINS: readonly VersionOrigin[] = ["built", "field-fix", "lab-upgrade", "upstream"];

export type VersionLine = {
  ts: string;
  id: string;
  parent: string | null;
  origin: VersionOrigin;
  by: string;
  use_case: string;
  what: string;
  why: string;
  eval: string;
  claim: string;
  lab: string | null;
  commit: string | null;
  note?: string;
};

export type SpygameStamp = {
  id: string;
  code: string;
  origin: VersionOrigin | "unrecorded";
};

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
export const ENTRY = "field/spygame/play.ts";
export const VERSIONS_FILE = fileURLToPath(new URL("./versions.jsonl", import.meta.url));

const RELATIVE_IMPORT = /(?:^|\n)\s*(?:import|export)\b[^"';]*?["'](\.{1,2}\/[^"']+\.ts)["']/g;

/** Every file `entry` reaches through relative imports, as repo-relative paths, sorted. */
export function importGraph(entry: string, read: (path: string) => string): string[] {
  const seen = new Set<string>();
  const stack = [entry];
  while (stack.length > 0) {
    const file = stack.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const m of read(file).matchAll(RELATIVE_IMPORT)) {
      stack.push(posix.normalize(posix.join(posix.dirname(file), m[1]!)));
    }
  }
  return [...seen].sort();
}

/** A short hash of every file in `entry`'s import graph: paths and contents. */
export function codeHash(read: (path: string) => string, entry = ENTRY): string {
  const hash = createHash("sha256");
  for (const path of importGraph(entry, read)) {
    hash.update(path).update("\0").update(read(path)).update("\0");
  }
  return hash.digest("hex").slice(0, 12);
}

export function readVersions(file = VERSIONS_FILE): VersionLine[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as VersionLine);
}

/** Validate versions.jsonl formatting, origins, uniqueness, and parent-before-child ordering. */
export function validateVersions(lines: readonly VersionLine[]): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < lines.length; i++) {
    const v = lines[i]!;
    const loc = `line ${i + 1} (${v.id || "?"})`;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v.ts)) problems.push(`${loc}: ts must be YYYY-MM-DD`);
    if (!/^[a-f0-9]{12}$/.test(v.id)) problems.push(`${loc}: id must be 12 lowercase hex chars`);
    if (seen.has(v.id)) problems.push(`${loc}: duplicate id`);
    if (v.parent !== null && !seen.has(v.parent)) problems.push(`${loc}: parent ${v.parent} must appear earlier`);
    if (!ORIGINS.includes(v.origin)) problems.push(`${loc}: invalid origin "${String(v.origin)}"`);
    if (!v.what.trim()) problems.push(`${loc}: what is required`);
    if (!v.claim.trim()) problems.push(`${loc}: claim is required (or "domain only")`);
    seen.add(v.id);
  }
  return problems;
}

export function spygameStamp(opts: { root?: string; versionsFile?: string; entry?: string } = {}): SpygameStamp {
  const root = opts.root ?? ROOT;
  const read = (rel: string) => readFileSync(join(root, rel), "utf8");
  const code = codeHash(read, opts.entry ?? ENTRY);
  const versions = readVersions(opts.versionsFile ?? VERSIONS_FILE);
  const match = versions.find((v) => v.id === code);
  return {
    id: code,
    code,
    origin: match ? match.origin : "unrecorded",
  };
}
