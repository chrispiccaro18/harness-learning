import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { FakeSpygameBridge } from "./fake.ts";
import { HeadlessSpygameBridge } from "./headless.ts";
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
          result: req.op === "act" ? { dispatched: true, settled: true, message: req.action.kind } : undefined,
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

    const click = await bridge.act({ kind: "click", x: 320, y: 240 });
    assert.equal(click.ok, true);
    if (click.ok) assert.equal(click.result?.message, "click");
    assert.match(bridge.output(), /noisy stdout line/);

    await bridge.close();
  });
});

describe("envs/spygame dependency boundaries", () => {
  it("keeps protocol, fake, headless, and love free of SDK and cross-env imports", () => {
    for (const file of ["protocol.ts", "fake.ts", "headless.ts", "love.ts"]) {
      const src = readFileSync(join(THIS_DIR, file), "utf8");
      assert.doesNotMatch(src, /@anthropic-ai\/sdk/, `${file} must not import @anthropic-ai/sdk`);
      assert.doesNotMatch(src, /envs\/desk/, `${file} must not import envs/desk`);
    }
  });
});
