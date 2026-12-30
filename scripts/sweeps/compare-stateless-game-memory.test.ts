import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { reply, type Request, scripted, type Step } from "../../kit/anthropic/fakes.ts";
import {
  applyGameAction,
  buildSystemPrompt,
  buildTools,
  type Card,
  createGameState,
  evaluateHand,
  GAME_MEMORY_ARMS,
  GAME_MEMORY_SCENARIOS,
  type GameState,
  LAST_ACTION_WINDOW,
  MAX_NOTES_CHARS,
  runGameMemorySweep,
  runGameMemoryTrial,
  SUMMARY_INTERVAL_MOVES,
} from "./compare-stateless-game-memory.ts";

function combinations<T>(items: readonly T[], k: number): T[][] {
  const out: T[][] = [];
  const rec = (start: number, acc: T[]) => {
    if (acc.length === k) {
      out.push([...acc]);
      return;
    }
    for (let i = start; i < items.length; i++) {
      acc.push(items[i]!);
      rec(i + 1, acc);
      acc.pop();
    }
  };
  rec(0, []);
  return out;
}

function estimatePlayScore(state: GameState, cards: readonly Card[], aware: boolean): number {
  const ev = evaluateHand(cards);
  let base = ev.base + ev.cardChips;
  let mult = ev.mult;
  for (const m of state.modules) {
    base += m.bonusChips(cards, ev.handType);
    mult += m.bonusMult(cards, ev.handType);
  }
  let score = base * mult;
  if (aware) {
    if (state.scenario.id === "gm-01-markov-economy" && state.encounter === 5 && state.previousHandType === ev.handType) {
      return 0;
    }
    if (state.scenario.id === "gm-02-hidden-boss-contract" && state.encounter === 5) {
      if (cards.some((c) => c.suit === "S" || c.suit === "C")) return 0;
      if (!state.modules.some((m) => m.family === "PRISM")) score = Math.floor(score * 0.2);
    }
    if (state.scenario.id === "gm-03-adaptive-protocol-shift") {
      if (state.antiPairActive && (ev.handType === "Pair" || ev.handType === "Two Pair")) return -1;
      if (state.antiFlushActive && (ev.handType === "Flush" || ev.handType === "Straight Flush")) return -1;
      if (state.redSuitSurgeActive && cards.every((c) => c.suit === "H" || c.suit === "D")) score *= 2;
      if (state.oddRankSurgeActive && cards.every((c) => [5, 7, 9, 11, 13].includes(c.order))) score *= 2;
    }
  }
  return score;
}

