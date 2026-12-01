// Tool definitions and async execution harness for PATH//HACK's three surfaces:
// - Surface A (`headless`): structured player-visible text + semantic actions
// - Surface B (`vision-semantic`): rendered PNG screenshots + semantic actions
// - Surface C (`vision-raw`): rendered PNG screenshots + raw pointer/key input
//
// Each executed action emits a `TurnEvent` in real time, runs all attached
// `Monitor`s, and returns either text or `[image, text]` content blocks.
import type Anthropic from "@anthropic-ai/sdk";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ToolOutput } from "../../kit/anthropic/loop.ts";
import { appendJsonl } from "../../kit/jsonl.ts";
import type { Monitor, MonitorFinding, TurnEvent } from "./events.ts";
import { formatObservation, type ObservationStyle } from "./format.ts";
import type { GameAction, GameObservation, SpygameBridge } from "./protocol.ts";

export type PlayerSurface = "headless" | "vision-semantic" | "vision-raw";

const EXPECTATION_FIELD = {
  type: "string",
  description: "Optional brief note on what you expect this action to do (helps surface UX/rule surprises).",
} as const;

export const PLAY_CARD_TOOL: Anthropic.Tool = {
  name: "play_card",
  description: "Play a card from your hand by its numeric uid (spends its energy cost and applies its play row).",
  input_schema: {
    type: "object",
    properties: {
      uid: { type: "number", description: "Numeric card uid from your current hand." },
      expectation: EXPECTATION_FIELD,
    },
    required: ["uid"],
    additionalProperties: false,
  },
};

export const DISCARD_CARD_TOOL: Anthropic.Tool = {
  name: "discard_card",
  description: "Discard a card from your hand by its numeric uid (places its queue row onto the end-turn queue).",
  input_schema: {
    type: "object",
    properties: {
      uid: { type: "number", description: "Numeric card uid from your current hand." },
      expectation: EXPECTATION_FIELD,
    },
    required: ["uid"],
    additionalProperties: false,
  },
};

export const END_TURN_TOOL: Anthropic.Tool = {
  name: "end_turn",
  description: "End your current fight turn (pops the end-turn queue and draws the next hand).",
  input_schema: {
    type: "object",
    properties: {
      expectation: EXPECTATION_FIELD,
    },
    additionalProperties: false,
  },
};

export const PICK_NODE_TOOL: Anthropic.Tool = {
  name: "pick_node",
  description: "On the map screen, enter an available node by its numeric node_id.",
  input_schema: {
    type: "object",
    properties: {
      node_id: { type: "number", description: "Numeric node_id from the available map moves." },
      expectation: EXPECTATION_FIELD,
    },
    required: ["node_id"],
    additionalProperties: false,
  },
};

export const PICK_OPTION_TOOL: Anthropic.Tool = {
  name: "pick_option",
  description: "Choose a button/option on a non-fight screen (reward, rest, mystery, relic).",
  input_schema: {
    type: "object",
    properties: {
      option_id: { type: "string", description: "Option id from the current screen options." },
      index: { type: "number", description: "Optional 1-based index when picking among multiple cards/choices." },
      expectation: EXPECTATION_FIELD,
    },
    required: ["option_id"],
    additionalProperties: false,
  },
};

export const OBSERVE_SCREEN_TOOL: Anthropic.Tool = {
  name: "observe_screen",
  description: "Re-observe the current screen (captures a fresh screenshot on rendered surfaces).",
  input_schema: {
    type: "object",
    properties: {},
    additionalProperties: false,
  },
};

export const REPORT_SURPRISE_TOOL: Anthropic.Tool = {
  name: "report_surprise",
  description:
    "Record a moment when the game did something unexpected, a rule or UI element was unclear, or you suspect a bug.",
  input_schema: {
    type: "object",
    properties: {
      note: { type: "string", description: "What you expected vs. what happened or felt unclear." },
    },
    required: ["note"],
    additionalProperties: false,
  },
};

