// origin: lessons/03-fake-model/shared.ts@aa473b1
// users: field/customer-ops/human.ts, envs/spygame/session.ts, lessons/06-control/journal.ts
//
// JSON Lines: one JSON value per line, append-only. Traces, HTTP traces and
// session logs all use this format. Provider-neutral: no SDK import.
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

export function appendJsonl(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, JSON.stringify(value) + "\n");
}

export function readJsonl<T>(file: string): T[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as T);
}
