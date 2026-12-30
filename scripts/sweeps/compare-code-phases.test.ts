import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { reply, scripted } from "../../kit/anthropic/fakes.ts";
import {
  applyAction,
  CODE_PHASES_ARMS,
  CODE_PHASES_SCENARIOS,
  createInitialState,
  evaluatePokerHand,
  getLegalActions,
  parseCard,
  runAutoPhases,
  runCodePhasesSweep,
  runCodePhasesTrial,
  scorePlayedHand,
  shouldRunPhaseInCode,
} from "./compare-code-phases.ts";

describe("compare-code-phases (sc-068)", () => {
  it("evaluates poker hands, wheel straights, and boss debuffs accurately", () => {
    const wheel = ["AS", "2D", "3C", "4H", "5S"].map(parseCard);
    assert.equal(evaluatePokerHand(wheel).handType, "Straight");

    const pair = ["KS", "KD", "9H", "4C", "2S"].map(parseCard);
    const pairEv = evaluatePokerHand(pair);
    assert.equal(pairEv.handType, "Pair");
    assert.deepEqual(pairEv.scoringIndices, [0, 1]);

    // Debuffing Spades & Clubs zeroes Spade/Club chips and suppresses Red Prism on them, while Hearts still score.
    const mixedFlush = ["AH", "KH", "QH", "10H", "8H"].map(parseCard);
    const clean = scorePlayedHand(mixedFlush, ["red_prism"], "spades_clubs");
    assert.equal(clean.handType, "Flush");
    assert.equal(clean.totalChips, 35 + 11 + 10 + 10 + 10 + 8);
    assert.equal(clean.totalMult, 4 + 30);
    assert.equal(clean.debuffedCount, 0);

    const clubFlush = ["AC", "KC", "QC", "10C", "8C"].map(parseCard);
    const debuffed = scorePlayedHand(clubFlush, ["ace_overdrive"], "clubs");
    assert.equal(debuffed.totalChips, 35);
    assert.equal(debuffed.totalMult, 4);
    assert.equal(debuffed.debuffedCount, 5);
  });

  it("enforces scenario invariants: cp-01 passes without skips while cp-02/03/04 fail without strategic skips", () => {
    // cp-02: fighting Big Blind cannot beat Boss 3,600 even with Shop 1+2 Jokers; skipping Big Blind wins in 1 hand.
    const cp02 = CODE_PHASES_SCENARIOS.find((s) => s.id === "cp-02-boss-counter-skip")!;
    const cp02Boss = cp02.antes[0]!.blinds[2];
    const cp02BestNoSkipHand1 = scorePlayedHand(
      ["AH", "KH", "QH", "10H", "8H"].map(parseCard),
      ["small_battery", "pair_spark", "chip_engine"],
      cp02Boss.debuff,
    ).score;
    const cp02BestNoSkipHand2 = scorePlayedHand(
      ["JD", "9D", "7D", "6D", "5D"].map(parseCard),
      ["small_battery", "pair_spark", "chip_engine"],
      cp02Boss.debuff,
    ).score;
    assert.ok(
      cp02BestNoSkipHand1 + cp02BestNoSkipHand2 < cp02Boss.target,
      `cp-02 Boss must be unreachable without Ruby Catalyst (${cp02BestNoSkipHand1 + cp02BestNoSkipHand2} vs ${cp02Boss.target})`,
    );
    const cp02WithSkip = scorePlayedHand(
      ["AH", "KH", "QH", "10H", "8H"].map(parseCard),
      ["ruby_catalyst"],
      cp02Boss.debuff,
    ).score;
    assert.ok(cp02WithSkip >= cp02Boss.target, `cp-02 with Ruby Catalyst should clear Boss (${cp02WithSkip})`);

    // cp-03: neither never-skip nor always-skip beats Ante 2 Boss 5,600; select-early + skip-Ante2-Big wins.
    const cp03 = CODE_PHASES_SCENARIOS.find((s) => s.id === "cp-03-select-then-skip")!;
    const cp03Boss = cp03.antes[1]!.blinds[2];
    const cp03NoSkip =
      scorePlayedHand(
        ["AH", "AD", "AS", "KH", "KD"].map(parseCard),
        ["chip_engine", "small_battery", "pair_spark"],
        cp03Boss.debuff,
      ).score +
      scorePlayedHand(
        ["QH", "JH", "9H", "6H", "2H"].map(parseCard),
        ["chip_engine", "small_battery", "pair_spark"],
        cp03Boss.debuff,
      ).score;
    assert.ok(cp03NoSkip < cp03Boss.target, `cp-03 never-skip must fail (${cp03NoSkip} vs ${cp03Boss.target})`);

    const cp03AlwaysSkip =
      scorePlayedHand(["AH", "AD", "AS", "KH", "KD"].map(parseCard), ["echo_lens"], cp03Boss.debuff).score +
      scorePlayedHand(["QH", "JH", "9H", "6H", "2H"].map(parseCard), ["echo_lens"], cp03Boss.debuff).score;
    assert.ok(
      cp03AlwaysSkip < cp03Boss.target,
      `cp-03 always-skip must fail without base Jokers (${cp03AlwaysSkip} vs ${cp03Boss.target})`,
    );

    const cp03Balanced = scorePlayedHand(
      ["AH", "AD", "AS", "KH", "KD"].map(parseCard),
      ["chip_engine", "small_battery", "pair_spark", "echo_lens"],
      cp03Boss.debuff,
    ).score;
    assert.ok(cp03Balanced >= cp03Boss.target, `cp-03 balanced play should clear Boss (${cp03Balanced})`);

    // cp-04: fighting Small Blind yields <= $11 (< $14 Ruby Catalyst), skipping yields >= $14.
    const cp04 = CODE_PHASES_SCENARIOS.find((s) => s.id === "cp-04-early-bounty-skip")!;
    const sNoSkipClean = createInitialState(cp04);
    applyAction(cp04, sNoSkipClean, "select_blind", {});
    applyAction(cp04, sNoSkipClean, "discard_cards", { indices: [4, 5, 6] });
    applyAction(cp04, sNoSkipClean, "play_cards", { indices: [0, 1, 2, 3, 4] });
    applyAction(cp04, sNoSkipClean, "cash_out", {});
    applyAction(cp04, sNoSkipClean, "leave_shop", {});
    applyAction(cp04, sNoSkipClean, "select_blind", {});
    applyAction(cp04, sNoSkipClean, "play_cards", { indices: [0, 1, 2, 3, 4] });
    applyAction(cp04, sNoSkipClean, "cash_out", {});
    assert.ok(sNoSkipClean.money < 14, `cp-04 without Small Blind skip must have < $14, got $${sNoSkipClean.money}`);
  });

  it("gates mechanical phases cleanly per arm via shouldRunPhaseInCode and getLegalActions", () => {
    const cp02 = CODE_PHASES_SCENARIOS[1]!;
    const state = createInitialState(cp02);
    assert.deepEqual(getLegalActions(cp02, state), ["select_blind", "skip_blind"]);
    assert.equal(shouldRunPhaseInCode("all-llm", cp02, state), false);
    assert.equal(shouldRunPhaseInCode("code-mechanical", cp02, state), false);
    assert.equal(shouldRunPhaseInCode("code-overreach", cp02, state), true);

    state.blindIdx = 2; // Boss blind
    assert.deepEqual(getLegalActions(cp02, state), ["select_blind"]);
    assert.equal(shouldRunPhaseInCode("all-llm", cp02, state), false);
    assert.equal(shouldRunPhaseInCode("code-mechanical", cp02, state), true);
    assert.equal(shouldRunPhaseInCode("code-overreach", cp02, state), true);

    state.phase = "ROUND_EVAL";
    assert.deepEqual(getLegalActions(cp02, state), ["cash_out"]);
    assert.equal(shouldRunPhaseInCode("code-mechanical", cp02, state), true);

    state.phase = "ANTE_TRANSITION";
    assert.deepEqual(getLegalActions(cp02, state), ["advance_ante"]);
    assert.equal(shouldRunPhaseInCode("code-mechanical", cp02, state), true);

    // Shop legal actions must omit buy_joker when all stocked items are already owned.
    state.phase = "SHOP";
    state.money = 20;
    state.jokers = ["small_battery"];
    state.shopStock = [{ jokerId: "small_battery", price: 4 }];
    assert.deepEqual(getLegalActions(cp02, state), ["leave_shop"]);

    // Treatment arm must be last in CODE_PHASES_ARMS for rioja report compatibility.
    assert.equal(CODE_PHASES_ARMS[CODE_PHASES_ARMS.length - 1], "code-mechanical");
  });

  it("runs code-mechanical end-to-end on cp-02 without prompting on ROUND_EVAL or Boss BLIND_SELECT", async () => {
    const cp02 = CODE_PHASES_SCENARIOS.find((s) => s.id === "cp-02-boss-counter-skip")!;
    const seenUserTexts: string[] = [];
    let sawCacheControl = false;

    const baseModel = scripted([
      // 1. Small Blind BLIND_SELECT
      reply({ calls: [{ name: "select_blind", input: {} }] }),
      // 2. Small Blind PLAYING_HAND: discard [4,5,6] (4D, 4S, 9C) -> draws QH, 2H -> hand has AH,KH,10H,7H,QH,2H
      reply({ calls: [{ name: "discard_cards", input: { indices: [4, 5, 6] } }] }),
      // 3. Play Heart Flush [0,1,2,3,4] -> clears 240 -> ROUND_EVAL auto-cashes out -> SHOP
      reply({ calls: [{ name: "play_cards", input: { indices: [0, 1, 2, 3, 4] } }] }),
      // 4. SHOP: buy small_battery and leave_shop
      reply({ calls: [{ name: "buy_joker", input: { joker_id: "small_battery" } }] }),
      reply({ calls: [{ name: "leave_shop", input: {} }] }),
      // 5. Big Blind BLIND_SELECT: skip_blind -> Boss BLIND_SELECT auto-selects -> Boss PLAYING_HAND!
      reply({ calls: [{ name: "skip_blind", input: {} }] }),
      // 6. Boss PLAYING_HAND: play Heart Flush [0,1,2,3,4] -> clears 3,600 -> ROUND_EVAL auto-cashes out -> WON!
      reply({ calls: [{ name: "play_cards", input: { indices: [0, 1, 2, 3, 4] } }] }),
    ]);

    const spyModel = async (req: Parameters<typeof baseModel>[0]) => {
      if (Array.isArray(req.system) && req.system.some((b) => "cache_control" in b && Boolean(b.cache_control))) {
        sawCacheControl = true;
      }
      const last = req.messages[req.messages.length - 1];
      if (last && typeof last.content === "string") {
        seenUserTexts.push(last.content);
      } else if (last && Array.isArray(last.content)) {
        seenUserTexts.push(last.content.map((b) => ("content" in b ? String(b.content) : "text" in b ? String(b.text) : "")).join("\n"));
      }
      return baseModel(req);
    };

    const res = await runCodePhasesTrial({ arm: "code-mechanical", scenario: cp02, modelOverride: spyModel });
    assert.equal(res.pass, true);
    assert.equal(res.turns, 7);
    assert.equal(res.tool_calls, 7);
    assert.equal(res.code_steps, 3); // 2 ROUND_EVAL + 1 Boss BLIND_SELECT
    assert.equal(res.skipped_blinds, 1);
    assert.equal(res.errors, 0);
    assert.ok(sawCacheControl, "expected cache_control breakpoint on system prompt");
    assert.ok(
      seenUserTexts.some((t) => t.includes("[AUTO ROUND_EVAL -> cash_out]")),
      "expected ROUND_EVAL auto-transition log in user prompt",
    );
    assert.ok(
      seenUserTexts.some((t) => t.includes("[AUTO BLIND_SELECT -> select_blind]")),
      "expected Boss BLIND_SELECT auto-transition log in user prompt",
    );
    assert.ok(
      !seenUserTexts.some((t) => t.includes("=== PHASE: ROUND_EVAL")),
      "code-mechanical must never prompt model on ROUND_EVAL",
    );
  });

  it("compares all-llm (passes cp-02 with extra mechanical turns) vs code-overreach (fails cp-02) via runCodePhasesSweep", async () => {
    const cp02 = CODE_PHASES_SCENARIOS.find((s) => s.id === "cp-02-boss-counter-skip")!;
    const emitted: string[] = [];

    // Build exact scripted model using real game state transitions so indices are guaranteed valid.
    const overreachCheck = createInitialState(cp02);
    runAutoPhases("code-overreach", cp02, overreachCheck);
    applyAction(cp02, overreachCheck, "discard_cards", { indices: [4, 5, 6] });
    applyAction(cp02, overreachCheck, "play_cards", { indices: [0, 1, 2, 3, 4] });
    runAutoPhases("code-overreach", cp02, overreachCheck);
    applyAction(cp02, overreachCheck, "buy_joker", { joker_id: "small_battery" });
    applyAction(cp02, overreachCheck, "leave_shop", {});
    runAutoPhases("code-overreach", cp02, overreachCheck);
    assert.equal(overreachCheck.phase, "PLAYING_HAND");
    applyAction(cp02, overreachCheck, "play_cards", { indices: [0, 1, 2, 3, 4] }); // Spade flush: (80+30)*(4+3) = 770 >= 700 in 1 hand!

    const combinedModel = scripted([
      // all-llm (9 turns)
      reply({ calls: [{ name: "select_blind", input: {} }] }),
      reply({ calls: [{ name: "discard_cards", input: { indices: [4, 5, 6] } }] }),
      reply({ calls: [{ name: "play_cards", input: { indices: [0, 1, 2, 3, 4] } }] }),
      reply({ calls: [{ name: "cash_out", input: {} }] }),
      reply({ calls: [{ name: "leave_shop", input: {} }] }),
      reply({ calls: [{ name: "skip_blind", input: {} }] }),
      reply({ calls: [{ name: "select_blind", input: {} }] }),
      reply({ calls: [{ name: "play_cards", input: { indices: [0, 1, 2, 3, 4] } }] }),
      reply({ calls: [{ name: "cash_out", input: {} }] }),

      // code-overreach (8 turns, loses at Boss)
      reply({ calls: [{ name: "discard_cards", input: { indices: [4, 5, 6] } }] }),
      reply({ calls: [{ name: "play_cards", input: { indices: [0, 1, 2, 3, 4] } }] }),
      reply({ calls: [{ name: "buy_joker", input: { joker_id: "small_battery" } }] }),
      reply({ calls: [{ name: "leave_shop", input: {} }] }),
      reply({ calls: [{ name: "play_cards", input: { indices: [0, 1, 2, 3, 4] } }] }),
      reply({ calls: [{ name: "buy_joker", input: { joker_id: "chip_engine" } }] }),
      reply({ calls: [{ name: "leave_shop", input: {} }] }),
      reply({ calls: [{ name: "play_cards", input: { indices: [0, 1, 2, 3, 4] } }] }),
      reply({ calls: [{ name: "play_cards", input: { indices: [0, 1, 2, 3, 4] } }] }),
    ]);

    const { rows } = await runCodePhasesSweep({
      runs: 1,
      arms: ["all-llm", "code-overreach"],
      scenarios: [cp02],
      modelOverride: combinedModel,
      emit: (l) => emitted.push(l),
    });

    assert.equal(rows.length, 2);
    const llmRow = rows[0]!;
    const overreachRow = rows[1]!;

    assert.equal(llmRow.arm, "all-llm");
    assert.equal(llmRow.pass, true);
    assert.equal(llmRow.code_steps, 0);
    assert.equal(llmRow.skipped_blinds, 1);

    assert.equal(overreachRow.arm, "code-overreach");
    assert.equal(overreachRow.pass, false);
    assert.equal(overreachRow.skipped_blinds, 0);
    assert.match(overreachRow.reason ?? "", /The Nullifier/);

    assert.ok(emitted.some((l) => l.startsWith("# code-phases-sc068")));
    assert.equal(emitted.filter((l) => l.startsWith("RIOJA_ROW ")).length, 2);
    assert.ok(emitted[emitted.length - 1]!.startsWith("RIOJA_SPENT_USD="));
  });

  it("handles max_tokens tool_use truncation and consecutive error aborts safely", async () => {
    const cp02 = CODE_PHASES_SCENARIOS[1]!;
    const model = scripted([
      reply({ calls: [{ name: "select_blind", input: {} }], stop: "max_tokens" }),
      reply({ text: "thinking without calling a tool" }),
      reply({ calls: [{ name: "skip_blind", input: {} }] }),
      reply({ calls: [{ name: "unknown_tool", input: {} }] }),
      reply({ calls: [{ name: "unknown_tool", input: {} }] }),
      reply({ calls: [{ name: "unknown_tool", input: {} }] }),
      reply({ calls: [{ name: "unknown_tool", input: {} }] }),
    ]);

    const res = await runCodePhasesTrial({ arm: "all-llm", scenario: cp02, modelOverride: model });
    assert.equal(res.pass, false);
    assert.equal(res.errors, 6);
    assert.match(res.reason ?? "", /consecutive tool errors/);
  });
});