export const CLICK_TOOL: Anthropic.Tool = {
  name: "click",
  description: "Click the mouse at window pixel coordinates (x, y) — top-left is (0, 0).",
  input_schema: {
    type: "object",
    properties: {
      x: { type: "number", description: "Horizontal pixel coordinate." },
      y: { type: "number", description: "Vertical pixel coordinate." },
      button: { type: "number", description: "Mouse button (1=left, 2=right). Default 1." },
      expectation: EXPECTATION_FIELD,
    },
    required: ["x", "y"],
    additionalProperties: false,
  },
};

export const DRAG_TOOL: Anthropic.Tool = {
  name: "drag",
  description: "Press and drag the mouse smoothly from (x1, y1) to (x2, y2) in window pixel coordinates, then release.",
  input_schema: {
    type: "object",
    properties: {
      x1: { type: "number" },
      y1: { type: "number" },
      x2: { type: "number" },
      y2: { type: "number" },
      expectation: EXPECTATION_FIELD,
    },
    required: ["x1", "y1", "x2", "y2"],
    additionalProperties: false,
  },
};

export const PRESS_KEY_TOOL: Anthropic.Tool = {
  name: "press_key",
  description: "Press and release a keyboard key (e.g. 'escape', 'space', 'return').",
  input_schema: {
    type: "object",
    properties: {
      key: { type: "string" },
      expectation: EXPECTATION_FIELD,
    },
    required: ["key"],
    additionalProperties: false,
  },
};

export const WAIT_FRAMES_TOOL: Anthropic.Tool = {
  name: "wait_frames",
  description: "Wait a short number of frames for animations to finish.",
  input_schema: {
    type: "object",
    properties: {
      frames: { type: "number", description: "Frames to wait (default 30)." },
    },
    additionalProperties: false,
  },
};

export const HEADLESS_TOOLS: Anthropic.Tool[] = [
  PLAY_CARD_TOOL,
  DISCARD_CARD_TOOL,
  END_TURN_TOOL,
  PICK_NODE_TOOL,
  PICK_OPTION_TOOL,
  REPORT_SURPRISE_TOOL,
];

export const VISION_SEMANTIC_TOOLS: Anthropic.Tool[] = [
  PLAY_CARD_TOOL,
  DISCARD_CARD_TOOL,
  END_TURN_TOOL,
  PICK_NODE_TOOL,
  PICK_OPTION_TOOL,
  OBSERVE_SCREEN_TOOL,
  REPORT_SURPRISE_TOOL,
];

export const VISION_RAW_TOOLS: Anthropic.Tool[] = [
  CLICK_TOOL,
  DRAG_TOOL,
  PRESS_KEY_TOOL,
  WAIT_FRAMES_TOOL,
  OBSERVE_SCREEN_TOOL,
  REPORT_SURPRISE_TOOL,
];

export function toolsForSurface(surface: PlayerSurface): Anthropic.Tool[] {
  if (surface === "headless") return HEADLESS_TOOLS;
  if (surface === "vision-semantic") return VISION_SEMANTIC_TOOLS;
  return VISION_RAW_TOOLS;
}

export type SessionOptions = {
  bridge: SpygameBridge;
  surface: PlayerSurface;
  style?: ObservationStyle;
  /** Directory where Surface B/C PNG screenshots are written. */
  screenshotDir?: string;
  /** Optional JSONL path where every TurnEvent is appended in real time. */
  eventLogPath?: string;
  /** Real-time read-only monitors invoked after every TurnEvent. */
  monitors?: Monitor[];
  /** Include compact HUD text alongside screenshots on Surface B (default true). */
  visionHudText?: boolean;
  /** Capture a full EngineSnapshot on every action for omniscient monitors (default true). */
  captureSnapshots?: boolean;
};

export type PlayerViewContent = string | Array<Anthropic.TextBlockParam | Anthropic.ImageBlockParam>;

