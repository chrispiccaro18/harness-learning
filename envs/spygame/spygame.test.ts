import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { codeMonitor, type TurnEvent } from "./events.ts";
import { FakeSpygameBridge } from "./fake.ts";
import { formatObservation } from "./format.ts";
import { HeadlessSpygameBridge } from "./headless.ts";
import { selectKeyframes, stitchKeyframeStrip, summarizeDeterministicMotion } from "./keyframes.ts";
import { LoveSpygameBridge } from "./love.ts";
import { formatRequestLine, parseResponseLine } from "./protocol.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));

describe("spygame protocol", () => {
  it("formats requests as single-line JSON and parses valid responses", () => {
    const line = formatRequestLine({ id: 7, op: "start", seed: 42, mode: "fight" });
    assert.equal(line.includes("\n"), false);
    const parsedReq = JSON.parse(line);
    assert.equal(parsedReq.id, 7);
    assert.equal(parsedReq.op, "start");
    assert.equal(parsedReq.seed, 42);

    const res = parseResponseLine(JSON.stringify({ id: 7, ok: false, error: "boom" }));
    assert.equal(res.id, 7);
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.error, "boom");
  });

  it("rejects empty, malformed, or schema-invalid response lines", () => {
    assert.throws(() => parseResponseLine("   "), /Empty bridge response/);
    assert.throws(() => parseResponseLine("{not-json"), /Invalid JSON/);
    assert.throws(() => parseResponseLine(JSON.stringify({ ok: true })), /missing numeric 'id'/);
  });
});

describe("FakeSpygameBridge (offline)", () => {
  it("plays a seeded fight to win without exposing hidden draw-pile state", async () => {
    const bridge = new FakeSpygameBridge({ energyPerTurn: 3, progressMax: 2, hackMax: 2 });
    const start = await bridge.start({ seed: 42, mode: "fight" });
    assert.equal(start.ok, true);
    if (!start.ok) return;

    assert.equal(start.state.screen, "fight");
    assert.equal(start.state.fight?.turn, 1);
    assert.equal(start.state.fight?.hand.length, 3);
    // Player-visible observation must never include hidden deck/draw-pile order.
    assert.equal("draw_pile" in (start.state.fight ?? {}), false);

    // Play push_1 (+1 progress) and push_2 (+2 progress) -> 3 progress -> hack=1, progress=1
    const p1 = await bridge.act({ kind: "play", uid: 101 });
    assert.equal(p1.ok, true);
    const p2 = await bridge.act({ kind: "play", uid: 102 });
    assert.equal(p2.ok, true);
    if (p2.ok) {
      assert.equal(p2.state.fight?.hack?.count, 1);
      assert.equal(p2.state.fight?.energy, 1);
    }

    // bait_1 costs 2 energy, only 1 left -> rejected cleanly
    const tooExpensive = await bridge.act({ kind: "play", uid: 103 });
    assert.equal(tooExpensive.ok, false);

    // Discard bait_1 to queue (+1 progress queued), then end turn -> pops +1 progress -> hack=2 -> win (reward)
    const disc = await bridge.act({ kind: "discard", uid: 103 });
    assert.equal(disc.ok, true);
    const end = await bridge.act({ kind: "end_turn" });
    assert.equal(end.ok, true);
    if (end.ok) {
      assert.equal(end.state.screen, "reward");
      assert.equal(end.state.options.some((o) => o.id === "continue"), true);
    }

    const snap = await bridge.snapshot();
    assert.equal(snap.ok, true);
    if (snap.ok) {
      assert.equal(snap.snapshot?.oracle_finding, null);
      assert.ok((snap.snapshot?.script.length ?? 0) >= 5);
    }

    await bridge.close();
    await assert.rejects(() => bridge.observe(), /closed/);
  });

  it("supports map mode and rejects unknown card uids", async () => {
    const bridge = new FakeSpygameBridge();
    const start = await bridge.start({ seed: 7, mode: "run" });
    assert.equal(start.ok, true);
    if (!start.ok) return;
    assert.equal(start.state.screen, "map");
    assert.equal(start.state.map?.nodes.length, 1);

    const enter = await bridge.act({ kind: "pick_node", node_id: 1 });
    assert.equal(enter.ok, true);
    if (enter.ok) assert.equal(enter.state.screen, "fight");

    const bad = await bridge.act({ kind: "play", uid: 9999 });
    assert.equal(bad.ok, false);
    await bridge.close();
  });
});