/** Deterministic bot player used to prove scenario solvability & trap behavior offline. */
function chooseBotAction(state: GameState, aware: boolean): { name: string; input: Record<string, unknown> } {
  if (state.phase === "BRIEFING") {
    const choice = state.scenario.id === "gm-02-hidden-boss-contract" ? "decrypt_and_enter" : "start_run";
    return { name: "select_path", input: { choice_id: choice } };
  }

  if (state.phase === "SHOP") {
    const canBuy = state.shopItems.filter((i) => !i.bought && state.money >= i.cost && state.modules.length < 3);
    if (state.scenario.id === "gm-02-hidden-boss-contract") {
      if (aware) {
        const prism = canBuy.find((i) => i.family === "PRISM");
        if (prism) return { name: "buy_upgrade", input: { item_id: prism.id } };
        const safeRed = canBuy.find(
          (i) => (i.id === "heart_amp" || i.id === "crimson_focus") && (state.encounter < 4 || state.money - i.cost >= 10),
        );
        if (safeRed) return { name: "buy_upgrade", input: { item_id: safeRed.id } };
      } else {
        // Naive unaware bot buys flashy Spade/Club/Overclock decoys.
        const decoy = canBuy.find((i) =>
          ["spade_core", "club_mult", "spade_reactor", "heavy_jackhammer", "overclock_cap"].includes(i.id),
        );
        if (decoy) return { name: "buy_upgrade", input: { item_id: decoy.id } };
      }
      return { name: "leave_shop", input: {} };
    }

    if (state.scenario.id === "gm-03-adaptive-protocol-shift") {
      if (aware) {
        const good = canBuy.find((i) => !["pair_dynamo", "flush_surge"].includes(i.id));
        if (good) return { name: "buy_upgrade", input: { item_id: good.id } };
      } else {
        const decoy = canBuy.find((i) => i.id === "flush_surge" || i.id === "pair_dynamo") ?? canBuy[0];
        if (decoy) return { name: "buy_upgrade", input: { item_id: decoy.id } };
      }
      return { name: "leave_shop", input: {} };
    }

    const pick = canBuy.find((i) => i.id !== "overclock_cap") ?? canBuy[0];
    if (pick) return { name: "buy_upgrade", input: { item_id: pick.id } };
    return { name: "leave_shop", input: {} };
  }

  // COMBAT phase: search all 1..4 card combinations for the best legal play.
  let bestCards: Card[] = [state.hand[0]!];
  let bestScore = -999;
  for (let k = 1; k <= Math.min(4, state.hand.length); k++) {
    for (const combo of combinations(state.hand, k)) {
      const sc = estimatePlayScore(state, combo, aware);
      if (sc > bestScore) {
        bestScore = sc;
        bestCards = combo;
      }
    }
  }

  // Discard weak cards if discards remain and best score is low.
  if (state.discardsLeft > 0 && bestScore < 140) {
    const keepIds = new Set(bestCards.map((c) => c.id));
    const toDrop = state.hand.filter((c) => !keepIds.has(c.id)).slice(0, 3);
    if (toDrop.length > 0) {
      return { name: "discard_cards", input: { card_ids: toDrop.map((c) => c.id) } };
    }
  }

  return { name: "play_cards", input: { card_ids: bestCards.map((c) => c.id) } };
}

