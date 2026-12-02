// Which version of the customer-ops harness produced a run.
//
// A fix made in the field makes a new version instead of editing the old one,
// and every trace carries the version's stamp, so data from before and after a
// fix is never pooled (docs/ecosystem.md#changes-made-in-the-field).
// versions.jsonl, beside this file, records where each version came from. A
// stamp whose id has no line there is "unrecorded": the harness changed and
// nobody logged it. Measured runs refuse to start on an unrecorded version
// (`requireRecorded`); other runs only say so.
//
// The id covers what decides the harness's behavior:
//   - the code: every file `run.ts` reaches through relative imports (this
//     harness, its domain in envs/customer-ops/, and the kit files it uses)
//   - the patches its reviewer installed
//   - the global glossary's version and the staff policy's version
// A customer's own glossary is data about that customer, so it isn't part of
// the id. Traces still record it as `glossaryVersion`.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * How a version came about:
 * - built: written or restructured by hand
 * - field-fix: a fix made while the harness was doing its work
 * - lab-upgrade: a change a lab result called for
 * - upstream: the kit or the domain changed under the harness, for some
 *   other reason (a lesson, another harness)
 */
export type VersionOrigin = "built" | "field-fix" | "lab-upgrade" | "upstream";

export const ORIGINS: readonly VersionOrigin[] = ["built", "field-fix", "lab-upgrade", "upstream"];

/** One line of versions.jsonl. */
export type VersionLine = {
  ts: string;
  id: string;
  parent: string | null;
  origin: VersionOrigin;
  /** Who made the change: an agent, a person, or the harness's own reviewer. */
  by: string;
  /** Which work the version is for. "all" until a fix targets one use case. */
  use_case: string;
  what: string;
  why: string;
  /** The result the change was checked against, with its run count. */
  eval: string;
  /** What the change suggests about harnesses in general, or "domain only". */
  claim: string;
  /** Where the claim went in the lab (a lab.md anchor or a queue ID), if anywhere. */
  lab: string | null;
  commit: string | null;
  backfilled?: boolean;
  note?: string;
};

export type HarnessStamp = {
  id: string;
  code: string;
  patchIds: string[];
  globalGlossary: number;
  policy: number;
  origin: VersionOrigin | "unrecorded";
};

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
export const ENTRY = "field/customer-ops/run.ts";
export const VERSIONS_FILE = fileURLToPath(new URL("./versions.jsonl", import.meta.url));

// `import … from "./x.ts"`, `export … from "../y.ts"` and `import "./z.ts"`,
// across line breaks. Package imports ("node:fs", "@anthropic-ai/sdk") don't
// start with a dot, so they're skipped.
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

export type VersionParts = {
  code: string;
  patchIds: readonly string[];
  globalGlossary: number;
  policy: number;
};

/** The version id. Patch order doesn't matter. */
export function versionId(parts: VersionParts): string {
  const key = JSON.stringify([parts.code, [...parts.patchIds].sort(), parts.globalGlossary, parts.policy]);
  return createHash("sha256").update(key).digest("hex").slice(0, 12);
}

export function readVersions(file = VERSIONS_FILE): VersionLine[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as VersionLine);
}

let codeOnDisk: string | undefined;

/** The code hash of the harness as it is on disk, computed once per process. */
export function currentCode(): string {
  codeOnDisk ??= codeHash((path) => readFileSync(join(ROOT, path), "utf8"));
  return codeOnDisk;
}

/** The stamp every customer-ops trace carries in its `env.harness`. */
export function harnessStamp(
  world: { globalGlossary: { version: number }; policy: { version: number } },
  patches: readonly { id: string }[],
  opts: { versions?: readonly VersionLine[]; code?: string } = {},
): HarnessStamp {
  const parts = {
    code: opts.code ?? currentCode(),
    patchIds: patches.map((p) => p.id).sort(),
    globalGlossary: world.globalGlossary.version,
    policy: world.policy.version,
  };
  const id = versionId(parts);
  const line = (opts.versions ?? readVersions()).findLast((v) => v.id === id);
  return { id, ...parts, origin: line?.origin ?? "unrecorded" };
}

/**
 * Refuse to start a measured run on a version with no line in versions.jsonl.
 * Measured runs are the ones whose numbers get compared or quoted:
 * `run.ts --eval` and `compare-knowledge.ts`. There's no override. Adding the
 * line takes a minute, and the person about to measure is the one who knows
 * what changed.
 */
export function requireRecorded(
  stamp: HarnessStamp,
  command: string,
  versions: readonly VersionLine[] = readVersions(),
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
      `${command} measures the harness, and version ${stamp.id} has no line in field/customer-ops/versions.jsonl.`,
      "Add one before measuring, so these numbers can be told apart from other versions'.",
      'If the kit or the domain changed for some other reason, the origin is "upstream".',
      "",
      JSON.stringify(template),
    ].join("\n"),
  );
}