describe("HeadlessSpygameBridge stdio framing (offline mock child)", () => {
  it("handles JSONL request/response matching and isolates stderr noise", async () => {
    const mockChildScript = `
      const rl = require("node:readline").createInterface({ input: process.stdin });
      console.error("[boot] noisy stderr log that must not break JSONL");
      rl.on("line", (line) => {
        const req = JSON.parse(line);
        const state = {
          surface: "headless",
          screen: "fight",
          run_result: null,
          seed: req.seed || 1,
          frame: 10,
          quiet: true,
          fight: null,
          map: null,
          options: [],
          screenshot: null,
        };
        process.stdout.write(JSON.stringify({ id: req.id, ok: true, state }) + "\\n");
        if (req.op === "quit") process.exit(0);
      });
    `;
    const bridge = new HeadlessSpygameBridge({
      command: process.execPath,
      args: ["-e", mockChildScript],
      cwd: THIS_DIR,
      timeoutMs: 5_000,
    });

    const r1 = await bridge.start({ seed: 99, mode: "fight" });
    assert.equal(r1.ok, true);
    if (r1.ok) assert.equal(r1.state.seed, 99);

    const r2 = await bridge.observe();
    assert.equal(r2.ok, true);
    assert.match(bridge.stderr(), /noisy stderr log/);

    await bridge.close();
  });

  it("times out cleanly when the subprocess stops replying", async () => {
    const hangScript = `setInterval(() => {}, 10000);`;
    const bridge = new HeadlessSpygameBridge({
      command: process.execPath,
      args: ["-e", hangScript],
      cwd: THIS_DIR,
      timeoutMs: 120,
    });

    await assert.rejects(() => bridge.observe(), /timed out/);
    await bridge.close();
  });
});

describe("LoveSpygameBridge TCP framing (offline mock child)", () => {
  it("handshakes over ephemeral localhost TCP, ignores noisy stdout, and handles screenshot + raw input", async () => {
    const mockLoveScript = `
      const net = require("node:net");
      const readline = require("node:readline");
      console.log("[love] noisy stdout line that must not break JSONL");
      const port = Number(process.env.SPYGAME_BRIDGE_PORT);
      const sock = net.connect(port, "127.0.0.1");
      const rl = readline.createInterface({ input: sock });
      rl.on("line", (line) => {
        const req = JSON.parse(line);
        const state = {
          surface: "love",
          screen: "fight",
          run_result: null,
          seed: req.seed || 42,
          frame: 120,
          quiet: true,
          fight: null,
          map: null,
          options: [],
          screenshot: req.screenshot || null,
          window: { width: 1280, height: 800 },
        };
        const res = {
          id: req.id,
          ok: true,
          state,
          result: req.op === "act" ? {
            dispatched: true,
            settled: true,
            message: req.action.kind,
            keyframes: req.capture ? [{ frame: 125, offset: 6, label: "f6", path: req.capture.dir + "/" + req.capture.prefix + "-kf01-f6.png" }] : undefined,
          } : undefined,
        };
        sock.write(JSON.stringify(res) + "\\n");
        if (req.op === "quit") {
          sock.end();
          process.exit(0);
        }
      });
    `;
    const bridge = new LoveSpygameBridge({
      command: process.execPath,
      args: ["-e", mockLoveScript],
      cwd: THIS_DIR,
      timeoutMs: 5_000,
      connectTimeoutMs: 5_000,
    });

    const obs = await bridge.observe({ screenshot: "/tmp/shot.png" });
    assert.equal(obs.ok, true);
    if (obs.ok) {
      assert.equal(obs.state.surface, "love");
      assert.equal(obs.state.screenshot, "/tmp/shot.png");
      assert.deepEqual(obs.state.window, { width: 1280, height: 800 });
    }

    const click = await bridge.act(
      { kind: "click", x: 320, y: 240 },
      { capture: { dir: "/tmp/kf", prefix: "act-0001-click" } },
    );
    assert.equal(click.ok, true);
    if (click.ok) {
      assert.equal(click.result?.message, "click");
      assert.equal(click.result?.keyframes?.[0]?.path, "/tmp/kf/act-0001-click-kf01-f6.png");
    }
    assert.match(bridge.output(), /noisy stdout line/);

    await bridge.close();
  });
});

