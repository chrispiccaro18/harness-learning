// Wire protocol and player-visible observation types for the spygame bridge.
//
// Shared across all three Phase 2 surfaces:
// - Surface A: headless LuaJIT (`headless.ts` + `bridge.lua`) — structured state + semantic actions
// - Surface B: live LÖVE (`love game`) — screenshots + semantic actions
// - Surface C: live LÖVE (`love game`) — screenshots + raw pointer/key input
//
// No SDK imports: this module is pure domain protocol + types.

export type BridgeSurface = "headless" | "love" | "fake";

export type TokenSpec = {
  type: string;
  value: number;
};

export type HandCardView = {
  /** Stable per-run card instance ID (used by `play` / `discard`). */
  uid: number;
  /** Card definition ID (e.g. `push_1`, `bait_2`). */
  id: string;
  /** Whether the card can currently be played for its energy cost. */
  affordable: boolean;
  top_energy: number;
  bottom_energy: number;
  play: TokenSpec[];
  queue: TokenSpec[];
};

export type CounterView = {
  count: number;
  max: number;
};

export type FightView = {
  turn: number;
  energy: number;
  security_response: number;
  progress_pool: CounterView | null;
  threat_pool: CounterView | null;
  hack: CounterView | null;
  security: CounterView | null;
  queue_depth: number;
  hand: HandCardView[];
  /** Whether a tutorial/coach overlay is currently blocking an action. */
  coach_blocking?: boolean;
};

export type MapNodeView = {
  id: number;
  row: number;
  col: number;
  kind: string;
  is_fight: boolean;
};

export type MapView = {
  nodes: MapNodeView[];
  relics: number;
  deck_size: number;
  security_response: number;
};

export type ScreenOption = {
  id: string;
  label?: string;
  index?: number;
};

/**
 * Player-visible state at a quiet frame boundary.
 * Deliberately excludes hidden state (draw pile order, RNG internals).
 */
export type GameObservation = {
  surface: BridgeSurface;
  screen: string;
  run_result: string | null;
  seed: number;
  frame: number;
  quiet: boolean;
  fight: FightView | null;
  map: MapView | null;
  options: ScreenOption[];
  /** Cold-open / tutorial completion stage from game settings (e.g. `""`, `"drill"`, `"done"`). */
  intro_stage?: string | null;
  /** Currently standing live coach tip keys (e.g. `["map_intro"]`). */
  coach_tips?: string[];
  /** Optional path to a rendered PNG screenshot (Surface B/C only). */
  screenshot?: string | null;
  /** Window dimensions in pixels (Surface B/C only, for click/drag coordinates). */
  window?: { width: number; height: number } | null;
};

export type EngineSnapshot = {
  frame: number;
  turn: number | null;
  state: string;
  queues: string;
  timeline: string[];
  oracle_finding: { kind: string; detail: string } | null;
  /** Reproducible `love game --script` lines executed so far. */
  script: string[];
};

export type StartOptions = {
  seed: number;
  /**
   * - `"fight"`: jump straight to a seeded fight on `row`/`kind`.
   * - `"run"`: start a new campaign on the map screen.
   * - `"fresh"`: reset scratch profile + `intro_stage` and boot into `cold_open` -> tutorial.
   */
  mode?: "fight" | "run" | "fresh";
  row?: number;
  kind?: string;
  deck?: string;
  profile?: string;
  debug?: boolean;
  /** When true, do not auto-dismiss tutorial/coach overlays (default true for `mode: "fresh"`). */
  preserveCoach?: boolean;
};

/**
 * Actions supported by the bridge protocol.
 * Semantic actions work on Surfaces A & B; raw input actions (`click`, `drag`,
 * `key`) are for Surface C (and headless hit-test checks where supported).
 */
export type GameAction =
  | { kind: "play"; uid: number }
  | { kind: "discard"; uid: number }
  | { kind: "end_turn" }
  | { kind: "pick_node"; node_id: number }
  | { kind: "pick_option"; option_id: string; index?: number }
  | { kind: "click"; x: number; y: number; button?: number }
  | { kind: "drag"; x1: number; y1: number; x2: number; y2: number }
  | { kind: "key"; key: string }
  | { kind: "wait"; frames?: number }
  | { kind: "cmd"; line: string };

export type KeyframeCaptureOptions = {
  /** Directory to write raw mid-action PNG frames into. */
  dir: string;
  /** Filename prefix (e.g. `act-0003`). */
  prefix: string;
  /** Frame offsets during settle at which to sample mid-action frames (default `[6, 18, 42, 90, 160]`). */
  offsets?: number[];
  /** Capture a frame right before drag release (default true). */
  preRelease?: boolean;
  /** Optional minimum settle frames before declaring quiet (helps capture spring snap-backs). */
  minSettleFrames?: number;
};

export type KeyframeCapture = {
  frame: number;
  /** Frames elapsed since action release (`0` for pre-release hover). */
  offset: number;
  label: string;
  path: string;
};

export type BridgeRequest =
  | ({ id: number; op: "start" } & StartOptions)
  | { id: number; op: "observe"; screenshot?: string }
  | { id: number; op: "act"; action: GameAction; capture?: KeyframeCaptureOptions }
  | { id: number; op: "snapshot" }
  | { id: number; op: "quit" };

export type ActionResult = {
  dispatched: boolean;
  message?: string;
  command?: string;
  settled: boolean;
  keyframes?: KeyframeCapture[];
};

export type BridgeResponse =
  | {
      id: number;
      ok: true;
      state: GameObservation;
      result?: ActionResult;
      snapshot?: EngineSnapshot;
    }
  | {
      id: number;
      ok: false;
      error: string;
      state?: GameObservation;
      snapshot?: EngineSnapshot;
    };

export type SpygameBridge = {
  readonly surface: BridgeSurface;
  start(opts: StartOptions): Promise<BridgeResponse>;
  observe(opts?: { screenshot?: string }): Promise<BridgeResponse>;
  act(action: GameAction, opts?: { capture?: KeyframeCaptureOptions }): Promise<BridgeResponse>;
  snapshot(): Promise<BridgeResponse>;
  close(): Promise<void>;
};

export function formatRequestLine(req: BridgeRequest): string {
  return JSON.stringify(req);
}

export function parseResponseLine(line: string): BridgeResponse {
  const trimmed = line.trim();
  if (!trimmed) {
    throw new Error("Empty bridge response line");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    throw new Error(`Invalid JSON from spygame bridge: ${(err as Error).message} (line: ${trimmed.slice(0, 120)})`);
  }
  if (!parsed || typeof parsed !== "object") {
    throw new Error(`Bridge response must be a JSON object, got ${typeof parsed}`);
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.id !== "number" || typeof obj.ok !== "boolean") {
    throw new Error(`Bridge response missing numeric 'id' or boolean 'ok': ${trimmed.slice(0, 120)}`);
  }
  return parsed as BridgeResponse;
}
