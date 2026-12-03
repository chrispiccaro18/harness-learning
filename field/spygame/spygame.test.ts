import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import { codeMonitor, type TurnEvent } from "../../envs/spygame/events.ts";
import { FakeSpygameBridge } from "../../envs/spygame/fake.ts";
import { summarizeDeterministicMotion } from "../../envs/spygame/keyframes.ts";
import { toolsForSurface } from "../../envs/spygame/tools.ts";
import { llmMonitor, RECORD_MONITOR_VERDICT_TOOL, visualMotionCueGenerator } from "./monitor.ts";
import { distillMentalModel, runSpygamePlayer } from "./player.ts";

// The spygame Player and Monitor against the env's fake bridge, with scripted
// models. The bridge, protocol and formatting tests stay with the env, in
// envs/spygame/spygame.test.ts.

describe("Player + real-time Monitor integration (offline scripted models)", () => {
  it("runs a full fight to win while triggered llmMonitor inspects only turn-end/screen-change events", async () => {
    const bridge = new FakeSpygameBridge({ energyPerTurn: 3, progressMax: 2, hackMax: 2 });
    const playerModel = scripted([
      reply({ calls: [{ name: "play_card", input: { uid: 101, expectation: "+1 progress" } }] }),
      reply({ calls: [{ name: "play_card", input: { uid: 102, expectation: "fill progress pool" } }] }),
      reply({ calls: [{ name: "discard_card", input: { uid: 103, expectation: "queue +1 progress" } }] }),
      reply({ calls: [{ name: "end_turn", input: { expectation: "pop queue and win fight" } }] }),
    ]);

    const monitorModel = scripted([
      reply({
        calls: [
          {
            name: RECORD_MONITOR_VERDICT_TOOL.name,
            input: {
              anomaly: true,
              category: "observation",
              severity: "info",
              summary: "Player won cleanly on turn 1",
              detail: "Queue popped +1 progress and reached hack 2/2.",
              halt: false,
            },
          },
        ],
      }),
    ]);
    const llmMon = llmMonitor({ model: monitorModel, mode: "triggered" });

    const res = await runSpygamePlayer({
      model: playerModel,
      bridge,
      surface: "headless",
      start: { seed: 42, mode: "fight" },
      monitors: [codeMonitor(), llmMon],
      maxSteps: 10,
    });

    assert.equal(res.verdict, "win");
    assert.equal(res.events.length, 4);
    assert.equal(llmMon.calls, 1, "triggered monitor should only fire on end_turn/screen transition");
    assert.equal(res.findings.length, 1);
    assert.equal(res.findings[0]?.source, "llm_monitor");
    assert.equal(res.findings[0]?.category, "observation");
    await bridge.close();
  });

  it("halts immediately when a real-time monitor returns halt=true", async () => {
    const bridge = new FakeSpygameBridge();
    const playerModel = scripted([
      reply({ calls: [{ name: "play_card", input: { uid: 101, expectation: "expect 99 energy" } }] }),
      reply({ calls: [{ name: "end_turn", input: {} }] }),
    ]);
    const monitorModel = scripted([
      reply({
        calls: [
          {
            name: RECORD_MONITOR_VERDICT_TOOL.name,
            input: {
              anomaly: true,
              category: "perception_error",
              severity: "critical",
              summary: "Player severely hallucinated energy",
              detail: "Expected 99 energy when ground truth was 3.",
              halt: true,
            },
          },
        ],
      }),
    ]);

    const res = await runSpygamePlayer({
      model: playerModel,
      bridge,
      surface: "headless",
      start: { seed: 42, mode: "fight" },
      monitors: [llmMonitor({ model: monitorModel, mode: "always" })],
      maxSteps: 5,
    });

    assert.equal(res.verdict, "halted");
    assert.equal(res.steps, 1);
    assert.equal(res.findings[0]?.category, "perception_error");
    await bridge.close();
  });

  it("supports mode='fresh' (cold_open), prompt caching breakpoints, non-wait monitor, and mental-model distillation", async () => {
    const bridge = new FakeSpygameBridge();
    const playerModel = scripted([
      reply({ calls: [{ name: "wait_frames", input: { frames: 10 } }] }),
      reply({ calls: [{ name: "click", input: { x: 640, y: 400, expectation: "advance cold open" } }] }),
      reply({ text: "Done exploring for now." }),
      reply({ text: "## Setting & Goal\nLearned from playing." }),
    ]);
    const monitorModel = scripted([
      reply({
        calls: [
          {
            name: RECORD_MONITOR_VERDICT_TOOL.name,
            input: {
              anomaly: false,
              category: "observation",
              severity: "info",
              summary: "Normal advance",
              detail: "Entered tutorial fight.",
              halt: false,
            },
          },
        ],
      }),
    ]);
    const nonWaitMon = llmMonitor({ model: monitorModel, mode: "non-wait" });

    const res = await runSpygamePlayer({
      model: playerModel,
      bridge,
      surface: "vision-raw",
      cache: true,
      maxNudges: 0,
      start: { seed: 42, mode: "fresh" },
      monitors: [codeMonitor(), nonWaitMon],
      maxSteps: 5,
    });

    assert.equal(res.verdict, "end_turn");
    assert.equal(res.finalState?.screen, "fight");
    assert.equal(nonWaitMon.calls, 1, "non-wait monitor should skip wait_frames and inspect click");
    // Verify ephemeral prompt caching was placed on system + last tool
    const firstReq = playerModel.requests[0]!;
    assert.ok(Array.isArray(firstReq.system), "cached system should be block array");
    const lastTool = firstReq.tools?.[firstReq.tools.length - 1] as { cache_control?: { type: string } };
    assert.equal(lastTool?.cache_control?.type, "ephemeral");

    const distilled = await distillMentalModel({ model: playerModel, messages: res.messages });
    assert.match(distilled.markdown, /Setting & Goal/);
    await bridge.close();
  });
});

