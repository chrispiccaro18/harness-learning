// Real-time TurnEvent stream and deterministic code monitor for spygame.
//
// The Player agent is the single writer to `SpygameBridge`; one or more
// read-only `Monitor`s subscribe to `TurnEvent`s in real time (or replay them
// offline from JSONL) to separate game bugs, UX/expectation mismatches,
// perception errors, and harness failures.
//
// No SDK imports: pure domain event types + deterministic checks.
import type {
  ActionResult,
  BridgeSurface,
  EngineSnapshot,
  GameAction,
  GameObservation,
  KeyframeCapture,
} from "./protocol.ts";

export type TurnEvent = {
  seq: number;
  ts: string;
  seed: number;
  surface: BridgeSurface;
  /** Game fight turn (or 0 outside a fight). */
  turn: number;
  /** Player's stated expectation / intent before or alongside the action. */
  player_intent?: string;
  /** Player's thinking text from the model response, when available. */
  player_thinking?: string;
  /** Explicit surprise/confusion note when the player called `report_surprise`. */
  player_surprise?: string;
  /** Reason supplied when the player called `what_happened` (UX legibility telemetry). */
  what_happened_reason?: string;
  action: GameAction;
  ok: boolean;
  error?: string;
  result?: ActionResult;
  pre_state: GameObservation;
  post_state: GameObservation;
  screenshot_before?: string | null;
  screenshot_after?: string | null;
  /** Raw mid-action keyframe PNG paths captured during this action, when enabled. */
  keyframes?: string[];
  /** Stitched horizontal keyframe strip PNG path, when built. */
  keyframe_strip?: string | null;
  /** Factual visual motion summary attached to this turn, when enabled. */
  motion_cue?: string;
  snapshot?: EngineSnapshot;
};

export type FindingCategory =
  | "game_bug"
  | "ux_mismatch"
  | "perception_error"
  | "harness_error"
  | "observation";

export type FindingSeverity = "info" | "warn" | "critical";

export type MonitorFinding = {
  seq: number;
  turn: number;
  source: "code_monitor" | "llm_monitor";
  category: FindingCategory;
  severity: FindingSeverity;
  summary: string;
  detail: string;
  /** When true, asks the runner to stop early (e.g. softlock or oracle breach). */
  halt?: boolean;
};

export type Monitor = {
  readonly name: string;
  onEvent(event: TurnEvent): Promise<MonitorFinding[]> | MonitorFinding[];
};

/** What a motion-cue generator sees for one action: screenshots only, no game state. */
export type MotionCueContext = {
  action: GameAction;
  beforePath?: string | null;
  stripPath?: string | null;
  settledPath?: string | null;
  keyframes: KeyframeCapture[];
  event: TurnEvent;
};

/**
 * Describes what visibly moved during an action, for Surface C's motion-cue
 * arm. The tools take one as a parameter; the LLM-backed one lives with the
 * harness (`field/spygame/monitor.ts`).
 */
export type MotionCueGenerator = {
  calls: number;
  usage: { input: number; output: number };
  costUsd: number;
  describe(ctx: MotionCueContext): Promise<string>;
};

export type CodeMonitorOptions = {
  /** Halt after this many consecutive failed/refused actions (default: 3). */
  maxConsecutiveErrors?: number;
};

/**
 * Deterministic $0 real-time monitor: checks every TurnEvent for engine oracle
 * breaches, unsettled queues (softlocks), refused actions, and repeated error loops.
 */
export function codeMonitor(opts: CodeMonitorOptions = {}): Monitor {
  const maxConsecutiveErrors = opts.maxConsecutiveErrors ?? 3;
  let consecutiveErrors = 0;

  return {
    name: "code_monitor",
    onEvent(event: TurnEvent): MonitorFinding[] {
      const findings: MonitorFinding[] = [];

      // 1. Engine save-oracle invariant breach -> critical game bug
      if (event.snapshot?.oracle_finding) {
        findings.push({
          seq: event.seq,
          turn: event.turn,
          source: "code_monitor",
          category: "game_bug",
          severity: "critical",
          summary: `Engine oracle breach: ${event.snapshot.oracle_finding.kind}`,
          detail: event.snapshot.oracle_finding.detail,
          halt: true,
        });
      }

      // 2. Unsettled queues after action -> possible softlock
      if (event.result && event.result.settled === false) {
        findings.push({
          seq: event.seq,
          turn: event.turn,
          source: "code_monitor",
          category: "game_bug",
          severity: "critical",
          summary: `Queues did not settle after ${event.action.kind}`,
          detail: `state=${event.post_state.screen} frame=${event.post_state.frame} queues=${event.snapshot?.queues ?? "unknown"}`,
          halt: true,
        });
      }

      // 3. Action rejected/failed -> track consecutive error loops
      if (!event.ok) {
        consecutiveErrors += 1;
        const isLoop = consecutiveErrors >= maxConsecutiveErrors;
        findings.push({
          seq: event.seq,
          turn: event.turn,
          source: "code_monitor",
          category: isLoop ? "harness_error" : "ux_mismatch",
          severity: isLoop ? "critical" : "warn",
          summary: isLoop
            ? `${consecutiveErrors} consecutive refused actions (halting loop)`
            : `Action refused: ${event.action.kind}`,
          detail: event.error ?? "unknown bridge error",
          halt: isLoop,
        });
      } else {
        consecutiveErrors = 0;
      }

      // 4. Player explicitly flagged surprise/confusion
      if (event.player_surprise) {
        findings.push({
          seq: event.seq,
          turn: event.turn,
          source: "code_monitor",
          category: "ux_mismatch",
          severity: "info",
          summary: "Player reported unexpected behavior or confusion",
          detail: event.player_surprise,
        });
      }

      // 5. Player called `what_happened` -> UX/animation legibility telemetry
      if (event.what_happened_reason !== undefined) {
        findings.push({
          seq: event.seq,
          turn: event.turn,
          source: "code_monitor",
          category: "ux_mismatch",
          severity: "info",
          summary: "Player requested what_happened replay (legibility telemetry)",
          detail: event.what_happened_reason || "(no reason stated)",
        });
      }

      return findings;
    },
  };
}
