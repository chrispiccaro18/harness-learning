// Which version of the customer-ops harness produced a run.
//
// A fix made in the field makes a new version instead of editing the old one,
// and every trace carries the version's stamp, so data from before and after a
// fix is never pooled (docs/ecosystem.md#changes-made-in-the-field).
// versions.jsonl, beside this file, records where each version came from. A
// stamp whose id has no line there is "unrecorded": the harness changed and
// nobody logged it.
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

export type VersionOrigin = "built" | "field-fix" | "lab-upgrade";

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
