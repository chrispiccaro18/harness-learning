// The session executor for PATH//HACK: runs the player's tool calls (`tools.ts`)
// against a `SpygameBridge`, on any of the three surfaces.
//
// Each executed action emits a `TurnEvent` in real time, runs all attached
// `Monitor`s, and returns either text or `[image, text]` content blocks. On
// rendered surfaces it also captures screenshots and, for the
// animation-visibility arms, mid-action keyframes.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ToolOutput } from "../../kit/anthropic/loop.ts";
import { appendJsonl } from "../../kit/jsonl.ts";
import type { Monitor, MonitorFinding, MotionCueGenerator, TurnEvent } from "./events.ts";
import { formatObservation, type ObservationStyle } from "./format.ts";
import {
  formatKeyframeLabel,
  selectKeyframes,
  stitchKeyframeStrip,
  summarizeDeterministicMotion,
} from "./keyframes.ts";
import type { GameAction, GameObservation, KeyframeCapture, SpygameBridge } from "./protocol.ts";
import {
  type AnimationVisibility,
  type ImageBlock,
  type PlayerSurface,
  type TextBlock,
  type ToolCall,
  toolCallToAction,
  type WhatHappenedMode,
} from "./tools.ts";

export type SessionOptions = {
  bridge: SpygameBridge;
  surface: PlayerSurface;
  /** Animation visibility arm for rendered surfaces (default `"baseline"`). */
  visibility?: AnimationVisibility;
  /** Payload returned by `what_happened` when `visibility === "what-happened"` (default `"keyframes"`). */
  whatHappenedMode?: WhatHappenedMode;
  /** Optional strictly visual motion-cue generator (used for `motion-cue` or `visual-narration`). */
  motionCueGenerator?: MotionCueGenerator;
  /** Optional custom frame offsets for mid-action keyframe capture. */
  keyframeOffsets?: number[];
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

export type PlayerViewContent = string | Array<TextBlock | ImageBlock>;

export type PlayerViewExtras = {
  stripPath?: string | null;
  selectedKeyframes?: KeyframeCapture[];
  motionCue?: string;
};

export type SpygameSession = {
  readonly surface: PlayerSurface;
  readonly visibility: AnimationVisibility;
  readonly events: TurnEvent[];
  readonly findings: MonitorFinding[];
  whatHappenedCalls: number;
  surpriseCalls: number;
  halted: boolean;
  haltReason: string | null;
  lastState: GameObservation | null;
  /** Format an observation as player-facing content blocks (text or image+text). */
  formatPlayerView(obs: GameObservation, extras?: PlayerViewExtras): PlayerViewContent;
  /** Capture initial observation (with screenshot on Surfaces B/C). */
  observeInitial(): Promise<{ obs: GameObservation; view: PlayerViewContent }>;
  /** Execute one player tool call asynchronously, emit TurnEvent, and run monitors. */
  execute(call: ToolCall, playerThinking?: string): Promise<ToolOutput>;
};

function imageBlockFromFile(path: string): ImageBlock | null {
  if (!existsSync(path)) return null;
  const data = readFileSync(path).toString("base64");
  return {
    type: "image",
    source: { type: "base64", media_type: "image/png", data },
  };
}

export function createSpygameSession(opts: SessionOptions): SpygameSession {
  const style = opts.style ?? "compact";
  const visibility: AnimationVisibility = opts.visibility ?? "baseline";
  const whatHappenedMode: WhatHappenedMode = opts.whatHappenedMode ?? "keyframes";
  const monitors = opts.monitors ?? [];
  const visionHudText = opts.visionHudText ?? true;
  const captureSnapshots = opts.captureSnapshots ?? true;
  const needsShots = opts.surface !== "headless";
  const captureKeyframes = needsShots && visibility !== "baseline";

  let seq = 0;
  let shotSeq = 0;
  let actSeq = 0;
  const events: TurnEvent[] = [];
  const findings: MonitorFinding[] = [];
  const keyframeDir = opts.screenshotDir ? resolve(opts.screenshotDir, "frames") : undefined;
  const stripDir = opts.screenshotDir ? resolve(opts.screenshotDir, "strips") : undefined;

  let lastActionMotion: {
    action: GameAction;
    keyframes: KeyframeCapture[];
    stripPath: string | null;
    beforePath: string | null;
    settledPath: string | null;
    event: TurnEvent;
  } | null = null;

  if (needsShots && opts.screenshotDir) {
    mkdirSync(opts.screenshotDir, { recursive: true });
    if (captureKeyframes && keyframeDir && stripDir) {
      mkdirSync(keyframeDir, { recursive: true });
      mkdirSync(stripDir, { recursive: true });
    }
  }

  function nextShotPath(tag: string): string | undefined {
    if (!needsShots || !opts.screenshotDir) return undefined;
    shotSeq += 1;
    return resolve(opts.screenshotDir, `shot-${String(shotSeq).padStart(4, "0")}-${tag}.png`);
  }

  function formatPlayerView(obs: GameObservation, extras?: PlayerViewExtras): PlayerViewContent {
    if (opts.surface === "headless") {
      return formatObservation(obs, style);
    }
    const blocks: Array<TextBlock | ImageBlock> = [];
    let attachedStrip = false;
    let attachedRawCount = 0;
    const labels = (extras?.selectedKeyframes ?? []).map(formatKeyframeLabel).join(", ");

    if (visibility === "keyframes") {
      if (extras?.stripPath) {
        const stripImg = imageBlockFromFile(extras.stripPath);
        if (stripImg) {
          blocks.push(stripImg);
          attachedStrip = true;
        }
      } else if (extras?.selectedKeyframes && extras.selectedKeyframes.length > 0) {
        for (const kf of extras.selectedKeyframes) {
          const kfImg = imageBlockFromFile(kf.path);
          if (kfImg) {
            blocks.push(kfImg);
            attachedRawCount += 1;
          }
        }
      }
    }

    if (obs.screenshot) {
      const img = imageBlockFromFile(obs.screenshot);
      if (img) blocks.push(img);
    }

    if (opts.surface === "vision-raw") {
      const win = obs.window ? `${obs.window.width}x${obs.window.height}px` : "unknown size";
      const status = obs.run_result ? ` | run_result=${obs.run_result}` : "";
      let text: string;
      if (attachedStrip) {
        text = `Image 1: mid-action keyframes (left-to-right: ${labels}). Image 2: settled screen (${win}${status}). Act using click/drag/press_key.`;
      } else if (attachedRawCount > 0) {
        text = `Images 1-${attachedRawCount}: mid-action keyframes (${labels}). Final image: settled screen (${win}${status}). Act using click/drag/press_key.`;
      } else {
        text = `Rendered screen (${win}${status}). Act using click/drag/press_key.`;
      }
      if (extras?.motionCue) {
        text += `\nVisible motion: ${extras.motionCue}`;
      }
      blocks.push({ type: "text", text });
    } else {
      let text = visionHudText
        ? formatObservation(obs, style)
        : `Screen=${obs.screen}${obs.run_result ? ` run_result=${obs.run_result}` : ""}`;
      if (extras?.motionCue) {
        text += `\nVisible motion: ${extras.motionCue}`;
      }
      blocks.push({ type: "text", text });
    }
    return blocks;
  }

  const session: SpygameSession = {
    surface: opts.surface,
    visibility,
    events,
    findings,
    whatHappenedCalls: 0,
    surpriseCalls: 0,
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

    async execute(call: ToolCall, playerThinking?: string): Promise<ToolOutput> {
      const input = (call.input ?? {}) as Record<string, unknown>;
      const preState = session.lastState ?? (await session.observeInitial()).obs;
      const expectation = typeof input.expectation === "string" ? input.expectation : undefined;

      // Special non-mutating player tools: observe_screen, report_surprise, what_happened
      if (call.name === "observe_screen") {
        const shot = nextShotPath("observe");
        const res = await opts.bridge.observe(shot ? { screenshot: shot } : undefined);
        if (!res.ok) throw new Error(res.error);
        session.lastState = res.state;
        return formatPlayerView(res.state);
      }

      if (call.name === "report_surprise") {
        const note = String(input.note ?? "").trim();
        session.surpriseCalls += 1;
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

      if (call.name === "what_happened") {
        const reason = String(input.reason ?? "").trim();
        session.whatHappenedCalls += 1;
        seq += 1;
        const snapRes = captureSnapshots ? await opts.bridge.snapshot() : null;

        let motionCue: string | undefined;
        if (lastActionMotion && whatHappenedMode === "visual-narration") {
          motionCue = opts.motionCueGenerator
            ? await opts.motionCueGenerator.describe({
                action: lastActionMotion.action,
                beforePath: lastActionMotion.beforePath,
                stripPath: lastActionMotion.stripPath,
                settledPath: lastActionMotion.settledPath,
                keyframes: lastActionMotion.keyframes,
                event: lastActionMotion.event,
              })
            : summarizeDeterministicMotion(lastActionMotion.event);
        }

        const event: TurnEvent = {
          seq,
          ts: new Date().toISOString(),
          seed: preState.seed,
          surface: opts.bridge.surface,
          turn: preState.fight?.turn ?? 0,
          what_happened_reason: reason,
          player_thinking: playerThinking,
          action: { kind: "wait", frames: 0 },
          ok: true,
          pre_state: preState,
          post_state: preState,
          screenshot_before: lastActionMotion?.beforePath ?? preState.screenshot ?? null,
          screenshot_after: lastActionMotion?.settledPath ?? preState.screenshot ?? null,
          keyframes: lastActionMotion?.keyframes.map((k) => k.path),
          keyframe_strip: lastActionMotion?.stripPath ?? null,
          motion_cue: motionCue,
          snapshot: snapRes && snapRes.ok ? snapRes.snapshot : undefined,
        };
        await emitAndMonitor(event);

        if (!lastActionMotion) {
          return "No previous action recorded yet.";
        }
        if (whatHappenedMode === "visual-narration" && motionCue) {
          return `Mid-action visual replay (${lastActionMotion.action.kind}): ${motionCue}`;
        }
        const labels = lastActionMotion.keyframes.map(formatKeyframeLabel).join(", ");
        if (lastActionMotion.stripPath) {
          const stripImg = imageBlockFromFile(lastActionMotion.stripPath);
          if (stripImg) {
            return [
              stripImg,
              {
                type: "text",
                text: `Mid-action keyframes for your preceding ${lastActionMotion.action.kind} (left-to-right: ${labels}).`,
              },
            ];
          }
        }
        if (lastActionMotion.keyframes.length > 0) {
          const blocks: Array<TextBlock | ImageBlock> = [];
          for (const kf of lastActionMotion.keyframes) {
            const img = imageBlockFromFile(kf.path);
            if (img) blocks.push(img);
          }
          if (blocks.length > 0) {
            blocks.push({
              type: "text",
              text: `Mid-action keyframes for your preceding ${lastActionMotion.action.kind} (${labels}).`,
            });
            return blocks;
          }
        }
        return `No mid-action visual animation was captured during your preceding ${lastActionMotion.action.kind} — the screen settled immediately.`;
      }

      const action = toolCallToAction(call.name, input);
      actSeq += 1;
      const captureOpts =
        captureKeyframes && keyframeDir && action.kind !== "wait"
          ? {
              dir: keyframeDir,
              prefix: `act-${String(actSeq).padStart(4, "0")}-${action.kind}`,
              offsets: opts.keyframeOffsets,
              preRelease: true,
            }
          : undefined;
      const actRes = await opts.bridge.act(action, captureOpts ? { capture: captureOpts } : undefined);

      let postState = actRes.ok ? actRes.state : (actRes.state ?? preState);
      if (needsShots) {
        const shot = nextShotPath(action.kind);
        const obsRes = await opts.bridge.observe(shot ? { screenshot: shot } : undefined);
        if (obsRes.ok) postState = obsRes.state;
      }
      session.lastState = postState;

      const rawKeyframes = actRes.ok ? (actRes.result?.keyframes ?? []) : [];
      const selectedKeyframes =
        captureKeyframes && rawKeyframes.length > 0
          ? selectKeyframes(rawKeyframes, {
              maxFrames: 3,
              settledPath: postState.screenshot ?? null,
              beforePath: preState.screenshot ?? null,
            })
          : [];
      const stripPath =
        selectedKeyframes.length > 0 && stripDir
          ? stitchKeyframeStrip(
              selectedKeyframes,
              resolve(stripDir, `strip-${String(actSeq).padStart(4, "0")}-${action.kind}.png`),
            )
          : null;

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
        keyframes: selectedKeyframes.length > 0 ? selectedKeyframes.map((k) => k.path) : undefined,
        keyframe_strip: stripPath,
        snapshot: snapRes && snapRes.ok ? snapRes.snapshot : undefined,
      };

      let motionCue: string | undefined;
      if (actRes.ok && visibility === "motion-cue" && action.kind !== "wait") {
        motionCue = opts.motionCueGenerator
          ? await opts.motionCueGenerator.describe({
              action,
              beforePath: preState.screenshot ?? null,
              stripPath,
              settledPath: postState.screenshot ?? null,
              keyframes: selectedKeyframes,
              event,
            })
          : summarizeDeterministicMotion(event);
        event.motion_cue = motionCue;
      }

      if (actRes.ok && action.kind !== "wait") {
        lastActionMotion = {
          action,
          keyframes: selectedKeyframes,
          stripPath,
          beforePath: preState.screenshot ?? null,
          settledPath: postState.screenshot ?? null,
          event,
        };
      }

      await emitAndMonitor(event);

      if (!actRes.ok) {
        throw new Error(`Action ${call.name} failed: ${actRes.error}`);
      }
      return formatPlayerView(postState, {
        stripPath,
        selectedKeyframes,
        motionCue,
      });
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
