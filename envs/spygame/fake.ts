// Deterministic offline fake bridge for `envs/spygame/` unit tests.
//
// Models a tiny playable fight (hand, energy, progress/threat pools, hack/SR
// trackers, end-turn queue) with zero subprocesses or API calls.
import type {
  BridgeResponse,
  EngineSnapshot,
  GameAction,
  GameObservation,
  HandCardView,
  KeyframeCapture,
  KeyframeCaptureOptions,
  SpygameBridge,
  StartOptions,
} from "./protocol.ts";

export type FakeBridgeOptions = {
  /** Override the initial hand for deterministic test fixtures. */
  initialHand?: HandCardView[];
  /** Starting energy per turn (default 3). */
  energyPerTurn?: number;
  /** Progress pool max (default 2). */
  progressMax?: number;
  /** Hack tracker max to win (default 2). */
  hackMax?: number;
  /** Security tracker max to lose (default 3). */
  securityMax?: number;
  /** Optional synthetic keyframe generator for offline animation-visibility tests. */
  syntheticKeyframes?: (action: GameAction, capture: KeyframeCaptureOptions, frame: number) => KeyframeCapture[];
};

function defaultHand(): HandCardView[] {
  return [
    {
      uid: 101,
      id: "push_1",
      affordable: true,
      top_energy: 1,
      bottom_energy: 0,
      play: [{ type: "progress", value: 1 }],
      queue: [{ type: "threat", value: 1 }],
    },
    {
      uid: 102,
      id: "push_2",
      affordable: true,
      top_energy: 1,
      bottom_energy: 0,
      play: [{ type: "progress", value: 2 }],
      queue: [{ type: "threat", value: 1 }],
    },
    {
      uid: 103,
      id: "bait_1",
      affordable: true,
      top_energy: 2,
      bottom_energy: 0,
      play: [{ type: "threat", value: 1 }],
      queue: [{ type: "progress", value: 1 }],
    },
  ];
}

export class FakeSpygameBridge implements SpygameBridge {
  readonly surface = "fake" as const;
  private nextId = 1;
  private seed = 1;
  private frame = 0;
  private screen = "menu";
  private runResult: string | null = null;
  private turn = 0;
  private energy = 0;
  private energyPerTurn: number;
  private progressPool = 0;
  private progressMax: number;
  private threatPool = 0;
  private threatMax = 2;
  private hackCount = 0;
  private hackMax: number;
  private securityCount = 0;
  private securityMax: number;
  private queue: Array<{ type: string; value: number }> = [];
  private hand: HandCardView[] = [];
  private templateHand: HandCardView[];
  private script: string[] = [];
  private closed = false;
  private syntheticKeyframes?: FakeBridgeOptions["syntheticKeyframes"];

  constructor(opts: FakeBridgeOptions = {}) {
    this.energyPerTurn = opts.energyPerTurn ?? 3;
    this.progressMax = opts.progressMax ?? 2;
    this.hackMax = opts.hackMax ?? 2;
    this.securityMax = opts.securityMax ?? 3;
    this.templateHand = opts.initialHand ? opts.initialHand.map(cloneCard) : defaultHand();
    this.syntheticKeyframes = opts.syntheticKeyframes;
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("FakeSpygameBridge is closed");
  }

  private refreshAffordability(): void {
    for (const c of this.hand) {
      c.affordable = c.top_energy <= this.energy;
    }
  }

  private applyTokens(tokens: Array<{ type: string; value: number }>): void {
    for (const t of tokens) {
      if (t.type === "progress") {
        this.progressPool += t.value;
        while (this.progressPool >= this.progressMax) {
          this.progressPool -= this.progressMax;
          this.hackCount += 1;
        }
      } else if (t.type === "threat") {
        this.threatPool += t.value;
        while (this.threatPool >= this.threatMax) {
          this.threatPool -= this.threatMax;
          this.securityCount += 1;
        }
      }
    }
    if (this.hackCount >= this.hackMax) {
      this.screen = "reward";
      this.runResult = null;
    } else if (this.securityCount >= this.securityMax) {
      this.screen = "gameover";
      this.runResult = "loss";
    }
  }