// Minimal valid 1x1 PNGs in distinct solid colors so `montage` and hash dedup run offline.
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

describe("animation visibility arms through the Player (offline)", () => {
  it("supports keyframes, what-happened (with UX telemetry), and motion-cue arms offline", async () => {
    const dir = mkdtempSync(join(tmpdir(), "spygame-arms-"));
    try {
      const kf1 = join(dir, "kf-hover.png");
      const kf2 = join(dir, "kf-f18.png");
      writeFileSync(kf1, TINY_PNG_RED);
      writeFileSync(kf2, TINY_PNG_GREEN);

      // Helper bridge that writes distinct settled PNGs on observe() and returns synthetic keyframes on act().
      let obsCount = 0;
      const makeBridge = () => {
        const b = new FakeSpygameBridge({
          syntheticKeyframes: (action) =>
            action.kind === "drag"
              ? [
                  { frame: 15, offset: 0, label: "hover", path: kf1 },
                  { frame: 33, offset: 18, label: "f18", path: kf2 },
                ]
              : [],
        });
        const origObserve = b.observe.bind(b);
        b.observe = async (opts) => {
          obsCount += 1;
          if (opts?.screenshot) {
            writeFileSync(opts.screenshot, obsCount % 2 === 0 ? TINY_PNG_BLUE : TINY_PNG_WHITE);
          }
          return origObserve(opts);
        };
        return b;
      };

      // 1) Arm: keyframes -> attaches strip image + settled image
      const kfModel = scripted([
        reply({ calls: [{ name: "drag", input: { x1: 400, y1: 700, x2: 640, y2: 350, expectation: "play card" } }] }),
        reply({ text: "Done." }),
      ]);
      const kfBridge = makeBridge();
      const kfRes = await runSpygamePlayer({
        model: kfModel,
        bridge: kfBridge,
        surface: "vision-raw",
        visibility: "keyframes",
        screenshotDir: join(dir, "arm-keyframes"),
        start: { seed: 42, mode: "fight" },
        maxSteps: 3,
      });
      assert.equal(kfRes.events[0]?.keyframe_strip !== null, true);
      const secondReq = kfModel.requests[1]!;
      const toolResMsg = secondReq.messages[secondReq.messages.length - 1]!;
      const toolResult = Array.isArray(toolResMsg.content) ? toolResMsg.content[0] : null;
      assert.ok(toolResult && toolResult.type === "tool_result" && Array.isArray(toolResult.content));
      const imageBlocks = toolResult.content.filter((b) => b.type === "image");
      assert.equal(imageBlocks.length, 2, "keyframes arm should send [strip, settled]");
      await kfBridge.close();

      // 2) Arm: what-happened -> tool exposed only here, returns strip, logs UX telemetry finding
      assert.equal(toolsForSurface("vision-raw", "baseline").some((t) => t.name === "what_happened"), false);
      assert.equal(toolsForSurface("vision-raw", "what-happened").some((t) => t.name === "what_happened"), true);
      const whModel = scripted([
        reply({ calls: [{ name: "drag", input: { x1: 400, y1: 700, x2: 640, y2: 350 } }] }),
        reply({ calls: [{ name: "what_happened", input: { reason: "Card bounced back too fast" } }] }),
        reply({ text: "Got it." }),
      ]);
      const whBridge = makeBridge();
      const whRes = await runSpygamePlayer({
        model: whModel,
        bridge: whBridge,
        surface: "vision-raw",
        visibility: "what-happened",
        screenshotDir: join(dir, "arm-wh"),
        monitors: [codeMonitor()],
        start: { seed: 42, mode: "fight" },
        maxSteps: 4,
      });
      assert.equal(whRes.whatHappenedCalls, 1);
      assert.equal(
        whRes.findings.some((f) => f.category === "ux_mismatch" && f.detail.includes("Card bounced back")),
        true,
      );
      await whBridge.close();

      // 3) Arm: motion-cue -> strictly visual cue generator called and attached to tool result
      const cueModel = scripted([reply({ text: "Card hovered over play zone then bounced back to hand." })]);
      const cueGen = visualMotionCueGenerator({ model: cueModel });
      const mcModel = scripted([
        reply({ calls: [{ name: "drag", input: { x1: 400, y1: 700, x2: 640, y2: 350 } }] }),
        reply({ text: "Saw the bounce." }),
      ]);
      const mcBridge = makeBridge();
      const mcRes = await runSpygamePlayer({
        model: mcModel,
        bridge: mcBridge,
        surface: "vision-raw",
        visibility: "motion-cue",
        motionCueGenerator: cueGen,
        screenshotDir: join(dir, "arm-cue"),
        start: { seed: 42, mode: "fight" },
        maxSteps: 3,
      });
      assert.equal(cueGen.calls, 1);
      assert.match(mcRes.events[0]?.motion_cue ?? "", /bounced back to hand/);
      assert.match(summarizeDeterministicMotion(mcRes.events[0]!), /returned to its previous position/);
      await mcBridge.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects tutorial bypasses (tutorial_abandoned) and waits for map_intro coach dismissal before tutorial_complete", async () => {
    // Case A: player bypasses tutorial (reaches map while intro_stage is still 'drill') -> tutorial_abandoned
    let phase = 0;
    const bypassBridge = new FakeSpygameBridge();
    const origBypassObserve = bypassBridge.observe.bind(bypassBridge);
    bypassBridge.observe = async (opts) => {
      const res = await origBypassObserve(opts);
      if (res.ok) {
        if (phase === 0) {
          res.state.screen = "cold_open";
          res.state.intro_stage = "";
          res.state.coach_tips = [];
        } else if (phase === 1) {
          res.state.screen = "fight";
          res.state.intro_stage = "drill";
          res.state.coach_tips = [];
        } else {
          res.state.screen = "map";
          res.state.intro_stage = "drill";
          res.state.coach_tips = ["map_intro"];
        }
      }
      return res;
    };
    const origBypassAct = bypassBridge.act.bind(bypassBridge);
    bypassBridge.act = async (action, opts) => {
      phase += 1;
      return origBypassAct(action, opts);
    };

    const bypassRes = await runSpygamePlayer({
      model: scripted([
        reply({ calls: [{ name: "click", input: { x: 640, y: 400 } }] }),
        reply({ calls: [{ name: "click", input: { x: 800, y: 680 } }] }),
      ]),
      bridge: bypassBridge,
      surface: "vision-raw",
      start: { seed: 42, mode: "fresh" },
      maxSteps: 5,
    });
    assert.equal(bypassRes.verdict, "tutorial_abandoned");
    assert.match(bypassRes.reason, /intro_stage=drill/);
    await bypassBridge.close();

    // Case B: genuine completion reaches map with `map_intro` standing, waits for dismissal, then tutorial_complete
    let stepIdx = 0;
    const coachBridge = new FakeSpygameBridge();
    const origCoachObserve = coachBridge.observe.bind(coachBridge);
    coachBridge.observe = async (opts) => {
      const res = await origCoachObserve(opts);
      if (res.ok) {
        if (stepIdx === 0) {
          res.state.screen = "cold_open";
          res.state.intro_stage = "";
          res.state.coach_tips = [];
        } else if (stepIdx === 1) {
          res.state.screen = "fight";
          res.state.intro_stage = "drill";
          res.state.coach_tips = [];
        } else if (stepIdx === 2) {
          res.state.screen = "map";
          res.state.intro_stage = "done";
          res.state.coach_tips = ["map_intro"];
        } else {
          res.state.screen = "map";
          res.state.intro_stage = "done";
          res.state.coach_tips = [];
        }
      }
      return res;
    };
    const origCoachAct = coachBridge.act.bind(coachBridge);
    coachBridge.act = async (action, opts) => {
      stepIdx += 1;
      return origCoachAct(action, opts);
    };

    const coachRes = await runSpygamePlayer({
      model: scripted([
        reply({ calls: [{ name: "click", input: { x: 640, y: 400, expectation: "enter fight" } }] }),
        reply({ calls: [{ name: "click", input: { x: 640, y: 400, expectation: "finish tutorial -> map" } }] }),
        reply({ calls: [{ name: "click", input: { x: 700, y: 500, expectation: "dismiss map_intro coach tip" } }] }),
      ]),
      bridge: coachBridge,
      surface: "vision-raw",
      start: { seed: 42, mode: "fresh" },
      maxSteps: 5,
    });
    assert.equal(coachRes.verdict, "tutorial_complete");
    assert.equal(coachRes.steps, 3, "should not stop until map_intro coach tip is dismissed");
    await coachBridge.close();
  });

  it("DECISIONS.md maps player and monitor choices to resolved guides, fit, gaps, and customer-ops field comparison", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const md = readFileSync(join(here, "DECISIONS.md"), "utf8");
    const rows = md
      .split("\n")
      .filter((l) => l.startsWith("| `S-"))
      .map((l) => l.split("|").slice(1, -1).map((c) => c.trim()));

    assert.ok(rows.length >= 7, "expected at least 7 logged spygame decisions");
    const ids = new Set<string>();
    for (const cells of rows) {
      assert.equal(cells.length, 7, `expected 7 columns in row: ${cells[0]}`);
      const [id, comp, choice, guides, envelope, fit, gap] = cells as [
        string,
        string,
        string,
        string,
        string,
        string,
        string,
      ];
      assert.equal(ids.has(id), false, `duplicate decision id ${id}`);
      ids.add(id);
      assert.ok(comp.length > 0 && choice.length > 0 && envelope.length > 0);
      assert.match(guides, /docs\/guides\/[a-z-]+\.md/, `${id} must link at least one guide`);
      assert.match(fit, /`(inside|partial|outside)`/, `${id} must classify fit as inside, partial, or outside`);
      if (/`(partial|outside)`/.test(fit)) {
        assert.ok(gap.length > 0 && gap !== "—", `${id} has non-inside fit and must state a gap or follow-up`);
      }
    }

    assert.match(md, /## Field Comparison: `spygame` vs\. `customer-ops`/);

    for (const m of md.replace(/```[\s\S]*?```/g, "").matchAll(/\[[^\]]+\]\(([^)\s#]+)(?:#[^)\s]+)?\)/g)) {
      const rel = m[1]!;
      if (rel.startsWith("http://") || rel.startsWith("https://")) continue;
      assert.equal(existsSync(resolve(here, rel)), true, `broken link in DECISIONS.md: ${rel}`);
    }
  });
});