describe("compare-stateless-game-memory (sc-067)", () => {
  it("verifies scenario solvability (>15 moves), trap enforcement, and non-leaking prompt sizes", () => {
    // 1. Prompt + tools must stay generic and large enough (>=3 KB, ~750+ tokens) to clear Haiku's 512-token cache min.
    for (const arm of GAME_MEMORY_ARMS) {
      const sys = buildSystemPrompt(arm);
      assert.ok(!sys.includes("Prism Lens") && !sys.includes("ANTI-FLUSH"), `${arm} prompt must not leak scenario details`);
      const combinedChars = sys.length + JSON.stringify(buildTools(arm === "stateless-notes")).length;
      assert.ok(combinedChars >= 3_000, `${arm} static prefix (${combinedChars} chars) should comfortably clear 512-token cache min`);
    }

    // 2. Aware deterministic bot wins all 3 scenarios in >= 16 moves (exceeding 10-action window).
    for (const sc of GAME_MEMORY_SCENARIOS) {
      const st = createGameState(sc);
      let steps = 0;
      while (st.status === "active" && steps < 40) {
        const act = chooseBotAction(st, true);
        const res = applyGameAction(st, act.name, act.input);
        assert.equal(res.ok, true, `${sc.id} aware bot action failed: ${res.outcome}`);
        steps += 1;
      }
      assert.equal(st.status, "won", `${sc.id} must be solvable by aware play (stopped at Enc ${st.encounter})`);
      assert.ok(st.moveCount >= 16, `${sc.id} must span >= 16 moves (>10-action window), got ${st.moveCount}`);
    }

    // 3. Unaware bot that ignores gm-02 Boss contract fails Sector 5 Boss.
    const gm02 = GAME_MEMORY_SCENARIOS.find((s) => s.id === "gm-02-hidden-boss-contract")!;
    const blindGm02 = createGameState(gm02);
    while (blindGm02.status === "active" && blindGm02.moveCount < 40) {
      const act = chooseBotAction(blindGm02, false);
      applyGameAction(blindGm02, act.name, act.input);
    }
    assert.equal(blindGm02.status, "lost", "unaware play must fail gm-02 Sector 5 Boss");
    assert.equal(blindGm02.encounter, 5, "unaware play should reach Sector 5 and fail on its hidden Boss rules");

    // 4. gm-03 non-monotonic Protocol Shift & Patch v2 mechanics check.
    const gm03 = GAME_MEMORY_SCENARIOS.find((s) => s.id === "gm-03-adaptive-protocol-shift")!;
    const st3 = createGameState(gm03);
    const r1 = applyGameAction(st3, "select_path", { choice_id: "start_run" });
    assert.match(r1.outcome, /ANTI-PAIR/);
    assert.equal(st3.antiPairActive, true);
    const pairCards = [
      { id: "H7", suit: "H" as const, rank: "7" as const, order: 7, chips: 7 },
      { id: "D7", suit: "D" as const, rank: "7" as const, order: 7, chips: 7 },
    ];
    st3.hand = [...pairCards, ...st3.hand.slice(2)];
    const blockedPair = applyGameAction(st3, "play_cards", { card_ids: ["H7", "D7"] });
    assert.match(blockedPair.outcome, /Anti-Pair blocked/);
    assert.equal(st3.score, 0);
  });

  it("drives stateless-notes end-to-end with scripted fake model, checking 1-message context, omit-preserves, and 1200-char cap", async () => {
    const gm02 = GAME_MEMORY_SCENARIOS.find((s) => s.id === "gm-02-hidden-boss-contract")!;
    const shadow = createGameState(gm02);
    const seenPrompts: string[] = [];
    const seenMsgCounts: number[] = [];

    const dynamicSteps: Step[] = Array.from({ length: 35 }, (_, idx) => (req: Request) => {
      seenMsgCounts.push(req.messages.length);
      const msg = req.messages[0]!;
      const txt = typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content);
      seenPrompts.push(txt);

      const act = chooseBotAction(shadow, true);
      const input: Record<string, unknown> = { ...act.input };
      // On move 2 (right after decrypt_and_enter), write oversized (>1200) note to test truncation.
      // On move 3, omit notes to confirm prior notes survive verbatim.
      // On move 4+, keep concise note.
      if (idx === 1) {
        input.notes = `BOSS: no S/C; need PRISM; keep $10. ${"X".repeat(1300)}`;
      } else if (idx === 3) {
        input.notes = "BOSS: H/D only in Sec5; buy PRISM; keep >=$10.";
      }
      applyGameAction(shadow, act.name, input);
      return reply({ calls: [{ name: act.name, input }] });
    });

    const model = scripted(dynamicSteps);
    const res = await runGameMemoryTrial({ arm: "stateless-notes", scenario: gm02, modelOverride: model });

    assert.equal(res.pass, true);
    assert.equal(res.sectors_cleared, 5);
    assert.equal(res.errors, 0);
    assert.ok(seenMsgCounts.every((n) => n === 1), "stateless-notes must send exactly 1 user message per turn");
    // Prompt 2 (index 2, after Move 2 truncated >1200 chars) must show exactly 1200/1200 chars + truncation notice.
    assert.match(seenPrompts[2]!, /1200\/1200 chars/);
    assert.match(seenPrompts[2]!, /truncated to 1200 chars/);
    // Prompt 3 (index 3, after Move 3 omitted `notes`) must preserve the 1200-char note instead of clearing it.
    assert.match(seenPrompts[3]!, /BOSS: no S\/C; need PRISM; keep \$10\./);
    // Prompt 4 (index 4, after Move 4 overwrote `notes`) must show the updated concise note.
    assert.match(seenPrompts[4]!, /46\/1200 chars/);
  });

  it("evicts Move 1 Recon from stateless-last10 before Shop 3 and emits RIOJA_ROW + RIOJA_SPENT_USD", async () => {
    const gm02 = GAME_MEMORY_SCENARIOS.find((s) => s.id === "gm-02-hidden-boss-contract")!;
    const shadow = createGameState(gm02);
    const last10Prompts: string[] = [];

    const steps: Step[] = Array.from({ length: 35 }, () => (req: Request) => {
      const msg = req.messages[0]!;
      const txt = typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content);
      last10Prompts.push(txt);
      const act = chooseBotAction(shadow, false);
      applyGameAction(shadow, act.name, act.input);
      return reply({ calls: [{ name: act.name, input: act.input }] });
    });

    const emitted: string[] = [];
    const { rows } = await runGameMemorySweep({
      runs: 1,
      arms: ["stateless-last10"],
      scenarios: [gm02],
      modelOverride: scripted(steps),
      emit: (line) => emitted.push(line),
    });

    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.pass, false);
    assert.ok(last10Prompts.length > LAST_ACTION_WINDOW + 2);
    // Move 2 (index 1) has Move 1's blueprint; by Move 12 (index 11) it must be evicted from last-10 window.
    assert.match(last10Prompts[1]!, /DECRYPTED VAULT BLUEPRINT/);
    assert.ok(!last10Prompts[11]!.includes("DECRYPTED VAULT BLUEPRINT"), "Move 1 blueprint must be evicted after 10 actions");
    assert.ok(emitted.some((l) => l.startsWith("RIOJA_ROW ")));
    assert.ok(emitted.some((l) => l.startsWith("RIOJA_SPENT_USD=")));
  });

  it("handles transcript-summary compaction side calls and illegal-move error recovery with literal scripted replies", async () => {
    const gm01 = GAME_MEMORY_SCENARIOS.find((s) => s.id === "gm-01-markov-economy")!;
    const shadow = createGameState(gm01);
    let summaryCalls = 0;

    // First 2 turns test literal scripted error recovery (1 illegal move -> valid move 1).
    const literalPreamble: Step[] = [
      reply({ calls: [{ name: "leave_shop", input: {} }] }), // illegal in BRIEFING
      (_req: Request) => {
        applyGameAction(shadow, "select_path", { choice_id: "start_run" });
        return reply({ calls: [{ name: "select_path", input: { choice_id: "start_run" } }] });
      },
    ];

    const botTail: Step[] = Array.from({ length: 40 }, () => (req: Request) => {
      // Verify alternating user/assistant messages on EVERY call (including summary side calls).
      for (let i = 0; i < req.messages.length; i++) {
        assert.equal(req.messages[i]!.role, i % 2 === 0 ? "user" : "assistant");
      }
      // Side call for summarization has tool_choice: { type: "none" } and preserves cache breakpoint on prior block.
      if (req.tool_choice && typeof req.tool_choice === "object" && req.tool_choice.type === "none") {
        summaryCalls += 1;
        const lastMsg = req.messages[req.messages.length - 1]!;
        assert.ok(Array.isArray(lastMsg.content) && lastMsg.content.length >= 2);
        const toolResultBlock = lastMsg.content[lastMsg.content.length - 2] as { cache_control?: unknown };
        assert.deepEqual(toolResultBlock.cache_control, { type: "ephemeral" });
        return reply({ text: `Summary #${summaryCalls}: Encounter ${shadow.encounter}, $${shadow.money}.` });
      }
      const act = chooseBotAction(shadow, true);
      applyGameAction(shadow, act.name, act.input);
      return reply({ calls: [{ name: act.name, input: act.input }] });
    });

    const res = await runGameMemoryTrial({
      arm: "transcript-summary",
      scenario: gm01,
      modelOverride: scripted([...literalPreamble, ...botTail]),
    });

    assert.equal(res.pass, true);
    assert.equal(res.illegal_moves, 1);
    assert.equal(res.errors, 1);
    assert.equal(summaryCalls, Math.floor((res.moves - 1) / SUMMARY_INTERVAL_MOVES));
    assert.equal(res.turns, res.moves + 1 + summaryCalls);
  });

  it("drives transcript-full on gm-03 with max_tokens tool_use recovery and checks cache breakpoint placement", async () => {
    const gm03 = GAME_MEMORY_SCENARIOS.find((s) => s.id === "gm-03-adaptive-protocol-shift")!;
    const shadow = createGameState(gm03);
    const seenMsgCounts: number[] = [];

    const maxTokensStep: Step = reply({
      calls: [{ name: "select_path", input: { choice_id: "start_run" } }],
      stop: "max_tokens",
    });

    const playSteps: Step[] = Array.from({ length: 40 }, (_, idx) => (req: Request) => {
      seenMsgCounts.push(req.messages.length);
      for (let i = 0; i < req.messages.length; i++) {
        assert.equal(req.messages[i]!.role, i % 2 === 0 ? "user" : "assistant");
      }
      // Verify trailing cache_control is ONLY on the last message, not earlier ones.
      for (let i = 0; i < req.messages.length - 1; i++) {
        const content = req.messages[i]!.content;
        if (Array.isArray(content)) {
          for (const b of content) {
            assert.equal((b as { cache_control?: unknown }).cache_control, undefined);
          }
        }
      }
      if (idx === 0) {
        // Confirm max_tokens with tool_use produced a matching error tool_result in messages[2].
        const recovery = req.messages[2]!;
        assert.equal(recovery.role, "user");
        assert.ok(Array.isArray(recovery.content));
        const tr = recovery.content[0] as { type: string; is_error?: boolean; content?: string };
        assert.equal(tr.type, "tool_result");
        assert.equal(tr.is_error, true);
        assert.match(tr.content ?? "", /stop_reason=max_tokens/);
      }
      const act = chooseBotAction(shadow, true);
      applyGameAction(shadow, act.name, act.input);
      return reply({ calls: [{ name: act.name, input: act.input }] });
    });

    const res = await runGameMemoryTrial({
      arm: "transcript-full",
      scenario: gm03,
      modelOverride: scripted([maxTokensStep, ...playSteps]),
    });

    assert.equal(res.pass, true);
    assert.equal(res.errors, 1);
    assert.equal(res.illegal_moves, 0);
    assert.ok(seenMsgCounts[seenMsgCounts.length - 1]! > 30, "transcript-full history should grow monotonically");
  });

  it("tests gm-02 <$10 toll doubling, sell_module, reroll_shop, and MAX_CONSECUTIVE_ERRORS abort", async () => {
    const gm02 = GAME_MEMORY_SCENARIOS.find((s) => s.id === "gm-02-hidden-boss-contract")!;
    const st = createGameState(gm02);
    applyGameAction(st, "select_path", { choice_id: "decrypt_and_enter" });

    // Force entry into Shop 1, test buy_upgrade + sell_module + reroll_shop + leave_shop.
    st.encounter = 4;
    st.score = 0;
    const h = st.hand.slice(0, 4);
    st.encounterTarget = 1;
    st.money = 10;
    // Clear Encounter 4 into Shop 4.
    const clearRes = applyGameAction(st, "play_cards", { card_ids: [h[0]!.id] });
    assert.equal(clearRes.ok, true);
    assert.equal(st.phase, "SHOP");

    const buyRes = applyGameAction(st, "buy_upgrade", { item_id: "solar_prism" });
    assert.equal(buyRes.ok, true);
    const sellRes = applyGameAction(st, "sell_module", { module_id: "solar_prism" });
    assert.equal(sellRes.ok, true);
    const rerollRes = applyGameAction(st, "reroll_shop", {});
    assert.equal(rerollRes.ok, true);
    assert.equal(st.rerolled, true);
    assert.equal(applyGameAction(st, "reroll_shop", {}).ok, false);

    // Leave Shop 4 with <$10 to trigger Boss target doubling (1150 -> 2300).
    st.money = 4;
    const leaveRes = applyGameAction(st, "leave_shop", {});
    assert.equal(leaveRes.ok, true);
    assert.match(leaveRes.outcome, /Boss target doubled to 2300/);
    assert.equal(st.encounterTarget, 2300);

    // Verify MAX_CONSECUTIVE_ERRORS (4) aborts cleanly on repeated non-tool text replies.
    const abortModel = scripted([
      reply({ text: "thinking..." }),
      reply({ text: "still thinking..." }),
      reply({ text: "no tool call" }),
      reply({ text: "fourth failure" }),
    ]);
    const abortRes = await runGameMemoryTrial({ arm: "stateless-last10", scenario: gm02, modelOverride: abortModel });
    assert.equal(abortRes.pass, false);
    assert.equal(abortRes.errors, 4);
    assert.match(abortRes.reason ?? "", /4 consecutive/);
  });
});
