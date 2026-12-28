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
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  codeHash as kitCodeHash,
  importGraph,
  ORIGINS,
  readVersions as kitReadVersions,
  requireRecordedVersion,
  type VersionLine,
  type VersionOrigin,
} from "../../kit/version.ts";

export { importGraph, ORIGINS, type VersionLine, type VersionOrigin };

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

/** A short hash of every file in `entry`'s import graph: paths and contents. */
export function codeHash(read: (path: string) => string, entry = ENTRY): string {
  return kitCodeHash(read, entry);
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
  return kitReadVersions(file);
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
  requireRecordedVersion(stamp, command, versions, "field/customer-ops/versions.jsonl");
}
