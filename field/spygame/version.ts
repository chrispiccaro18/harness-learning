// Which version of the spygame harness produced a run.
//
// Mirrors `field/customer-ops/version.ts` (docs/ecosystem.md#changes-made-in-the-field):
// every spygame trace carries its version stamp (`env.harness`), and
// `versions.jsonl` beside this file records each version's parent, origin,
// eval basis, and general harness claim (or "domain only").
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  codeHash as kitCodeHash,
  importGraph,
  ORIGINS,
  readVersions as kitReadVersions,
  requireRecordedVersion,
  validateVersions,
  type VersionLine,
  type VersionOrigin,
} from "../../kit/version.ts";

export { importGraph, ORIGINS, validateVersions, type VersionLine, type VersionOrigin };

export type SpygameStamp = {
  id: string;
  code: string;
  origin: VersionOrigin | "unrecorded";
};

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
export const ENTRY = "field/spygame/play.ts";
export const VERSIONS_FILE = fileURLToPath(new URL("./versions.jsonl", import.meta.url));

/** A short hash of every file in `entry`'s import graph: paths and contents. */
export function codeHash(read: (path: string) => string, entry = ENTRY): string {
  return kitCodeHash(read, entry);
}

export function readVersions(file = VERSIONS_FILE): VersionLine[] {
  return kitReadVersions(file);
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

/** Refuse to start a measured run on an unrecorded spygame harness version. */
export function requireRecorded(
  stamp: SpygameStamp,
  command: string,
  versions: readonly VersionLine[] = readVersions(),
): void {
  requireRecordedVersion(stamp, command, versions, "field/spygame/versions.jsonl");
}
