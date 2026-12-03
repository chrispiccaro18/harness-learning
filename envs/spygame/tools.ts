// The tools onto PATH//HACK, for its three surfaces:
// - Surface A (`headless`): structured player-visible text + semantic actions
// - Surface B (`vision-semantic`): rendered PNG screenshots + semantic actions
// - Surface C (`vision-raw`): rendered PNG screenshots + raw pointer/key input
//
// What the model can call on each surface, and the game action each call
// becomes. The session that runs the calls against a bridge is `session.ts`.
// This is the env's one file with SDK types (W5), so the session's few
// content-block types are named here too.
import type Anthropic from "@anthropic-ai/sdk";
import type { GameAction } from "./protocol.ts";

export type PlayerSurface = "headless" | "vision-semantic" | "vision-raw";
export type AnimationVisibility = "baseline" | "keyframes" | "what-happened" | "motion-cue";
export type WhatHappenedMode = "keyframes" | "visual-narration";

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

export const WHAT_HAPPENED_TOOL: Anthropic.Tool = {
  name: "what_happened",
  description:
    "Inspect what visibly animated during your immediately preceding action (returns mid-action keyframes). Call this only when something happened too fast or looked unclear.",
  input_schema: {
    type: "object",
    properties: {
      reason: {
        type: "string",
        description: "Brief note on what looked confusing or animated too fast.",
      },
    },
    required: ["reason"],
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

export function toolsForSurface(
  surface: PlayerSurface,
  visibility: AnimationVisibility = "baseline",
): Anthropic.Tool[] {
  if (surface === "headless") return HEADLESS_TOOLS;
  const base = surface === "vision-semantic" ? VISION_SEMANTIC_TOOLS : VISION_RAW_TOOLS;
  if (visibility === "what-happened") {
    return [...base, WHAT_HAPPENED_TOOL];
  }
  return base;
}

/** A tool call from the model, as the session executor receives it. */
export type ToolCall = Anthropic.ToolUseBlock;
/** The content blocks the session puts in front of the player. */
export type TextBlock = Anthropic.TextBlockParam;
export type ImageBlock = Anthropic.ImageBlockParam;

/** The game action a tool call becomes. Throws for a tool that isn't a game action. */
export function toolCallToAction(name: string, input: Record<string, unknown>): GameAction {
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