export type SpygameSession = {
  readonly surface: PlayerSurface;
  readonly events: TurnEvent[];
  readonly findings: MonitorFinding[];
  halted: boolean;
  haltReason: string | null;
  lastState: GameObservation | null;
  /** Format an observation as player-facing content blocks (text or image+text). */
  formatPlayerView(obs: GameObservation): PlayerViewContent;
  /** Capture initial observation (with screenshot on Surfaces B/C). */
  observeInitial(): Promise<{ obs: GameObservation; view: PlayerViewContent }>;
  /** Execute one player tool call asynchronously, emit TurnEvent, and run monitors. */
  execute(call: Anthropic.ToolUseBlock, playerThinking?: string): Promise<ToolOutput>;
};

function imageBlockFromFile(path: string): Anthropic.ImageBlockParam | null {
  if (!existsSync(path)) return null;
  const data = readFileSync(path).toString("base64");
  return {
    type: "image",
    source: { type: "base64", media_type: "image/png", data },
  };
}

export function createSpygameSession(opts: SessionOptions): SpygameSession {
  const style = opts.style ?? "compact";
  const monitors = opts.monitors ?? [];
  const visionHudText = opts.visionHudText ?? true;
  const captureSnapshots = opts.captureSnapshots ?? true;
  const needsShots = opts.surface !== "headless";

  let seq = 0;
  let shotSeq = 0;
  const events: TurnEvent[] = [];
  const findings: MonitorFinding[] = [];

  if (needsShots && opts.screenshotDir) {
    mkdirSync(opts.screenshotDir, { recursive: true });
  }

  function nextShotPath(tag: string): string | undefined {
    if (!needsShots || !opts.screenshotDir) return undefined;
    shotSeq += 1;
    return resolve(opts.screenshotDir, `shot-${String(shotSeq).padStart(4, "0")}-${tag}.png`);
  }

  function formatPlayerView(obs: GameObservation): PlayerViewContent {
    if (opts.surface === "headless") {
      return formatObservation(obs, style);
    }
    const blocks: Array<Anthropic.TextBlockParam | Anthropic.ImageBlockParam> = [];
    if (obs.screenshot) {
      const img = imageBlockFromFile(obs.screenshot);
      if (img) blocks.push(img);
    }
    if (opts.surface === "vision-raw") {
      const win = obs.window ? `${obs.window.width}x${obs.window.height}px` : "unknown size";
      const status = obs.run_result ? ` | run_result=${obs.run_result}` : "";
      blocks.push({ type: "text", text: `Rendered screen (${win}${status}). Act using click/drag/press_key.` });
    } else {
      const text = visionHudText
        ? formatObservation(obs, style)
        : `Screen=${obs.screen}${obs.run_result ? ` run_result=${obs.run_result}` : ""}`;
      blocks.push({ type: "text", text });
    }
    return blocks;
  }

  const session: SpygameSession = {
    surface: opts.surface,
    events,
    findings,
    halted: false,
    haltReason: null,
    lastState: null,
    formatPlayerView,

    async observeInitial() {
      const shot = nextShotPath("init");
      const res = await opts.bridge.observe(shot ? { screenshot: shot } : undefined);
      if (!res.ok) throw new Error(`Initial observe failed: ${res.error}`);
      session.lastState = res.state;
      return { obs: res.state, view: formatPlayerView(res.state) };
    },

    async execute(call: Anthropic.ToolUseBlock, playerThinking?: string): Promise<ToolOutput> {
      const input = (call.input ?? {}) as Record<string, unknown>;
      const preState = session.lastState ?? (await session.observeInitial()).obs;
      const expectation = typeof input.expectation === "string" ? input.expectation : undefined;

      // Special non-mutating player tools: observe_screen & report_surprise
      if (call.name === "observe_screen") {
        const shot = nextShotPath("observe");
        const res = await opts.bridge.observe(shot ? { screenshot: shot } : undefined);
        if (!res.ok) throw new Error(res.error);
        session.lastState = res.state;
        return formatPlayerView(res.state);
      }

      if (call.name === "report_surprise") {
        const note = String(input.note ?? "").trim();
        seq += 1;
        const snapRes = captureSnapshots ? await opts.bridge.snapshot() : null;
        const event: TurnEvent = {
          seq,
          ts: new Date().toISOString(),
          seed: preState.seed,
          surface: opts.bridge.surface,
          turn: preState.fight?.turn ?? 0,
          player_surprise: note,
          player_thinking: playerThinking,
          action: { kind: "wait", frames: 0 },
          ok: true,
          pre_state: preState,
          post_state: preState,
          screenshot_before: preState.screenshot ?? null,
          screenshot_after: preState.screenshot ?? null,
          snapshot: snapRes && snapRes.ok ? snapRes.snapshot : undefined,
        };
        await emitAndMonitor(event);
        return `Recorded surprise note (#${seq}). Continue playing.`;
      }

      const action = toolCallToAction(call.name, input);
      const actRes = await opts.bridge.act(action);

      let postState = actRes.ok ? actRes.state : (actRes.state ?? preState);
      if (needsShots) {
        const shot = nextShotPath(action.kind);
        const obsRes = await opts.bridge.observe(shot ? { screenshot: shot } : undefined);
        if (obsRes.ok) postState = obsRes.state;
      }
      session.lastState = postState;

      const snapRes = captureSnapshots ? await opts.bridge.snapshot() : null;
      seq += 1;
      const event: TurnEvent = {
        seq,
        ts: new Date().toISOString(),
        seed: postState.seed,
        surface: opts.bridge.surface,
        turn: preState.fight?.turn ?? postState.fight?.turn ?? 0,
        player_intent: expectation,
        player_thinking: playerThinking,
        action,
        ok: actRes.ok,
        error: actRes.ok ? undefined : actRes.error,
        result: actRes.ok ? actRes.result : undefined,
        pre_state: preState,
        post_state: postState,
        screenshot_before: preState.screenshot ?? null,
        screenshot_after: postState.screenshot ?? null,
        snapshot: snapRes && snapRes.ok ? snapRes.snapshot : undefined,
      };

      await emitAndMonitor(event);

      if (!actRes.ok) {
        throw new Error(`Action ${call.name} failed: ${actRes.error}`);
      }
      return formatPlayerView(postState);
    },
  };

  async function emitAndMonitor(event: TurnEvent): Promise<void> {
    events.push(event);
    if (opts.eventLogPath) {
      appendJsonl(opts.eventLogPath, event);
    }
    for (const monitor of monitors) {
      const found = await monitor.onEvent(event);
      for (const f of found) {
        findings.push(f);
        if (f.halt && !session.halted) {
          session.halted = true;
          session.haltReason = `${monitor.name}: ${f.summary}`;
        }
      }
    }
  }

  return session;
}

function toolCallToAction(name: string, input: Record<string, unknown>): GameAction {
  switch (name) {
    case "play_card":
      return { kind: "play", uid: Number(input.uid) };
    case "discard_card":
      return { kind: "discard", uid: Number(input.uid) };
    case "end_turn":
      return { kind: "end_turn" };
    case "pick_node":
      return { kind: "pick_node", node_id: Number(input.node_id) };
    case "pick_option":
      return {
        kind: "pick_option",
        option_id: String(input.option_id),
        index: typeof input.index === "number" ? input.index : undefined,
      };
    case "click":
      return {
        kind: "click",
        x: Number(input.x),
        y: Number(input.y),
        button: typeof input.button === "number" ? input.button : undefined,
      };
    case "drag":
      return {
        kind: "drag",
        x1: Number(input.x1),
        y1: Number(input.y1),
        x2: Number(input.x2),
        y2: Number(input.y2),
      };
    case "press_key":
      return { kind: "key", key: String(input.key) };
    case "wait_frames":
      return { kind: "wait", frames: typeof input.frames === "number" ? input.frames : 30 };
    default:
      throw new Error(`Unknown spygame tool: ${name}`);
  }
}