  private observation(screenshot?: string): GameObservation {
    this.refreshAffordability();
    return {
      surface: "fake",
      screen: this.screen,
      run_result: this.runResult,
      seed: this.seed,
      frame: this.frame,
      quiet: true,
      fight:
        this.screen === "fight"
          ? {
              turn: this.turn,
              energy: this.energy,
              security_response: this.securityCount,
              progress_pool: { count: this.progressPool, max: this.progressMax },
              threat_pool: { count: this.threatPool, max: this.threatMax },
              hack: { count: this.hackCount, max: this.hackMax },
              security: { count: this.securityCount, max: this.securityMax },
              queue_depth: this.queue.length,
              hand: this.hand.map(cloneCard),
            }
          : null,
      map:
        this.screen === "map"
          ? {
              nodes: [{ id: 1, row: 1, col: 1, kind: "fight", is_fight: true }],
              relics: 1,
              deck_size: this.templateHand.length,
              security_response: this.securityCount,
            }
          : null,
      options:
        this.screen === "reward"
          ? [
              { id: "card", label: "Claim Card" },
              { id: "continue", label: "Continue" },
            ]
          : [],
      screenshot: screenshot ?? null,
    };
  }

  private makeSnapshot(): EngineSnapshot {
    return {
      frame: this.frame,
      turn: this.screen === "fight" ? this.turn : null,
      state: this.screen,
      queues: "empty",
      timeline: [],
      oracle_finding: null,
      script: [...this.script],
    };
  }

  async start(opts: StartOptions): Promise<BridgeResponse> {
    this.assertOpen();
    const id = this.nextId++;
    this.seed = opts.seed;
    this.frame = 10;
    this.runResult = null;
    this.progressPool = 0;
    this.threatPool = 0;
    this.hackCount = 0;
    this.securityCount = 0;
    this.queue = [];
    this.script = [`seed ${opts.seed}`];

    if ((opts.mode ?? "fight") === "fresh") {
      this.screen = "cold_open";
      this.turn = 0;
      this.energy = 0;
      this.hand = [];
      this.script.push("state cold_open");
    } else if ((opts.mode ?? "fight") === "run") {
      this.screen = "map";
      this.turn = 0;
      this.energy = 0;
      this.hand = [];
    } else {
      this.screen = "fight";
      this.turn = 1;
      this.energy = this.energyPerTurn;
      this.hand = this.templateHand.map(cloneCard);
      this.script.push(`map enter ${opts.row ?? 1} ${opts.kind ?? "fight"}`);
    }
    return { id, ok: true, state: this.observation() };
  }

  async observe(opts?: { screenshot?: string }): Promise<BridgeResponse> {
    this.assertOpen();
    const id = this.nextId++;
    return { id, ok: true, state: this.observation(opts?.screenshot) };
  }

