// Sessions link a transcript (traces/raw/*.jsonl) to the environment it was
// playing (state/games/<session_id>.jsonl).
//
// The state file is an append-only event log, one JSON object per line:
//   started  the game's config, which never changes: seed, max, game version, trace file
//   resumed  a later process picked the session back up
//   stopped  why a process's loop ended. The harness writes this; a crash can't.
// So a session whose last event isn't "stopped" was interrupted.
//
// Mutable game state (guess count, solved) is NOT stored. It's rebuilt by
// replaying the transcript's tool calls against a fresh game from the config.
import type Anthropic from "@anthropic-ai/sdk";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createGame, task, type Game } from "./game.ts";
import { loadTrace, newTraceFile } from "./shared.ts";

const STATE_DIR = fileURLToPath(new URL("../../state/games/", import.meta.url));

/** A hash of game.ts. It changes whenever the environment's code does, committed or not. */
export const GAME_VERSION = createHash("sha256")
  .update(readFileSync(new URL("./game.ts", import.meta.url)))
  .digest("hex")
  .slice(0, 12);

type Started = {
  event: "started";
  ts: string;
  session_id: string;
  kind: "guess-game";
  seed: number;
  max: number;
  game_version: string;
  trace_file: string;
};
type Resumed = { event: "resumed"; ts: string; replayed: number };
type Stopped = { event: "stopped"; ts: string; reason: string; solved: boolean; guesses: number };
type SessionEvent = Started | Resumed | Stopped;

export type Session = {
  id: string;
  config: Started;
  game: Game;
  messages: Anthropic.MessageParam[];
  priorTurns: number; // model calls made by earlier processes
  replayed: number; // guesses re-run to rebuild the game
};

/** The harness's tool executor. Replay calls the very same function. */
export type ToolCall = Pick<Anthropic.ToolUseBlock, "id" | "name" | "input">;
export type Execute = (game: Game, call: ToolCall) => Anthropic.ToolResultBlockParam;

const now = () => new Date().toISOString();
const stateFile = (id: string) => `${STATE_DIR}${id}.jsonl`;

function record(id: string, event: SessionEvent): void {
  mkdirSync(STATE_DIR, { recursive: true });
  appendFileSync(stateFile(id), JSON.stringify(event) + "\n");
}

function readEvents(id: string): SessionEvent[] {
  return readFileSync(stateFile(id), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as SessionEvent);
}

function statusOf(events: SessionEvent[]): string {
  const last = events.at(-1)!;
  if (last.event !== "stopped") return "interrupted";
  return last.reason === "max_turns" ? "paused" : `finished (${last.reason})`;
}
const resumable = (status: string) => !status.startsWith("finished");

// ── entry points ────────────────────────────────────────────────────────────

export function start(seed: number, max: number): Session {
  const id = randomUUID();
  const config: Started = {
    event: "started",
    ts: now(),
    session_id: id,
    kind: "guess-game",
    seed,
    max,
    game_version: GAME_VERSION,
    trace_file: newTraceFile("resume"),
  };
  record(id, config);
  return { id, config, game: createGame(seed, max), messages: [{ role: "user", content: task(max) }], priorTurns: 0, replayed: 0 };
}

/** `query` is a session id, or "last" for the most recent session that isn't finished. */
export function resume(query: string, execute: Execute): Session {
  const id = query === "last" ? lastResumable() : query;
  if (!existsSync(stateFile(id))) throw new Error(`no session ${id} in ${STATE_DIR}`);

  const events = readEvents(id);
  const config = events[0] as Started;
  const status = statusOf(events);
  if (!resumable(status)) throw new Error(`session ${id} is ${status}. Start a new one instead.`);
  if (config.game_version !== GAME_VERSION) {
    console.warn(`warning: game.ts changed since this session started (${config.game_version} -> ${GAME_VERSION}).`);
    console.warn("Replay will check whether the game still answers the same way.");
  }

  // No successful call yet (crashed on the first request): start the transcript over, same game.
  const loaded = existsSync(config.trace_file) ? loadTrace(config.trace_file) : null;
  const messages = loaded?.messages ?? [{ role: "user", content: task(config.max) }];

  const game = createGame(config.seed, config.max);
  const replayed = replay(game, messages, execute);
  record(id, { event: "resumed", ts: now(), replayed });
  return { id, config, game, messages, priorTurns: loaded?.calls.length ?? 0, replayed };
}

/** The exit point: always record why the loop ended. */
export function finish(session: Session, reason: string): void {
  record(session.id, { event: "stopped", ts: now(), reason, solved: session.game.solved, guesses: session.game.guesses });
}

// ── replay ──────────────────────────────────────────────────────────────────

/**
 * Re-run every tool call the transcript has a result for, in order, and check
 * that the game answers exactly as recorded. A mismatch means the environment
 * changed under the trace, and resuming would continue a different game.
 * Calls with no result yet are left for the loop to answer.
 */
function replay(game: Game, messages: Anthropic.MessageParam[], execute: Execute): number {
  const recorded = new Map<string, Anthropic.ToolResultBlockParam>();
  for (const m of messages) {
    if (m.role === "user" && Array.isArray(m.content)) {
      for (const b of m.content) if (b.type === "tool_result") recorded.set(b.tool_use_id, b);
    }
  }

  let count = 0;
  for (const m of messages) {
    if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
    for (const b of m.content) {
      if (b.type !== "tool_use") continue;
      const before = recorded.get(b.id);
      if (!before) continue; // pending
      const again = execute(game, b);
      if (again.content !== before.content || Boolean(again.is_error) !== Boolean(before.is_error)) {
        throw new Error(
          `environment diverged replaying ${b.name}(${JSON.stringify(b.input)}): ` +
            `the transcript says "${String(before.content)}", the game now says "${String(again.content)}"`,
        );
      }
      count++;
    }
  }
  return count;
}

// ── listing ─────────────────────────────────────────────────────────────────

export function listSessions() {
  if (!existsSync(STATE_DIR)) return [];
  return readdirSync(STATE_DIR)
    .filter((f) => f.endsWith(".jsonl"))
    .map((f) => {
      const events = readEvents(f.replace(/\.jsonl$/, ""));
      const config = events[0] as Started;
      const stopped = events.findLast((e): e is Stopped => e.event === "stopped");
      return { id: config.session_id, started: config.ts, seed: config.seed, max: config.max, status: statusOf(events), guesses: stopped?.guesses };
    })
    .sort((a, b) => b.started.localeCompare(a.started));
}

function lastResumable(): string {
  const session = listSessions().find((s) => resumable(s.status));
  if (!session) throw new Error("no paused or interrupted session to resume");
  return session.id;
}
