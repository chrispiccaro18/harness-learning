// 10c's code-owned run manifest (c-leases-outbox.ts, design 4): a .run.json
// state machine the model moves only through lifecycle tools. It holds a
// SHA-256 fingerprint of the desk, so a run resumed after its source data
// changed starts its items over. Moved out of runtime.ts in walls step 4c; the
// code is unchanged.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import type { Desk } from "../../envs/desk/desk.ts";

/**
 * 4) `openwiki` style: code-owned `.run.json` state machine with SHA-256 source
 *    fingerprint drift invalidation + inverted-control lifecycle tools.
 */
export function computeDeskFingerprint(desk: Desk, filterCustomer?: string): string {
  const hash = createHash("sha256");
  const tickets = [...desk.tickets]
    .filter((t) => !filterCustomer || t.customer === filterCustomer)
    .sort((a, b) => a.id.localeCompare(b.id));
  for (const t of tickets) {
    hash.update(`${t.id}|${t.customer}|${t.status}|${t.kind}|${t.area}|${t.opened}|${t.title}|${t.body}\n`);
  }
  return hash.digest("hex");
}

export type RunManifestState = {
  phase: "planning" | "authoring" | "finished";
  sourceFingerprint: string;
  items: string[];
  completed: Record<string, string>;
  driftResets: number;
};

export class CodeOwnedRunStateMachine {
  readonly runFile: string;
  readonly filterCustomer?: string;

  constructor(runFile: string, filterCustomer?: string) {
    this.runFile = runFile;
    this.filterCustomer = filterCustomer;
  }

  beginOrResume(desk: Desk, plannedItems: string[]): {
    state: RunManifestState;
    resumed: boolean;
    driftInvalidated: boolean;
  } {
    const currentFp = computeDeskFingerprint(desk, this.filterCustomer);
    mkdirSync(join(this.runFile, ".."), { recursive: true });

    if (existsSync(this.runFile)) {
      const saved = JSON.parse(readFileSync(this.runFile, "utf8")) as RunManifestState;
      if (saved.sourceFingerprint !== currentFp) {
        // Underlying source data drifted while paused -> reset stale progress!
        const resetState: RunManifestState = {
          phase: "authoring",
          sourceFingerprint: currentFp,
          items: plannedItems,
          completed: {},
          driftResets: saved.driftResets + 1,
        };
        writeFileSync(this.runFile, JSON.stringify(resetState, null, 2));
        return { state: resetState, resumed: true, driftInvalidated: true };
      }
      return { state: saved, resumed: true, driftInvalidated: false };
    }

    const fresh: RunManifestState = {
      phase: "authoring",
      sourceFingerprint: currentFp,
      items: plannedItems,
      completed: {},
      driftResets: 0,
    };
    writeFileSync(this.runFile, JSON.stringify(fresh, null, 2));
    return { state: fresh, resumed: false, driftInvalidated: false };
  }

  readState(): RunManifestState {
    return JSON.parse(readFileSync(this.runFile, "utf8")) as RunManifestState;
  }

  nextItem(): { item: string | null; remaining: number } {
    const state = this.readState();
    const pending = state.items.filter((id) => !Object.hasOwn(state.completed, id));
    return { item: pending[0] ?? null, remaining: pending.length };
  }

  submitItem(item: string, summary: string): { accepted: boolean; remaining: number } {
    const state = this.readState();
    if (!state.items.includes(item)) {
      throw new Error(`Item ${item} is not in the active .run.json manifest (${state.items.join(", ")})`);
    }
    state.completed[item] = summary;
    writeFileSync(this.runFile, JSON.stringify(state, null, 2));
    const remaining = state.items.filter((id) => !Object.hasOwn(state.completed, id)).length;
    return { accepted: true, remaining };
  }

  finish(desk: Desk): { ok: boolean; driftDetectedAtFinish: boolean; completed: Record<string, string> } {
    const state = this.readState();
    const missing = state.items.filter((id) => !Object.hasOwn(state.completed, id));
    if (missing.length > 0) {
      throw new Error(`Cannot finish run: unresolved items remain (${missing.join(", ")})`);
    }
    const nowFp = computeDeskFingerprint(desk, this.filterCustomer);
    if (nowFp !== state.sourceFingerprint) {
      state.phase = "planning";
      state.sourceFingerprint = nowFp;
      state.completed = {};
      state.driftResets += 1;
      writeFileSync(this.runFile, JSON.stringify(state, null, 2));
      return { ok: false, driftDetectedAtFinish: true, completed: {} };
    }
    state.phase = "finished";
    writeFileSync(this.runFile, JSON.stringify(state, null, 2));
    return { ok: true, driftDetectedAtFinish: false, completed: state.completed };
  }
}

export const RUN_LIFECYCLE_TOOLS: Anthropic.Tool[] = [
  {
    name: "lifecycle_next",
    description:
      "Fetch the next unfinished ticket ID from the code-owned durable `.run.json` queue, or 'DONE' when all items are submitted.",
    input_schema: { type: "object", properties: {}, required: [], additionalProperties: false },
    strict: true,
  },
  {
    name: "lifecycle_submit",
    description:
      "Persist a verified one-line finding (`<status> | <area> | <title>`) for the current ticket ID into `.run.json`.",
    input_schema: {
      type: "object",
      properties: {
        ticket_id: { type: "string", description: "Ticket ID from lifecycle_next, e.g. T-0001" },
        summary: { type: "string", description: "Concise finding: <status> | <area> | <title>" },
      },
      required: ["ticket_id", "summary"],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: "lifecycle_finish",
    description:
      "Verify all planned items are submitted and source fingerprint has not drifted, then finalize `.run.json`.",
    input_schema: { type: "object", properties: {}, required: [], additionalProperties: false },
    strict: true,
  },
];
