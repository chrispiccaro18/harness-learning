import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_LOVE_BRIDGE_SCRIPT, resolveLoveSpawn } from "./love.ts";

describe("LoveSpygameBridge xvfb-run spawn resolution", () => {
  it("auto-wraps love in xvfb-run on headless Linux when DISPLAY is unset", () => {
    const res = resolveLoveSpawn({ width: 1280, height: 800 }, {}, "linux");
    assert.equal(res.usesXvfb, true);
    assert.equal(res.command, "xvfb-run");
    assert.deepEqual(res.args, [
      "-a",
      "-s",
      "-screen 0 1280x800x24",
      "love",
      "game",
      "--bridge",
      DEFAULT_LOVE_BRIDGE_SCRIPT,
    ]);
    assert.equal(res.envOverlay.LIBGL_ALWAYS_SOFTWARE, "1");
    assert.equal(res.envOverlay.SDL_AUDIODRIVER, "dummy");
  });

  it("spawns love directly when DISPLAY is set on Linux unless SPYGAME_XVFB=1 or xvfb=true", () => {
    const direct = resolveLoveSpawn({}, { DISPLAY: ":0" }, "linux");
    assert.equal(direct.usesXvfb, false);
    assert.equal(direct.command, "love");
    assert.deepEqual(direct.envOverlay, {});

    const forcedEnv = resolveLoveSpawn({}, { DISPLAY: ":0", SPYGAME_XVFB: "1" }, "linux");
    assert.equal(forcedEnv.usesXvfb, true);
    assert.equal(forcedEnv.command, "xvfb-run");

    const forcedOpt = resolveLoveSpawn({ xvfb: true, width: 1920, height: 1080 }, { DISPLAY: ":0" }, "linux");
    assert.equal(forcedOpt.usesXvfb, true);
    assert.equal(forcedOpt.args[2], "-screen 0 1920x1080x24");
  });

  it("never auto-wraps custom test commands or non-Linux platforms", () => {
    const custom = resolveLoveSpawn({ command: "node", args: ["fake.mjs"] }, {}, "linux");
    assert.equal(custom.usesXvfb, false);
    assert.equal(custom.command, "node");

    const mac = resolveLoveSpawn({}, {}, "darwin");
    assert.equal(mac.usesXvfb, false);
    assert.equal(mac.command, "love");
  });
});
