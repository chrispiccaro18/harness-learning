import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { deflateSync } from "node:zlib";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import type { TurnEvent } from "../../envs/spygame/events.ts";
import { FakeSpygameBridge } from "../../envs/spygame/fake.ts";
import type { GameObservation } from "../../envs/spygame/protocol.ts";
import {
  aggregateByArm,
  detectAutoKeyframeTrigger,
  estimatePngBlockTokens,
  runKeyframesFight,
} from "./compare-keyframes.ts";
import { RECORD_MONITOR_VERDICT_TOOL } from "./monitor.ts";

function makeTinyPng(width: number, height: number, fillByte: number): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  function crc32(buf: Uint8Array): number {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      c ^= buf[i]!;
      for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    return (c ^ 0xffffffff) >>> 0;
  }
  function chunk(type: string, data: Buffer): Buffer {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 4, "ascii");
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2; // RGB
  const stride = width * 3;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    raw.fill(fillByte, y * (stride + 1) + 1, (y + 1) * (stride + 1));
  }
  return Buffer.concat([sig, chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

function makeFightObs(overrides?: Partial<NonNullable<GameObservation["fight"]>>): GameObservation {
  return {
    surface: "love",
    seed: 42,
    frame: 100,
    quiet: true,
    screen: "fight",
    run_result: null,
    map: null,
    options: [],
    window: { width: 1280, height: 800 },
    fight: {
      turn: 1,
      energy: 3,
      security_response: 0,
      queue_depth: 0,
      hand: [
        { uid: 101, id: "bait_1", top_energy: 0, bottom_energy: 0, play: [], queue: [], affordable: true },
        { uid: 102, id: "probe_1", top_energy: 1, bottom_energy: 0, play: [], queue: [], affordable: true },
      ],
      progress_pool: { count: 0, max: 4 },
      threat_pool: { count: 0, max: 4 },
      hack: { count: 0, max: 3 },
      security: { count: 0, max: 3 },
      ...overrides,
    },
  };
}

function makeEvent(overrides: Partial<TurnEvent>): TurnEvent {
  const baseObs = makeFightObs();
  return {
    seq: 1,
    ts: "2026-12-10T00:00:00.000Z",
    seed: 42,
    surface: "love",
    turn: 1,
    action: { kind: "drag", x1: 400, y1: 700, x2: 640, y2: 400 },
    ok: true,
    pre_state: baseObs,
    post_state: baseObs,
    ...overrides,
  };
}

function monitorVerdict(anomaly: boolean, category: "ux_mismatch" | "observation" = "observation", summary = "clean") {
  return reply({
    calls: [
      {
        name: RECORD_MONITOR_VERDICT_TOOL.name,
        input: {
          anomaly,
          category,
          severity: anomaly ? "warn" : "info",
          summary,
          detail: "offline test",
          halt: false,
        },
      },
    ],
  });
}

describe("q-026 compare-keyframes (offline scripted models, 0 API calls)", () => {
  it("detectAutoKeyframeTrigger fires on no-op drag, refusal bounce, and unexpected diffs, not normal plays", () => {
    // 1. No-op drag (identical pre/post fight state) -> triggers
    assert.equal(detectAutoKeyframeTrigger(makeEvent({})), "noop_drag");

    // 2. Normal clean card play (hand shrinks by 1, energy drops, progress increases) -> null
    const afterPlay = makeFightObs({
      energy: 2,
      hand: [{ uid: 101, id: "bait_1", top_energy: 0, bottom_energy: 0, play: [], queue: [], affordable: true }],
      progress_pool: { count: 2, max: 4 },
    });
    assert.equal(detectAutoKeyframeTrigger(makeEvent({ post_state: afterPlay })), null);

    // 3. Normal end-turn click -> null
    const afterTurn = makeFightObs({ turn: 2 });
    assert.equal(
      detectAutoKeyframeTrigger(makeEvent({ action: { kind: "click", x: 1150, y: 700 }, post_state: afterTurn })),
      null,
    );

    // 4. Engine refusal bounce -> triggers
    assert.equal(
      detectAutoKeyframeTrigger(
        makeEvent({
          post_state: afterPlay,
          snapshot: {
            state: "fight",
            frame: 100,
            turn: 1,
            queues: "",
            oracle_finding: null,
            timeline: ["present_refusal_bounce uid=102"],
            script: [],
          },
        }),
      ),
      "refusal_bounce",
    );

    // 5. Unexpected security spike during drag -> triggers
    const secSpike = makeFightObs({ security_response: 1, security: { count: 1, max: 3 } });
    assert.equal(detectAutoKeyframeTrigger(makeEvent({ post_state: secSpike })), "unexpected_security_spike");

    // 6. Unexpected turn advance during drag -> triggers
    assert.equal(detectAutoKeyframeTrigger(makeEvent({ post_state: afterTurn })), "unexpected_turn_advance_on_drag");

    // 7. Bridge error -> triggers
    assert.equal(detectAutoKeyframeTrigger(makeEvent({ ok: false, error: "bad coords" })), "bridge_error");
  });

  it("estimatePngBlockTokens reads IHDR dimensions accurately", () => {
    const png1280 = makeTinyPng(1280, 800, 0x22);
    const tokens = estimatePngBlockTokens({
      type: "image",
      source: { type: "base64", media_type: "image/png", data: png1280.toString("base64") },
    });
    assert.equal(tokens, Math.ceil((1280 * 800) / 750));
  });

  it("auto-triggered-keyframes attaches strip only on no-op drag while always-keyframes attaches on every animated step", async () => {
    const dir = mkdtempSync(join(tmpdir(), "q026-test-"));
    try {
      const makeBridgeWithShots = () => {
        const inner = new FakeSpygameBridge({ energyPerTurn: 3, progressMax: 2, hackMax: 2 });
        let shotIdx = 0;
        return {
          surface: "love" as const,
          start: (opts: Parameters<FakeSpygameBridge["start"]>[0]) => inner.start(opts),
          snapshot: () => inner.snapshot(),
          close: () => inner.close(),
          async observe(opts?: { screenshot?: string }) {
            const res = await inner.observe(opts);
            if (res.ok && opts?.screenshot) {
              shotIdx += 1;
              writeFileSync(opts.screenshot, makeTinyPng(64, 40, (shotIdx * 37) & 0xff));
              return { ...res, state: { ...res.state, screenshot: opts.screenshot } };
            }
            return res;
          },
          async act(action: Parameters<FakeSpygameBridge["act"]>[0], opts?: Parameters<FakeSpygameBridge["act"]>[1]) {
            // Treat a click at x=1150 as an actual end_turn so state changes cleanly, while drag stays a no-op!
            const mapped = action.kind === "click" && action.x === 1150 ? ({ kind: "end_turn" } as const) : action;
            const res = await inner.act(mapped, opts);
            if (res.ok && opts?.capture) {
              const kfPath = join(opts.capture.dir, `${opts.capture.prefix}-f06.png`);
              writeFileSync(kfPath, makeTinyPng(64, 40, 0xaa));
              return {
                ...res,
                result: {
                  ...res.result,
                  dispatched: res.result?.dispatched ?? true,
                  settled: res.result?.settled ?? true,
                  keyframes: [{ label: "frame_6", offset: 6, frame: 6, path: kfPath }],
                },
              };
            }
            return res;
          },
        };
      };

      const script = () =>
        scripted([
          // Step 1: clean state-changing click (end_turn) -> NOT triggered on auto, attached on always
          reply({ calls: [{ name: "click", input: { x: 1150, y: 700, expectation: "end turn" } }] }),
          // Step 2: no-op drag -> TRIGGERED on auto, attached on always
          reply({ calls: [{ name: "drag", input: { x1: 400, y1: 700, x2: 640, y2: 510, expectation: "play card" } }] }),
          // Step 3: surprise report + stop
          reply({ calls: [{ name: "report_surprise", input: { note: "card snapped back" } }] }),
          reply({ text: "done" }),
        ]);

      const baseline = await runKeyframesFight({
        arm: "baseline-settled",
        seed: 42,
        maxSteps: 10,
        model: script(),
        monitorModel: scripted([monitorVerdict(true, "ux_mismatch", "snap-back")]),
        bridge: makeBridgeWithShots(),
        screenshotDir: join(dir, "baseline"),
        cache: false,
      });

      const always = await runKeyframesFight({
        arm: "always-keyframes",
        seed: 42,
        maxSteps: 10,
        model: script(),
        monitorModel: scripted([monitorVerdict(true, "ux_mismatch", "snap-back")]),
        bridge: makeBridgeWithShots(),
        screenshotDir: join(dir, "always"),
        cache: false,
      });

      const auto = await runKeyframesFight({
        arm: "auto-triggered-keyframes",
        seed: 42,
        maxSteps: 10,
        model: script(),
        monitorModel: scripted([monitorVerdict(true, "ux_mismatch", "snap-back")]),
        bridge: makeBridgeWithShots(),
        screenshotDir: join(dir, "auto"),
        cache: false,
      });

      assert.equal(baseline.keyframeStripsAttached, 0);
      assert.equal(always.keyframeStripsAttached, 2, "always-keyframes should attach strips on both animated actions");
      assert.equal(auto.keyframeTriggers, 1, "auto should trigger only on the no-op drag");
      assert.equal(auto.keyframeStripsAttached, 1, "auto should attach 1 strip instead of 2");
      assert.equal(auto.noopDrags, 1);
      assert.ok(auto.stripImageTokensEst > 0 && auto.stripImageTokensEst < always.stripImageTokensEst);

      const summary = aggregateByArm([baseline, always, auto]);
      assert.equal(summary.length, 3);
      assert.equal(summary.find((s) => s.arm === "auto-triggered-keyframes")?.totalStripsAttached, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
