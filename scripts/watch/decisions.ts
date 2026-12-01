// Append-only per-finding decision ledger (`watch/decisions.jsonl`) and helper
// to append dated Evolution Log lines to `watch/memory/<repo>.md`.
// Settled IDs (integrated / experimented / noise) are suppressed from future
// handoff packets while `deferred` items stay active until resolved.

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type DecisionOutcome = "integrated" | "experimented" | "deferred" | "noise";

export interface WatchDecision {
  date: string;
  repo: string;
  name: string;
  id: string;
  outcome: DecisionOutcome;
  note: string;
  pattern_tag?: string;
  artifact?: string;
}

export function readDecisions(filePath: string): WatchDecision[] {
  if (!existsSync(filePath)) return [];
  const raw = readFileSync(filePath, "utf8");
  const out: WatchDecision[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    out.push(JSON.parse(trimmed) as WatchDecision);
  }
  return out;
}

export function appendDecision(filePath: string, entry: WatchDecision): void {
  mkdirSync(dirname(filePath), { recursive: true });
  appendFileSync(filePath, JSON.stringify(entry) + "\n", "utf8");
}

/**
 * Return finding IDs whose latest recorded decision for `repo` is settled
 * (`integrated`, `experimented`, or `noise`). `deferred` items remain active.
 */
export function loadSettledIds(filePath: string, repo: string): Set<string> {
  const latest = new Map<string, DecisionOutcome>();
  for (const d of readDecisions(filePath)) {
    if (d.repo === repo || d.name === repo) {
      latest.set(d.id, d.outcome);
    }
  }
  const settled = new Set<string>();
  for (const [id, outcome] of latest.entries()) {
    if (outcome !== "deferred") settled.add(id);
  }
  return settled;
}

/**
 * Append a dated bullet under `## Evolution Log` in `watch/memory/<repo>.md`.
 * Returns true if the section was found and updated.
 */
export function appendMemoryEvolutionLine(memoryPath: string, bulletLine: string): boolean {
  if (!existsSync(memoryPath)) return false;
  const content = readFileSync(memoryPath, "utf8");
  const lines = content.split(/\r?\n/);
  const headerIdx = lines.findIndex((l) => /^##\s+Evolution Log\s*$/.test(l));
  if (headerIdx === -1) return false;

  let insertAt = lines.length;
  for (let i = headerIdx + 1; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i]!)) {
      insertAt = i;
      break;
    }
  }
  // Insert right before trailing blank lines above the next heading
  while (insertAt > headerIdx + 1 && lines[insertAt - 1]?.trim() === "") {
    insertAt -= 1;
  }

  const formatted = bulletLine.startsWith("- ") ? bulletLine : `- ${bulletLine}`;
  lines.splice(insertAt, 0, formatted);
  writeFileSync(memoryPath, lines.join("\n"), "utf8");
  return true;
}