describe("formatObservation & codeMonitor (offline)", () => {
  it("formats compact observations shorter than detailed while keeping key fight fields", async () => {
    const bridge = new FakeSpygameBridge();
    const start = await bridge.start({ seed: 1, mode: "fight" });
    assert.equal(start.ok, true);
    if (!start.ok) return;
    const compact = formatObservation(start.state, "compact");
    const detailed = formatObservation(start.state, "detailed");
    assert.ok(compact.length < detailed.length);
    assert.match(compact, /FIGHT T1 E=3/);
    assert.match(detailed, /Progress pool:/);
    await bridge.close();
  });

  it("codeMonitor flags oracle breaches, unsettled queues, and 3-error loops with halt", async () => {
    const bridge = new FakeSpygameBridge();
    const start = await bridge.start({ seed: 1, mode: "fight" });
    assert.equal(start.ok, true);
    if (!start.ok) return;

    const mon = codeMonitor({ maxConsecutiveErrors: 3 });
    const baseEvent: TurnEvent = {
      seq: 1,
      ts: new Date().toISOString(),
      seed: 1,
      surface: "fake",
      turn: 1,
      action: { kind: "play", uid: 999 },
      ok: false,
      error: "not found",
      pre_state: start.state,
      post_state: start.state,
    };

    assert.equal((await mon.onEvent({ ...baseEvent, seq: 1 }))[0]?.halt, false);
    assert.equal((await mon.onEvent({ ...baseEvent, seq: 2 }))[0]?.halt, false);
    const third = await mon.onEvent({ ...baseEvent, seq: 3 });
    assert.equal(third[0]?.category, "harness_error");
    assert.equal(third[0]?.halt, true);

    const oracleEvent: TurnEvent = {
      ...baseEvent,
      seq: 4,
      ok: true,
      error: undefined,
      snapshot: {
        frame: 10,
        turn: 1,
        state: "fight",
        queues: "empty",
        timeline: [],
        oracle_finding: { kind: "oracle_invariant", detail: "negative energy" },
        script: [],
      },
    };
    const oracleFindings = await mon.onEvent(oracleEvent);
    assert.equal(oracleFindings[0]?.category, "game_bug");
    assert.equal(oracleFindings[0]?.halt, true);
    await bridge.close();
  });
});

const TINY_PNG_RED = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const TINY_PNG_GREEN = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const TINY_PNG_BLUE = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPj/HwADBwIAMCbHYQAAAABJRU5ErkJggg==",
  "base64",
);
const TINY_PNG_WHITE = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==",
  "base64",
);

describe("animation visibility arms (offline)", () => {
  it("deduplicates keyframes, drops settled-identical frames, samples 3 frames, and stitches a strip", () => {
    const dir = mkdtempSync(join(tmpdir(), "spygame-kf-"));
    try {
      const p1 = join(dir, "f1.png");
      const p2 = join(dir, "f2.png");
      const p3 = join(dir, "f3.png");
      const p4 = join(dir, "f4.png");
      const settled = join(dir, "settled.png");
      writeFileSync(p1, TINY_PNG_RED);
      writeFileSync(p2, TINY_PNG_RED); // consecutive dup of p1
      writeFileSync(p3, TINY_PNG_GREEN);
      writeFileSync(p4, TINY_PNG_BLUE);
      writeFileSync(settled, TINY_PNG_WHITE);

      const picked = selectKeyframes(
        [
          { frame: 10, offset: 0, label: "hover", path: p1 },
          { frame: 16, offset: 6, label: "f6", path: p2 },
          { frame: 28, offset: 18, label: "f18", path: p3 },
          { frame: 52, offset: 42, label: "f42", path: p4 },
          { frame: 90, offset: 80, label: "f80", path: settled }, // matches settled -> dropped
        ],
        { maxFrames: 3, settledPath: settled },
      );
      assert.deepEqual(
        picked.map((k) => k.label),
        ["hover", "f18", "f42"],
      );

      const stripPath = join(dir, "strip.png");
      const out = stitchKeyframeStrip(picked, stripPath, { tileWidth: 40, tileHeight: 25 });
      assert.equal(out, stripPath);
      assert.equal(existsSync(stripPath), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("envs/spygame dependency boundaries", () => {
  it("keeps pure domain/bridge files free of SDK and cross-env imports", () => {
    for (const file of ["protocol.ts", "fake.ts", "headless.ts", "love.ts", "events.ts", "format.ts", "keyframes.ts", "session.ts"]) {
      const src = readFileSync(join(THIS_DIR, file), "utf8");
      assert.doesNotMatch(src, /@anthropic-ai\/sdk/, `${file} must not import @anthropic-ai/sdk`);
      assert.doesNotMatch(src, /envs\/desk/, `${file} must not import envs/desk`);
    }
  });

  it("never imports the harness that plays it (field/spygame/)", () => {
    for (const file of ["protocol.ts", "fake.ts", "headless.ts", "love.ts", "events.ts", "format.ts", "keyframes.ts", "tools.ts", "session.ts"]) {
      const src = readFileSync(join(THIS_DIR, file), "utf8");
      assert.doesNotMatch(src, /from "(\.\.\/)+field\//, `${file} imports from field/`);
      assert.doesNotMatch(src, /from "\.\/(player|monitor|play)\.ts"/, `${file} imports harness code`);
    }
  });
});