  async act(action: GameAction, opts?: { capture?: KeyframeCaptureOptions }): Promise<BridgeResponse> {
    this.assertOpen();
    const id = this.nextId++;
    this.frame += 10;
    const keyframes =
      opts?.capture && this.syntheticKeyframes
        ? this.syntheticKeyframes(action, opts.capture, this.frame)
        : undefined;

    if (action.kind === "wait") {
      this.frame += action.frames ?? 1;
      return {
        id,
        ok: true,
        state: this.observation(),
        result: { dispatched: true, settled: true, message: "waited", keyframes },
      };
    }

    if ((action.kind === "click" || action.kind === "key") && this.screen === "cold_open") {
      this.screen = "fight";
      this.turn = 1;
      this.energy = this.energyPerTurn;
      this.hand = this.templateHand.map(cloneCard);
      this.script.push(action.kind === "click" ? `click ${action.x} ${action.y}` : `key ${action.key}`);
      return {
        id,
        ok: true,
        state: this.observation(),
        result: { dispatched: true, settled: true, message: "advanced cold_open -> tutorial fight", keyframes },
      };
    }

    if (action.kind === "click" || action.kind === "drag" || action.kind === "key") {
      this.script.push(
        action.kind === "click"
          ? `click ${action.x} ${action.y}`
          : action.kind === "drag"
            ? `drag ${action.x1} ${action.y1} ${action.x2} ${action.y2}`
            : `key ${action.key}`,
      );
      return {
        id,
        ok: true,
        state: this.observation(),
        result: { dispatched: true, settled: true, message: action.kind, keyframes },
      };
    }

    if (action.kind === "pick_node") {
      if (this.screen !== "map") {
        return { id, ok: false, error: `Cannot pick_node on screen '${this.screen}'`, state: this.observation() };
      }
      this.screen = "fight";
      this.turn = 1;
      this.energy = this.energyPerTurn;
      this.hand = this.templateHand.map(cloneCard);
      this.script.push(`map click ${action.node_id}`);
      return {
        id,
        ok: true,
        state: this.observation(),
        result: { dispatched: true, settled: true, command: `map click ${action.node_id}` },
      };
    }

    if (action.kind === "pick_option") {
      if (this.screen === "reward" && action.option_id === "continue") {
        this.screen = "map";
        this.script.push("reward continue");
        return {
          id,
          ok: true,
          state: this.observation(),
          result: { dispatched: true, settled: true, command: "reward continue" },
        };
      }
      return {
        id,
        ok: false,
        error: `Unsupported option '${action.option_id}' on screen '${this.screen}'`,
        state: this.observation(),
      };
    }

    if (action.kind === "play" || action.kind === "discard") {
      if (this.screen !== "fight") {
        return { id, ok: false, error: `Cannot ${action.kind} on screen '${this.screen}'`, state: this.observation() };
      }
      const idx = this.hand.findIndex((c) => c.uid === action.uid);
      if (idx === -1) {
        return { id, ok: false, error: `Card uid ${action.uid} not found in hand`, state: this.observation() };
      }
      const card = this.hand[idx]!;
      if (action.kind === "play") {
        if (card.top_energy > this.energy) {
          return {
            id,
            ok: false,
            error: `Card ${card.id} (uid ${card.uid}) costs ${card.top_energy} energy, only ${this.energy} left`,
            state: this.observation(),
          };
        }
        this.energy -= card.top_energy;
        this.hand.splice(idx, 1);
        this.applyTokens(card.play);
      } else {
        this.hand.splice(idx, 1);
        for (const t of card.queue) this.queue.push({ ...t });
      }
      const command = `hand ${card.uid} ${action.kind}`;
      this.script.push(command);
      return {
        id,
        ok: true,
        state: this.observation(),
        result: { dispatched: true, settled: true, command },
      };
    }

    if (action.kind === "end_turn") {
      if (this.screen !== "fight") {
        return { id, ok: false, error: `Cannot end_turn on screen '${this.screen}'`, state: this.observation() };
      }
      const popped = this.queue.shift();
      if (popped) this.applyTokens([popped]);
      if (this.screen === "fight") {
        this.turn += 1;
        this.energy = this.energyPerTurn;
        this.hand = this.templateHand.map(cloneCard);
      }
      this.script.push("end_turn");
      return {
        id,
        ok: true,
        state: this.observation(),
        result: { dispatched: true, settled: true, command: "end_turn" },
      };
    }

    return {
      id,
      ok: false,
      error: `Action kind '${action.kind}' is not implemented in FakeSpygameBridge`,
      state: this.observation(),
    };
  }

  async snapshot(): Promise<BridgeResponse> {
    this.assertOpen();
    const id = this.nextId++;
    return { id, ok: true, state: this.observation(), snapshot: this.makeSnapshot() };
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

function cloneCard(c: HandCardView): HandCardView {
  return {
    ...c,
    play: c.play.map((t) => ({ ...t })),
    queue: c.queue.map((t) => ({ ...t })),
  };
}
