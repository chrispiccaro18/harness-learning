// origin: field/customer-ops/version.ts@1b0f8d2
// users: field/customer-ops/version.ts, field/spygame/version.ts
//
// Shared harness version hashing and `versions.jsonl` helpers.
//
// Every field harness stamps its traces with a code-graph hash (`importGraph`
// + `codeHash`) and logs each version in an append-only `versions.jsonl` file.
// Measured runs call `requireRecorded()` so data from before and after a change
// is never pooled silently (docs/ecosystem.md#changes-made-in-the-field).
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { posix } from "node:path";

export type VersionOrigin = "built" | "field-fix" | "lab-upgrade" | "upstream";

export const ORIGINS: readonly VersionOrigin[] = ["built", "field-fix", "lab-upgrade", "upstream"];

/** Canonical append-only record in a field harness's `versions.jsonl`. */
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
  backfilled?: boolean;
  note?: string;
};

export type VersionStampBase = {
  id: string;
  code: string;
  origin: VersionOrigin | "unrecorded";
};

const RELATIVE_IMPORT = /(?:^|\n)\s*(?:import|export)\b[^"';]*?["'](\.{1,2}\/[^"']+\.ts)["']/g;

/** Every file `entry` reaches through relative `.ts` imports, as repo-relative paths, sorted. */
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

/** A 12-char SHA-256 hash of every file in `entry`'s import graph (paths and contents). */
export function codeHash(read: (path: string) => string, entry: string): string {
  const hash = createHash("sha256");
  for (const path of importGraph(entry, read)) {
    hash.update(path).update("\0").update(read(path)).update("\0");
  }
  return hash.digest("hex").slice(0, 12);
}

/** Read an append-only `versions.jsonl` file (returns `[]` if missing). */
export function readVersions(file: string): VersionLine[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as VersionLine);
}

/** Validate `versions.jsonl` formatting, origins, uniqueness, and parent-before-child ordering. */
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

/**
 * Refuse to start a measured run on a version with no line in `versionsRelPath`.
 * Prints a ready-to-fill JSON template with the parent id pre-populated.
 */
export function requireRecordedVersion(
  stamp: VersionStampBase,
  command: string,
  versions: readonly VersionLine[],
  versionsRelPath: string,
): void {
  if (stamp.origin !== "unrecorded") return;
  const template = {
    ts: new Date().toISOString().slice(0, 10),
    id: stamp.id,
    parent: versions.at(-1)?.id ?? null,
    origin: ORIGINS.join(" | "),
    by: "agent | person | reviewer",
    use_case: "all",
    what: "what changed",
    why: "the incident, finding or result behind it",
    eval: "what it was checked against, with the run count",
    claim: "what it suggests about harnesses in general, or domain only",
    lab: null,
    commit: null,
  };
  throw new Error(
    [
      `${command} measures the harness, and version ${stamp.id} has no line in ${versionsRelPath}.`,
      "Add one before measuring, so these numbers can be told apart from other versions'.",
      'If the kit or the domain changed for some other reason, the origin is "upstream".',
      "",
      JSON.stringify(template),
    ].join("\n"),
  );
}
