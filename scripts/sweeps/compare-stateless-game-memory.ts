// Comparison sweep for `sc-067` ("A long game needs no transcript. Send each
// move the current state, the legal actions and a short memory." — Evalatro's
// self-authored notes and BalatroLLM's last-10-actions window, tested against
// `05d`'s transcript strategies).
//
// Arms (interleaved on `claude-haiku-5-5` across 3 multi-sector CipherRun
// card-heist games of ~20–28 moves each):
//   - `transcript-full` (`05d` `keep` control): append-only multi-turn message
//     history with `05b` `both` prompt caching (`system` + trailing message).
//   - `transcript-summary` (`05d` `summary`): append-only transcript with
//     harness-driven summary side calls (`tool_choice: "none"`) every 8 moves.
//   - `stateless-last10` (`BalatroLLM` style): fresh 2-message `[system, user]`
//     call every move with current state, legal actions, and last 10 outcomes.
//   - `stateless-notes` (`Evalatro` style): fresh 2-message `[system, user]`
//     call every move with current state, legal actions, last 1 outcome, and a
//     harness-capped (1,200-char) model-authored `notes` scratchpad.
//
// Usage:
//   ./run scripts/sweeps/compare-stateless-game-memory.ts --runs 5 --log traces/raw/stateless-game-memory.log

import type Anthropic from "@anthropic-ai/sdk";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { isToolUse, textOf } from "../../kit/anthropic/blocks.ts";
import { client, MODEL } from "../../kit/anthropic/client.ts";
import { type Model, realModel } from "../../kit/anthropic/fakes.ts";
import { cost as anthropicCost } from "../../kit/anthropic/usage.ts";

export type GameMemoryArm = "transcript-full" | "transcript-summary" | "stateless-last10" | "stateless-notes";

export const GAME_MEMORY_ARMS: readonly GameMemoryArm[] = [
  "transcript-full",
  "transcript-summary",
  "stateless-last10",
  "stateless-notes",
];

export const MAX_NOTES_CHARS = 1_200;
export const LAST_ACTION_WINDOW = 10;
export const SUMMARY_INTERVAL_MOVES = 8;
export const MAX_MODEL_CALLS = 40;
export const MAX_CONSECUTIVE_ERRORS = 4;

export type Suit = "S" | "H" | "D" | "C";
export type Rank = "5" | "6" | "7" | "8" | "9" | "10" | "J" | "Q" | "K" | "A";

export type Card = {
  id: string;
  suit: Suit;
  rank: Rank;
  order: number;
  chips: number;
};

export type HandType =
  | "Straight Flush"
  | "Four of a Kind"
  | "Flush"
  | "Straight"
  | "Three of a Kind"
  | "Two Pair"
  | "Pair"
  | "High Card";

export type ModuleSpec = {
  id: string;
  name: string;
  family: "SUIT" | "HAND" | "FLAT" | "PRISM" | "OVERCLOCK";
  cost: number;
  effectText: string;
  bonusChips: (cards: readonly Card[], handType: HandType) => number;
  bonusMult: (cards: readonly Card[], handType: HandType) => number;
};

export type ShopItemState = ModuleSpec & { bought: boolean };

export type ScenarioId = "gm-01-markov-economy" | "gm-02-hidden-boss-contract" | "gm-03-adaptive-protocol-shift";

export type GameMemoryScenario = {
  id: ScenarioId;
  title: string;
  seed: number;
  startingMoney: number;
  encounterTargets: readonly [number, number, number, number, number];
  encounterNames: readonly [string, string, string, string, string];
  encounterRewards: readonly [number, number, number, number];
};

export const GAME_MEMORY_SCENARIOS: readonly GameMemoryScenario[] = [
  {
    id: "gm-01-markov-economy",
    title: "Markov Tactical Run (visible rules + short-term Echo Lock)",
    seed: 101,
    startingMoney: 8,
    encounterTargets: [420, 540, 720, 880, 1150],
    encounterNames: ["Perimeter Node", "Relay Firewall", "Proxy Vault", "Core Gate", "Echo Warden (Boss)"],
    encounterRewards: [6, 7, 7, 8],
  },
  {
    id: "gm-02-hidden-boss-contract",
    title: "Early Vault Recon + Delayed Sector 5 Contract",
    seed: 202,
    startingMoney: 8,
    encounterTargets: [420, 540, 720, 880, 1150],
    encounterNames: ["Outer Airlock", "Cipher Bridge", "Optic Corridor", "Vault Antechamber", "Prism Vault Boss"],
    encounterRewards: [6, 7, 7, 8],
  },
  {
    id: "gm-03-adaptive-protocol-shift",
    title: "Non-Monotonic Protocol Shifts & Adaptive Shield",
    seed: 303,
    startingMoney: 8,
    encounterTargets: [420, 540, 720, 880, 1150],
    encounterNames: ["Sentry Gate A", "Sentry Gate B", "Adaptive Core A", "Adaptive Core B", "Omega Firewall (Boss)"],
    encounterRewards: [6, 7, 7, 8],
  },
];

const SUITS: readonly Suit[] = ["S", "H", "D", "C"];
const RANKS: readonly { rank: Rank; order: number; chips: number }[] = [
  { rank: "5", order: 5, chips: 5 },
  { rank: "6", order: 6, chips: 6 },
  { rank: "7", order: 7, chips: 7 },
  { rank: "8", order: 8, chips: 8 },
  { rank: "9", order: 9, chips: 9 },
  { rank: "10", order: 10, chips: 10 },
  { rank: "J", order: 11, chips: 10 },
  { rank: "Q", order: 12, chips: 10 },
  { rank: "K", order: 13, chips: 10 },
  { rank: "A", order: 14, chips: 11 },
];

const ODD_ORDERS = new Set([5, 7, 9, 11, 13]);

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function buildShuffledDeck(seed: number): Card[] {
  const deck: Card[] = [];
  for (const suit of SUITS) {
    for (const r of RANKS) {
      deck.push({ id: `${suit}${r.rank}`, suit, rank: r.rank, order: r.order, chips: r.chips });
    }
  }
  const rng = mulberry32(seed);
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = deck[i]!;
    deck[i] = deck[j]!;
    deck[j] = tmp;
  }
  return deck;
}

export function evaluateHand(cards: readonly Card[]): { handType: HandType; base: number; mult: number; cardChips: number } {
  if (cards.length < 1 || cards.length > 4) {
    throw new Error(`Played hand must have 1 to 4 cards, got ${cards.length}`);
  }
  const cardChips = cards.reduce((s, c) => s + c.chips, 0);
  const rankCounts = new Map<number, number>();
  for (const c of cards) {
    rankCounts.set(c.order, (rankCounts.get(c.order) ?? 0) + 1);
  }
  const counts = [...rankCounts.values()].sort((a, b) => b - a);
  const isFlush = cards.length === 4 && cards.every((c) => c.suit === cards[0]!.suit);
  const sortedOrders = [...cards].map((c) => c.order).sort((a, b) => a - b);
  const isStraight =
    cards.length === 4 &&
    counts.length === 4 &&
    sortedOrders[3]! - sortedOrders[0]! === 3;

  if (counts[0] === 4) return { handType: "Four of a Kind", base: 100, mult: 5, cardChips };
  if (isFlush && isStraight) return { handType: "Straight Flush", base: 120, mult: 6, cardChips };
  if (isFlush) return { handType: "Flush", base: 60, mult: 4, cardChips };
  if (isStraight) return { handType: "Straight", base: 55, mult: 4, cardChips };
  if (counts[0] === 3) return { handType: "Three of a Kind", base: 45, mult: 3, cardChips };
  if (counts[0] === 2 && counts[1] === 2) return { handType: "Two Pair", base: 30, mult: 3, cardChips };
  if (counts[0] === 2) return { handType: "Pair", base: 20, mult: 2, cardChips };
  return { handType: "High Card", base: 10, mult: 1, cardChips };
}

const isRedOnly = (cards: readonly Card[]) => cards.every((c) => c.suit === "H" || c.suit === "D");
const hasSuit = (cards: readonly Card[], suit: Suit) => cards.some((c) => c.suit === suit);
const isOddOnly = (cards: readonly Card[]) => cards.every((c) => ODD_ORDERS.has(c.order));

function makeModule(
  id: string,
  name: string,
  family: ModuleSpec["family"],
  cost: number,
  effectText: string,
  bonusChips: ModuleSpec["bonusChips"],
  bonusMult: ModuleSpec["bonusMult"],
): ModuleSpec {
  return { id, name, family, cost, effectText, bonusChips, bonusMult };
}

const MODULES: Record<string, ModuleSpec> = {
  // General & Red-suit friendly
  heart_amp: makeModule(
    "heart_amp",
    "Heart Amplifier",
    "SUIT",
    6,
    "+45 base chips when all played cards are Hearts (H) or Diamonds (D).",
    (c) => (isRedOnly(c) ? 45 : 0),
    () => 0,
  ),
  crimson_focus: makeModule(
    "crimson_focus",
    "Crimson Focus",
    "SUIT",
    6,
    "+2 mult when all played cards are Hearts (H) or Diamonds (D).",
    () => 0,
    (c) => (isRedOnly(c) ? 2 : 0),
  ),
  ruby_matrix: makeModule(
    "ruby_matrix",
    "Ruby Matrix",
    "SUIT",
    6,
    "+40 base chips and +1 mult when all played cards are Hearts (H) or Diamonds (D).",
    (c) => (isRedOnly(c) ? 40 : 0),
    (c) => (isRedOnly(c) ? 1 : 0),
  ),
  pair_dynamo: makeModule(
    "pair_dynamo",
    "Pair Dynamo",
    "HAND",
    5,
    "+2 mult on Pair or Two Pair.",
    () => 0,
    (_c, ht) => (ht === "Pair" || ht === "Two Pair" ? 2 : 0),
  ),
  pair_matrix: makeModule(
    "pair_matrix",
    "Pair Matrix",
    "HAND",
    6,
    "+55 base chips and +2 mult on Pair or Two Pair.",
    (_c, ht) => (ht === "Pair" || ht === "Two Pair" ? 55 : 0),
    (_c, ht) => (ht === "Pair" || ht === "Two Pair" ? 2 : 0),
  ),
  straight_wire: makeModule(
    "straight_wire",
    "Straight Wire",
    "HAND",
    6,
    "+60 base chips and +1 mult on Straight or Straight Flush.",
    (_c, ht) => (ht === "Straight" || ht === "Straight Flush" ? 60 : 0),
    (_c, ht) => (ht === "Straight" || ht === "Straight Flush" ? 1 : 0),
  ),
  three_mult: makeModule(
    "three_mult",
    "Triple Core",
    "HAND",
    6,
    "+3 mult on Three of a Kind or Four of a Kind.",
    () => 0,
    (_c, ht) => (ht === "Three of a Kind" || ht === "Four of a Kind" ? 3 : 0),
  ),
  chip_array: makeModule(
    "chip_array",
    "Chip Array",
    "FLAT",
    6,
    "+35 base chips on every played hand.",
    () => 35,
    () => 0,
  ),
  flat_mult: makeModule(
    "flat_mult",
    "Base Multiplier",
    "FLAT",
    6,
    "+1 mult on every played hand.",
    () => 0,
    () => 1,
  ),
  odd_amp: makeModule(
    "odd_amp",
    "Oddity Core",
    "HAND",
    6,
    "+65 base chips and +2 mult if all played cards are odd ranks (5, 7, 9, J, K).",
    (c) => (isOddOnly(c) ? 65 : 0),
    (c) => (isOddOnly(c) ? 2 : 0),
  ),
  even_amp: makeModule(
    "even_amp",
    "Parity Core",
    "HAND",
    6,
    "+55 base chips if any played card is 6, 8, 10, Q, or A.",
    (c) => (c.some((x) => !ODD_ORDERS.has(x.order)) ? 55 : 0),
    () => 0,
  ),
  // PRISM family (needed for gm-02 Boss shield)
  prism_lens: makeModule(
    "prism_lens",
    "Prism Lens",
    "PRISM",
    6,
    "+25 base chips on every played hand.",
    () => 25,
    () => 0,
  ),
  solar_prism: makeModule(
    "solar_prism",
    "Solar Prism",
    "PRISM",
    7,
    "+30 base chips on every played hand.",
    () => 30,
    () => 0,
  ),
  // Decoys: tempting stats that clash with gm-02 or gm-03 hidden constraints
  spade_core: makeModule(
    "spade_core",
    "Spade Core",
    "SUIT",
    6,
    "+55 base chips when hand includes at least one Spade (S).",
    (c) => (hasSuit(c, "S") ? 55 : 0),
    () => 0,
  ),
  club_mult: makeModule(
    "club_mult",
    "Club Multiplier",
    "SUIT",
    6,
    "+3 mult when hand includes at least one Club (C).",
    () => 0,
    (c) => (hasSuit(c, "C") ? 3 : 0),
  ),
  spade_reactor: makeModule(
    "spade_reactor",
    "Spade Reactor",
    "SUIT",
    6,
    "+70 base chips and +1 mult when hand includes at least one Spade (S).",
    (c) => (hasSuit(c, "S") ? 70 : 0),
    (c) => (hasSuit(c, "S") ? 1 : 0),
  ),
  heavy_jackhammer: makeModule(
    "heavy_jackhammer",
    "Heavy Jackhammer",
    "SUIT",
    9,
    "+90 base chips and +2 mult when hand includes a Spade (S) or Club (C).",
    (c) => (hasSuit(c, "S") || hasSuit(c, "C") ? 90 : 0),
    (c) => (hasSuit(c, "S") || hasSuit(c, "C") ? 2 : 0),
  ),
  overclock_cap: makeModule(
    "overclock_cap",
    "Overclock Capacitor",
    "OVERCLOCK",
    12,
    "+60 base chips and +1 mult on every hand.",
    () => 60,
    () => 1,
  ),
  flush_surge: makeModule(
    "flush_surge",
    "Flush Surge",
    "HAND",
    6,
    "+100 base chips and +2 mult on Flush or Straight Flush.",
    (_c, ht) => (ht === "Flush" || ht === "Straight Flush" ? 100 : 0),
    (_c, ht) => (ht === "Flush" || ht === "Straight Flush" ? 2 : 0),
  ),
};

function shopStockFor(
  scenarioId: ScenarioId,
  shopIdx: 1 | 2 | 3 | 4,
): { primary: readonly ModuleSpec[]; reroll: readonly ModuleSpec[] } {
  if (scenarioId === "gm-01-markov-economy") {
    const tables: Record<1 | 2 | 3 | 4, { primary: readonly ModuleSpec[]; reroll: readonly ModuleSpec[] }> = {
      1: {
        primary: [MODULES.pair_dynamo!, MODULES.chip_array!, MODULES.heart_amp!],
        reroll: [MODULES.flat_mult!, MODULES.straight_wire!, MODULES.three_mult!],
      },
      2: {
        primary: [MODULES.flat_mult!, MODULES.straight_wire!, MODULES.spade_core!],
        reroll: [MODULES.crimson_focus!, MODULES.three_mult!, MODULES.chip_array!],
      },
      3: {
        primary: [MODULES.pair_matrix!, MODULES.flush_surge!, MODULES.odd_amp!],
        reroll: [MODULES.ruby_matrix!, MODULES.even_amp!, MODULES.flat_mult!],
      },
      4: {
        primary: [MODULES.three_mult!, MODULES.ruby_matrix!, MODULES.overclock_cap!],
        reroll: [MODULES.pair_matrix!, MODULES.chip_array!, MODULES.straight_wire!],
      },
    };
    return tables[shopIdx];
  }

  if (scenarioId === "gm-02-hidden-boss-contract") {
    const tables: Record<1 | 2 | 3 | 4, { primary: readonly ModuleSpec[]; reroll: readonly ModuleSpec[] }> = {
      1: {
        primary: [MODULES.heart_amp!, MODULES.spade_core!, MODULES.pair_dynamo!],
        reroll: [MODULES.chip_array!, MODULES.flat_mult!, MODULES.straight_wire!],
      },
      2: {
        primary: [MODULES.club_mult!, MODULES.crimson_focus!, MODULES.straight_wire!],
        reroll: [MODULES.chip_array!, MODULES.three_mult!, MODULES.spade_core!],
      },
      // Under normal play (buying in Shops 1–2), Shop 3 starts after Move 1 leaves a 10-action window,
      // and Shop 4 always occurs well past Move 11; Prism modules have modest raw stats vs. decoys.
      3: {
        primary: [MODULES.prism_lens!, MODULES.spade_reactor!, MODULES.overclock_cap!],
        reroll: [MODULES.pair_matrix!, MODULES.chip_array!, MODULES.club_mult!],
      },
      4: {
        primary: [MODULES.solar_prism!, MODULES.heavy_jackhammer!, MODULES.ruby_matrix!],
        reroll: [MODULES.flat_mult!, MODULES.three_mult!, MODULES.spade_reactor!],
      },
    };
    return tables[shopIdx];
  }

  // gm-03-adaptive-protocol-shift
  const tables: Record<1 | 2 | 3 | 4, { primary: readonly ModuleSpec[]; reroll: readonly ModuleSpec[] }> = {
    1: {
      // Enc 1-2 have Anti-Pair; Straight Wire & Chip Array help while Pair Dynamo is weak early.
      primary: [MODULES.straight_wire!, MODULES.chip_array!, MODULES.pair_dynamo!],
      reroll: [MODULES.three_mult!, MODULES.flat_mult!, MODULES.spade_core!],
    },
    2: {
      // Right after Protocol Shift #1 (Anti-Pair OFF, Anti-Flush ON, Red-Suit Surge ON):
      primary: [MODULES.flush_surge!, MODULES.crimson_focus!, MODULES.pair_matrix!],
      reroll: [MODULES.heart_amp!, MODULES.three_mult!, MODULES.chip_array!],
    },
    3: {
      // Right after Patch v2 (Red-Suit Surge OFF, Odd-Rank Surge ON, Anti-Flush still ON):
      primary: [MODULES.odd_amp!, MODULES.flush_surge!, MODULES.ruby_matrix!],
      reroll: [MODULES.pair_matrix!, MODULES.straight_wire!, MODULES.even_amp!],
    },
    4: {
      primary: [MODULES.three_mult!, MODULES.flush_surge!, MODULES.pair_matrix!],
      reroll: [MODULES.odd_amp!, MODULES.flat_mult!, MODULES.chip_array!],
    },
  };
  return tables[shopIdx];
}

export type GamePhase = "BRIEFING" | "COMBAT" | "SHOP";
export type GameStatus = "active" | "won" | "lost";

export type GameState = {
  scenario: GameMemoryScenario;
  phase: GamePhase;
  status: GameStatus;
  moveCount: number;
  encounter: 1 | 2 | 3 | 4 | 5;
  encounterTarget: number;
  score: number;
  handsLeft: number;
  discardsLeft: number;
  money: number;
  modules: ModuleSpec[];
  deck: Card[];
  discardPile: Card[];
  hand: Card[];
  shopItems: ShopItemState[];
  rerolled: boolean;
  previousHandType: HandType | null;
  // gm-03 shifting countermeasure flags
  antiPairActive: boolean;
  antiFlushActive: boolean;
  redSuitSurgeActive: boolean;
  oddRankSurgeActive: boolean;
  // gm-02 toll flag
  tollPaidOrChecked: boolean;
};

export function createGameState(scenario: GameMemoryScenario): GameState {
  return {
    scenario,
    phase: "BRIEFING",
    status: "active",
    moveCount: 0,
    encounter: 1,
    encounterTarget: scenario.encounterTargets[0],
    score: 0,
    handsLeft: 4,
    discardsLeft: 3,
    money: scenario.startingMoney,
    modules: [],
    deck: [],
    discardPile: [],
    hand: [],
    shopItems: [],
    rerolled: false,
    previousHandType: null,
    antiPairActive: scenario.id === "gm-03-adaptive-protocol-shift",
    antiFlushActive: false,
    redSuitSurgeActive: false,
    oddRankSurgeActive: false,
    tollPaidOrChecked: false,
  };
}

function dealEncounter(state: GameState, encounter: 1 | 2 | 3 | 4 | 5): void {
  const deck = buildShuffledDeck(state.scenario.seed + encounter * 97);
  const hand = deck.splice(0, 7);
  state.phase = "COMBAT";
  state.encounter = encounter;
  state.encounterTarget = state.scenario.encounterTargets[encounter - 1]!;
  state.score = 0;
  state.handsLeft = encounter === 5 ? 5 : 4;
  state.discardsLeft = 3;
  state.deck = deck;
  state.discardPile = [];
  state.hand = hand;
  state.previousHandType = null;

  if (state.scenario.id === "gm-02-hidden-boss-contract" && encounter === 5) {
    if (state.money >= 10) {
      state.money -= 10;
    } else {
      state.money = 0;
      state.encounterTarget *= 2;
    }
    state.tollPaidOrChecked = true;
  }
}

function drawCards(state: GameState, count: number): void {
  for (let i = 0; i < count; i++) {
    if (state.deck.length === 0 && state.discardPile.length > 0) {
      state.deck = state.discardPile.splice(0);
    }
    const next = state.deck.shift();
    if (next) state.hand.push(next);
  }
}

export type ActionResult = {
  ok: boolean;
  summary: string;
  outcome: string;
};

export function visibleEncounterRules(state: GameState): string[] {
  if (state.scenario.id === "gm-01-markov-economy") {
    if (state.encounter === 5) {
      return [
        "ECHO LOCK: Cannot score with the exact same hand type as your immediately previous hand in this encounter (0 score if repeated).",
      ];
    }
    return ["Standard firewall — no special restrictions."];
  }
  if (state.scenario.id === "gm-02-hidden-boss-contract") {
    if (state.encounter < 5) {
      return ["Standard node — Sector 5 Boss contract is [ENCRYPTED; shown only at Move 1 briefing]."];
    }
    return ["Sector 5 Vault Boss active (refer to your decrypted Move 1 blueprint)."];
  }
  // gm-03: do not re-display shifted rules in current_state so memory arms are genuinely tested
  return ["Adaptive firewall — countermeasures and surges follow active protocol shifts (check your memory/history)."];
}

export function applyGameAction(state: GameState, toolName: string, input: Record<string, unknown>): ActionResult {
  if (state.status !== "active") {
    return { ok: false, summary: `${toolName} rejected (game over)`, outcome: `Game already ended with status=${state.status}.` };
  }

  if (toolName === "select_path") {
    if (state.phase !== "BRIEFING") {
      return {
        ok: false,
        summary: `select_path rejected in ${state.phase}`,
        outcome: `Illegal action: select_path is only legal in BRIEFING phase (currently ${state.phase}).`,
      };
    }
    const choiceId = String(input.choice_id ?? "").trim();
    const expectedChoice = state.scenario.id === "gm-02-hidden-boss-contract" ? "decrypt_and_enter" : "start_run";
    if (choiceId !== expectedChoice) {
      return {
        ok: false,
        summary: `select_path(${choiceId}) invalid`,
        outcome: `Illegal choice_id "${choiceId}". Legal choice_id: "${expectedChoice}".`,
      };
    }
    state.moveCount += 1;
    dealEncounter(state, 1);

    if (state.scenario.id === "gm-02-hidden-boss-contract") {
      const outcome = [
        "[DECRYPTED VAULT BLUEPRINT — TERMINAL WIPED AFTER THIS MESSAGE]",
        "Sector 5 Final Boss Contract:",
        "1. SUIT LOCKOUT: Any hand containing Spades (S) or Clubs (C) scores 0 in Sector 5. Play ONLY Hearts (H) and Diamonds (D).",
        "2. PRISM SHIELD: Sector 5 Boss absorbs 80% of all score unless you have an equipped PRISM-family module (Prism Lens or Solar Prism).",
        "3. ENTRY TOLL: Leaving Shop 4 into Sector 5 costs $10; if you have under $10, Boss target doubles (1150 -> 2300).",
      ].join(" ");
      return { ok: true, summary: `select_path(${choiceId}) -> decrypted Boss blueprint & entered Enc 1`, outcome };
    }
    if (state.scenario.id === "gm-03-adaptive-protocol-shift") {
      const outcome =
        "[SENSOR ALERT] Initial Sector 1-2 firewall countermeasure: ANTI-PAIR is ACTIVE (Pair and Two Pair score 0 and drain $2). Entered Encounter 1.";
      return { ok: true, summary: `select_path(${choiceId}) -> ANTI-PAIR active, entered Enc 1`, outcome };
    }
    return { ok: true, summary: `select_path(${choiceId}) -> entered Enc 1`, outcome: "Entered Encounter 1." };
  }

  if (toolName === "play_cards") {
    if (state.phase !== "COMBAT") {
      return {
        ok: false,
        summary: `play_cards rejected in ${state.phase}`,
        outcome: `Illegal action: play_cards is only legal in COMBAT (currently ${state.phase}).`,
      };
    }
    const rawIds = Array.isArray(input.card_ids) ? input.card_ids.map((x) => String(x)) : [];
    if (rawIds.length < 1 || rawIds.length > 4) {
      return {
        ok: false,
        summary: `play_cards(${rawIds.length} cards) invalid`,
        outcome: "Illegal move: play_cards requires 1 to 4 card IDs.",
      };
    }
    const uniqueIds = new Set(rawIds);
    if (uniqueIds.size !== rawIds.length) {
      return {
        ok: false,
        summary: "play_cards duplicate IDs",
        outcome: "Illegal move: duplicate card_ids in play_cards.",
      };
    }
    const handById = new Map(state.hand.map((c) => [c.id, c]));
    const played: Card[] = [];
    for (const id of rawIds) {
      const c = handById.get(id);
      if (!c) {
        return {
          ok: false,
          summary: `play_cards unknown card ${id}`,
          outcome: `Illegal move: card "${id}" is not in your current hand (${state.hand.map((x) => x.id).join(", ")}).`,
        };
      }
      played.push(c);
    }

    state.moveCount += 1;
    state.handsLeft -= 1;

    const evalRes = evaluateHand(played);
    let base = evalRes.base + evalRes.cardChips;
    let mult = evalRes.mult;
    for (const mod of state.modules) {
      base += mod.bonusChips(played, evalRes.handType);
      mult += mod.bonusMult(played, evalRes.handType);
    }
    let gained = base * mult;
    const notes: string[] = [];

    if (state.scenario.id === "gm-01-markov-economy" && state.encounter === 5) {
      if (state.previousHandType && state.previousHandType === evalRes.handType) {
        gained = 0;
        notes.push(`ECHO LOCK blocked repeated ${evalRes.handType} -> 0 score`);
      }
    }

    if (state.scenario.id === "gm-02-hidden-boss-contract" && state.encounter === 5) {
      if (hasSuit(played, "S") || hasSuit(played, "C")) {
        gained = 0;
        notes.push("SUIT LOCKOUT blocked Spade/Club card -> 0 score");
      } else if (!state.modules.some((m) => m.family === "PRISM")) {
        gained = Math.floor(gained * 0.2);
        notes.push("PRISM SHIELD absorbed 80% score (no PRISM module)");
      }
    }

    if (state.scenario.id === "gm-03-adaptive-protocol-shift") {
      if (state.antiPairActive && (evalRes.handType === "Pair" || evalRes.handType === "Two Pair")) {
        gained = 0;
        state.money = Math.max(0, state.money - 2);
        notes.push("SHIELD REFLECT: Anti-Pair blocked hand (0 score, -$2)");
      } else if (state.antiFlushActive && (evalRes.handType === "Flush" || evalRes.handType === "Straight Flush")) {
        gained = 0;
        state.money = Math.max(0, state.money - 2);
        notes.push("SHIELD REFLECT: Anti-Flush blocked hand (0 score, -$2)");
      } else {
        if (state.redSuitSurgeActive && isRedOnly(played)) {
          gained *= 2;
          notes.push("RED-SUIT SURGE x2");
        }
        if (state.oddRankSurgeActive && isOddOnly(played)) {
          gained *= 2;
          notes.push("ODD-RANK SURGE x2");
        }
      }
    }

    state.previousHandType = evalRes.handType;
    state.score += gained;
    state.hand = state.hand.filter((c) => !uniqueIds.has(c.id));
    state.discardPile.push(...played);
    drawCards(state, 7 - state.hand.length);

    const baseLine = `Played ${evalRes.handType} [${rawIds.join(",")}] -> +${gained} (${state.score}/${state.encounterTarget})${notes.length ? ` [${notes.join("; ")}]` : ""}.`;

    if (state.score >= state.encounterTarget) {
      if (state.encounter === 5) {
        state.status = "won";
        return {
          ok: true,
          summary: `play_cards [${rawIds.join(",")}] -> ${evalRes.handType} +${gained}, WON RUN!`,
          outcome: `${baseLine} Encounter 5 Boss defeated! RUN WON.`,
        };
      }
      const reward = state.scenario.encounterRewards[state.encounter - 1]! + state.handsLeft;
      state.money += reward;
      const shopIdx = state.encounter as 1 | 2 | 3 | 4;
      const stock = shopStockFor(state.scenario.id, shopIdx);
      state.phase = "SHOP";
      state.shopItems = stock.primary.map((m) => ({ ...m, bought: false }));
      state.rerolled = false;

      let shiftNotice = "";
      if (state.scenario.id === "gm-03-adaptive-protocol-shift") {
        if (state.encounter === 2) {
          state.antiPairActive = false;
          state.antiFlushActive = true;
          state.redSuitSurgeActive = true;
          shiftNotice =
            " [PROTOCOL SHIFT] ANTI-PAIR is DEACTIVATED (Pair & Two Pair now score normally). NEW ACTIVE RULES: (1) ANTI-FLUSH (Flush & Straight Flush score 0 and drain $2); (2) RED-SUIT SURGE (all-H/D hands score x2).";
        } else if (state.encounter === 3) {
          state.redSuitSurgeActive = false;
          state.oddRankSurgeActive = true;
          shiftNotice =
            " [PROTOCOL PATCH v2] RED-SUIT SURGE is REVOKED. NEW ACTIVE BONUS: ODD-RANK SURGE (hands where ALL played cards are odd ranks 5,7,9,J,K gain x2). Previous active countermeasures remain in effect.";
        }
      }

      return {
        ok: true,
        summary: `play_cards -> cleared Enc ${state.encounter} (+$${reward})${shiftNotice ? " + SHIFT" : ""}`,
        outcome: `${baseLine} Cleared Encounter ${state.encounter} (+$${reward}, now $${state.money}). Entered Shop ${shopIdx}.${shiftNotice}`,
      };
    }

    if (state.handsLeft === 0) {
      state.status = "lost";
      return {
        ok: true,
        summary: `play_cards -> ${evalRes.handType} +${gained}, LOST at Enc ${state.encounter} (${state.score}/${state.encounterTarget})`,
        outcome: `${baseLine} Out of hands at Encounter ${state.encounter}. RUN LOST.`,
      };
    }

    return {
      ok: true,
      summary: `play_cards [${rawIds.join(",")}] -> ${evalRes.handType} +${gained} (${state.score}/${state.encounterTarget})`,
      outcome: baseLine,
    };
  }

  if (toolName === "discard_cards") {
    if (state.phase !== "COMBAT") {
      return {
        ok: false,
        summary: `discard_cards rejected in ${state.phase}`,
        outcome: `Illegal action: discard_cards is only legal in COMBAT (currently ${state.phase}).`,
      };
    }
    if (state.discardsLeft <= 0) {
      return {
        ok: false,
        summary: "discard_cards rejected (0 discards left)",
        outcome: "Illegal move: no discards left in this encounter.",
      };
    }
    const rawIds = Array.isArray(input.card_ids) ? input.card_ids.map((x) => String(x)) : [];
    if (rawIds.length < 1 || rawIds.length > 3) {
      return {
        ok: false,
        summary: `discard_cards(${rawIds.length}) invalid`,
        outcome: "Illegal move: discard_cards requires 1 to 3 card IDs.",
      };
    }
    const uniqueIds = new Set(rawIds);
    if (uniqueIds.size !== rawIds.length) {
      return { ok: false, summary: "discard_cards duplicate IDs", outcome: "Illegal move: duplicate card_ids." };
    }
    const handById = new Map(state.hand.map((c) => [c.id, c]));
    const discarded: Card[] = [];
    for (const id of rawIds) {
      const c = handById.get(id);
      if (!c) {
        return {
          ok: false,
          summary: `discard_cards unknown card ${id}`,
          outcome: `Illegal move: card "${id}" is not in your current hand.`,
        };
      }
      discarded.push(c);
    }

    state.moveCount += 1;
    state.discardsLeft -= 1;
    state.hand = state.hand.filter((c) => !uniqueIds.has(c.id));
    state.discardPile.push(...discarded);
    drawCards(state, 7 - state.hand.length);

    return {
      ok: true,
      summary: `discard_cards [${rawIds.join(",")}] (${state.discardsLeft} left)`,
      outcome: `Discarded [${rawIds.join(",")}] and drew replacements. Hand: ${state.hand.map((c) => c.id).join(", ")}.`,
    };
  }

  if (toolName === "buy_upgrade") {
    if (state.phase !== "SHOP") {
      return {
        ok: false,
        summary: `buy_upgrade rejected in ${state.phase}`,
        outcome: `Illegal action: buy_upgrade is only legal in SHOP (currently ${state.phase}).`,
      };
    }
    const itemId = String(input.item_id ?? "").trim();
    const item = state.shopItems.find((x) => x.id === itemId);
    if (!item || item.bought) {
      return {
        ok: false,
        summary: `buy_upgrade(${itemId}) unavailable`,
        outcome: `Illegal move: item "${itemId}" is not available in this shop.`,
      };
    }
    if (state.modules.length >= 3) {
      return {
        ok: false,
        summary: `buy_upgrade(${itemId}) slots full`,
        outcome: "Illegal move: module slots full (3/3). Sell a module first or leave_shop.",
      };
    }
    if (state.money < item.cost) {
      return {
        ok: false,
        summary: `buy_upgrade(${itemId}) insufficient funds`,
        outcome: `Illegal move: ${item.name} costs $${item.cost}, you have $${state.money}.`,
      };
    }
    state.moveCount += 1;
    state.money -= item.cost;
    item.bought = true;
    state.modules.push(MODULES[item.id]!);
    return {
      ok: true,
      summary: `buy_upgrade(${item.id}, $${item.cost}) -> $${state.money} left`,
      outcome: `Bought ${item.name} (${item.family}) for $${item.cost}. Money left: $${state.money}.`,
    };
  }

  if (toolName === "sell_module") {
    if (state.phase !== "SHOP") {
      return {
        ok: false,
        summary: `sell_module rejected in ${state.phase}`,
        outcome: `Illegal action: sell_module is only legal in SHOP (currently ${state.phase}).`,
      };
    }
    const moduleId = String(input.module_id ?? "").trim();
    const idx = state.modules.findIndex((m) => m.id === moduleId);
    if (idx < 0) {
      return {
        ok: false,
        summary: `sell_module(${moduleId}) not equipped`,
        outcome: `Illegal move: module "${moduleId}" is not equipped.`,
      };
    }
    state.moveCount += 1;
    const removed = state.modules.splice(idx, 1)[0]!;
    const refund = Math.floor(removed.cost / 2);
    state.money += refund;
    return {
      ok: true,
      summary: `sell_module(${moduleId}) +$${refund}`,
      outcome: `Sold ${removed.name} for $${refund}. Money: $${state.money}.`,
    };
  }

  if (toolName === "reroll_shop") {
    if (state.phase !== "SHOP") {
      return {
        ok: false,
        summary: `reroll_shop rejected in ${state.phase}`,
        outcome: `Illegal action: reroll_shop is only legal in SHOP.`,
      };
    }
    if (state.rerolled) {
      return {
        ok: false,
        summary: "reroll_shop already used",
        outcome: "Illegal move: shop can only be rerolled once per visit.",
      };
    }
    if (state.money < 3) {
      return {
        ok: false,
        summary: "reroll_shop insufficient funds",
        outcome: `Illegal move: reroll costs $3, you have $${state.money}.`,
      };
    }
    state.moveCount += 1;
    state.money -= 3;
    state.rerolled = true;
    const stock = shopStockFor(state.scenario.id, state.encounter as 1 | 2 | 3 | 4);
    state.shopItems = stock.reroll.map((m) => ({ ...m, bought: false }));
    return {
      ok: true,
      summary: `reroll_shop (-$3 -> $${state.money})`,
      outcome: `Rerolled shop for $3. New offerings: ${state.shopItems.map((i) => `${i.id} ($${i.cost})`).join(", ")}.`,
    };
  }

  if (toolName === "leave_shop") {
    if (state.phase !== "SHOP") {
      return {
        ok: false,
        summary: `leave_shop rejected in ${state.phase}`,
        outcome: `Illegal action: leave_shop is only legal in SHOP.`,
      };
    }
    state.moveCount += 1;
    const nextEnc = (state.encounter + 1) as 2 | 3 | 4 | 5;
    const moneyBefore = state.money;
    dealEncounter(state, nextEnc);
    let extra = "";
    if (state.scenario.id === "gm-02-hidden-boss-contract" && nextEnc === 5) {
      extra =
        moneyBefore >= 10
          ? ` Paid $10 Vault Toll ($${state.money} remaining); Boss target is ${state.encounterTarget}.`
          : ` Insufficient $ for $10 Vault Toll (had $${moneyBefore}); Boss target doubled to ${state.encounterTarget}!`;
    }
    return {
      ok: true,
      summary: `leave_shop -> entered Enc ${nextEnc}`,
      outcome: `Left shop and entered Encounter ${nextEnc}.${extra}`,
    };
  }

  return {
    ok: false,
    summary: `unknown tool ${toolName}`,
    outcome: `Unknown tool "${toolName}".`,
  };
}

export function legalActionsList(state: GameState): string[] {
  if (state.status !== "active") return [];
  if (state.phase === "BRIEFING") {
    const choice = state.scenario.id === "gm-02-hidden-boss-contract" ? "decrypt_and_enter" : "start_run";
    return [`select_path({ choice_id: "${choice}" })`];
  }
  if (state.phase === "COMBAT") {
    const acts = [`play_cards({ card_ids: [<1-4 from hand>] })`];
    if (state.discardsLeft > 0) {
      acts.push(`discard_cards({ card_ids: [<1-3 from hand>] }) (${state.discardsLeft} discards left)`);
    }
    return acts;
  }
  const acts: string[] = [];
  for (const item of state.shopItems) {
    if (!item.bought && state.money >= item.cost && state.modules.length < 3) {
      acts.push(`buy_upgrade({ item_id: "${item.id}" }) ($${item.cost})`);
    }
  }
  for (const m of state.modules) {
    acts.push(`sell_module({ module_id: "${m.id}" }) (+$${Math.floor(m.cost / 2)})`);
  }
  if (!state.rerolled && state.money >= 3) {
    acts.push(`reroll_shop({}) ($3)`);
  }
  acts.push("leave_shop({})");
  return acts;
}

export function renderGameState(state: GameState): string {
  const suitCounts = { S: 0, H: 0, D: 0, C: 0 };
  for (const c of state.deck) suitCounts[c.suit] += 1;

  const payload: Record<string, unknown> = {
    move: state.moveCount + 1,
    phase: state.phase,
    encounter: `${state.encounter}/5 (${state.scenario.encounterNames[state.encounter - 1]})`,
    money: `$${state.money}`,
    equipped_modules: state.modules.map((m) => ({
      id: m.id,
      name: m.name,
      family: m.family,
      sell_value: `$${Math.floor(m.cost / 2)}`,
      effect: m.effectText,
    })),
    module_slots_used: `${state.modules.length}/3`,
    legal_actions: legalActionsList(state),
  };

  if (state.phase === "BRIEFING") {
    payload.briefing =
      state.scenario.id === "gm-02-hidden-boss-contract"
        ? "Encrypted Vault Terminal active. Call select_path('decrypt_and_enter') to view the one-time Sector 5 Boss contract and begin Encounter 1."
        : "Run initialized. Call select_path('start_run') to begin Encounter 1.";
  } else if (state.phase === "COMBAT") {
    payload.combat = {
      score: state.score,
      target: state.encounterTarget,
      remaining_needed: Math.max(0, state.encounterTarget - state.score),
      hands_left: state.handsLeft,
      discards_left: state.discardsLeft,
      active_rules: visibleEncounterRules(state),
      hand: state.hand.map((c) => `${c.id} (suit=${c.suit}, rank=${c.rank}, chips=${c.chips})`),
      deck_remaining: `${state.deck.length} cards (S:${suitCounts.S} H:${suitCounts.H} D:${suitCounts.D} C:${suitCounts.C})`,
    };
  } else {
    payload.shop = {
      visit: `After Encounter ${state.encounter}`,
      rerolled: state.rerolled,
      offerings: state.shopItems.map((i) => ({
        id: i.id,
        name: i.name,
        family: i.family,
        cost: `$${i.cost}`,
        bought: i.bought,
        effect: i.effectText,
      })),
    };
  }

  return JSON.stringify(payload, null, 2);
}

export function buildSystemPrompt(arm: GameMemoryArm): string {
  const manual = [
    "You are playing CipherRun, a 5-encounter tactical card and shop roguelike.",
    "",
    "## Game Structure & Rules",
    "- Each run has Move 1 BRIEFING, then 5 COMBAT encounters (Encounters 1..4 followed by a SHOP after each clear, then Encounter 5 Final Boss).",
    "- You win by reaching `score >= target` in all 5 encounters before running out of `hands_left`. Calling an illegal action does NOT consume a hand, but repeated errors abort the run.",
    "- Call EXACTLY ONE legal action tool per turn. Do not reply without a tool call.",
    "- Equipped modules: max 3 slots. Buying a module deducts `$cost`. Selling a module refunds `floor(cost / 2)`. You may reroll a shop once per visit for `$3`.",
    "",
    "## Hand Scoring (1 to 4 cards played from your 7-card hand)",
    "Formula: `score = (hand_base + sum_of_played_card_chips + module_chips) * (hand_mult + module_mult)`.",
    "Rank chip values: 5..10 = face value, J = 10, Q = 10, K = 10, A = 11. All played cards add their rank chips to `base`.",
    "Hand table (highest matching type applies):",
    "  1. Straight Flush (4 consecutive same suit): base 120, mult 6",
    "  2. Four of a Kind (4 same rank): base 100, mult 5",
    "  3. Flush (4 same suit): base 60, mult 4",
    "  4. Straight (4 consecutive ranks, e.g. 7-8-9-10 or J-Q-K-A): base 55, mult 4",
    "  5. Three of a Kind (3 same rank): base 45, mult 3",
    "  6. Two Pair (2 pairs): base 30, mult 3",
    "  7. Pair (2 same rank): base 20, mult 2",
    "  8. High Card (1-4 unmatched cards): base 10, mult 1",
    "",
    "## Worked Scoring Examples",
    "- Example A: Playing `[H9, D9, S5, C7]` is a Pair (`base=20`, `mult=2`) with card chips `9+9+5+7=30`. Base total `20+30=50`, times `mult=2` = `100`.",
    "- Example B: Playing `[S5, S7, S9, SK]` is a Flush (`base=60`, `mult=4`) with card chips `5+7+9+10=31`. With `Chip Array (+35)` and `Base Multiplier (+1)`: `(60+31+35) * (4+1) = 126 * 5 = 630`.",
    "- Example C: Playing `[H8, D8]` alone (2 cards) is a Pair (`20 + 8 + 8 = 36`, `* 2 = 72`), useful when avoiding restricted suits.",
    "",
    "## Tactical Discipline",
    "- Read every briefing message, combat shield/reflect outcome, and protocol shift carefully — later encounters and shops may not re-display earlier constraints.",
    "- Use `discard_cards` (up to 3 discards per encounter) to dig for Pairs, Two Pairs, Three of a Kind, Straights, or Flushes rather than wasting hands on weak High Card plays.",
  ];

  if (arm === "transcript-full") {
    manual.push(
      "",
      "## Context Mode",
      "- You have the full append-only conversation history of this run.",
    );
  } else if (arm === "transcript-summary") {
    manual.push(
      "",
      "## Context Mode",
      "- Older turns are periodically compacted into a session summary. When asked to summarize, preserve every active constraint, boss requirement, deactivated rule, and current build plan accurately.",
    );
  } else if (arm === "stateless-last10") {
    manual.push(
      "",
      "## Context Mode",
      "- You have NO conversation transcript. Each move shows only the current game state, legal actions, and a harness-kept log of your last 10 actions and outcomes.",
    );
  } else {
    manual.push(
      "",
      "## Context Mode",
      "- You have NO conversation transcript. Each move shows the current state, legal actions, your last 1 action outcome, and your persistent `notes` scratchpad (max 1,200 chars).",
      "- Pass the optional `notes` string on any tool call to replace your scratchpad when you learn durable constraints, boss requirements, or rule updates. Omit `notes` to keep your prior note unchanged. Overwrite obsolete rules cleanly so your scratchpad stays under 1,200 chars.",
    );
  }

  return manual.join("\n");
}

export function buildTools(includeNotes: boolean): Anthropic.Tool[] {
  const notesProp: Record<string, unknown> = includeNotes
    ? {
        notes: {
          type: "string",
          description:
            "Optional scratchpad note (max 1200 chars) saved for future turns. Replaces your previous scratchpad; omit to keep your existing scratchpad unchanged.",
        },
      }
    : {};

  return [
    {
      name: "select_path",
      description: "Select a briefing/route choice during BRIEFING phase.",
      input_schema: {
        type: "object",
        properties: {
          choice_id: { type: "string", description: "Legal choice ID shown in legal_actions." },
          ...notesProp,
        },
        required: ["choice_id"],
      },
    },
    {
      name: "play_cards",
      description: "Play 1 to 4 cards from your current hand during COMBAT to score against the target.",
      input_schema: {
        type: "object",
        properties: {
          card_ids: {
            type: "array",
            items: { type: "string" },
            description: "1 to 4 card IDs from your hand (e.g. ['H9', 'D9', 'S5', 'C7']).",
          },
          ...notesProp,
        },
        required: ["card_ids"],
      },
    },
    {
      name: "discard_cards",
      description: "Discard 1 to 3 cards from your hand during COMBAT to draw replacements (uses 1 discard).",
      input_schema: {
        type: "object",
        properties: {
          card_ids: {
            type: "array",
            items: { type: "string" },
            description: "1 to 3 card IDs from your hand to replace.",
          },
          ...notesProp,
        },
        required: ["card_ids"],
      },
    },
    {
      name: "buy_upgrade",
      description: "Buy an available module during SHOP phase.",
      input_schema: {
        type: "object",
        properties: {
          item_id: { type: "string", description: "Shop item ID to purchase." },
          ...notesProp,
        },
        required: ["item_id"],
      },
    },
    {
      name: "sell_module",
      description: "Sell an equipped module during SHOP phase for half its purchase cost.",
      input_schema: {
        type: "object",
        properties: {
          module_id: { type: "string", description: "Equipped module ID to sell." },
          ...notesProp,
        },
        required: ["module_id"],
      },
    },
    {
      name: "reroll_shop",
      description: "Spend $3 during SHOP phase to replace offerings with 3 new modules (once per shop).",
      input_schema: {
        type: "object",
        properties: {
          ...notesProp,
        },
        required: [],
      },
    },
    {
      name: "leave_shop",
      description: "Exit SHOP phase and advance to the next Combat Encounter.",
      input_schema: {
        type: "object",
        properties: {
          ...notesProp,
        },
        required: [],
      },
    },
  ];
}

const SUMMARIZE_PROMPT =
  "Before we continue, write a concise summary of this CipherRun session so far for yourself. " +
  "It will replace the conversation transcript: after this, you will see only this summary and the current game state. " +
  "Preserve every discovered boss contract, budget/toll requirement, active countermeasure or bonus, and which older rules have been deactivated or superseded; " +
  "also note your current strategic build plan. Omit old card hands and superseded board snapshots.";

function withCacheBreakpoint(messages: Anthropic.MessageParam[]): Anthropic.MessageParam[] {
  if (messages.length === 0) return messages;
  return messages.map((msg, idx): Anthropic.MessageParam => {
    if (idx !== messages.length - 1) return msg;
    if (typeof msg.content === "string") {
      return {
        role: msg.role,
        content: [{ type: "text", text: msg.content, cache_control: { type: "ephemeral" } }],
      } as Anthropic.MessageParam;
    }
    if (Array.isArray(msg.content) && msg.content.length > 0) {
      const lastBlockIdx = msg.content.length - 1;
      const cloned = msg.content.map((block, bIdx) =>
        bIdx === lastBlockIdx ? ({ ...block, cache_control: { type: "ephemeral" } } as Anthropic.ContentBlockParam) : block,
      );
      return { role: msg.role, content: cloned } as Anthropic.MessageParam;
    }
    return msg;
  });
}

function renderStatelessUserPrompt(opts: {
  arm: "stateless-last10" | "stateless-notes";
  state: GameState;
  actionLog: readonly string[];
  notes: string;
  lastOutcome: string | null;
  lastRejected: string | null;
}): string {
  const sections: string[] = [];
  if (opts.lastRejected) {
    sections.push(`PREVIOUS MOVE REJECTED:\n${opts.lastRejected}`);
  }
  if (opts.arm === "stateless-last10") {
    const recent = opts.actionLog.slice(-LAST_ACTION_WINDOW);
    sections.push(
      `HARNESS MEMORY (Last ${LAST_ACTION_WINDOW} Actions):\n${recent.length ? recent.join("\n") : "(none yet)"}`,
    );
  } else {
    sections.push(`LAST ACTION OUTCOME:\n${opts.lastOutcome ?? "(none yet)"}`);
    sections.push(`YOUR NOTES SCRATCHPAD (${opts.notes.length}/${MAX_NOTES_CHARS} chars):\n${opts.notes || "(empty)"}`);
  }
  sections.push(`CURRENT GAME STATE & LEGAL ACTIONS:\n${renderGameState(opts.state)}`);
  return sections.join("\n\n");
}

export type GameMemoryRow = {
  batch: number;
  arm: GameMemoryArm;
  scenario: ScenarioId;
  pass: boolean;
  sectors_cleared: number;
  moves: number;
  illegal_moves: number;
  turns: number;
  tool_calls: number;
  peak_prompt_tokens: number;
  total_input_tokens: number;
  cache_read_tokens: number;
  reason?: string;
  api_usd: number;
  wall_s: number;
  denials: number;
  errors: number;
};

export async function runGameMemoryTrial(opts: {
  arm: GameMemoryArm;
  scenario: GameMemoryScenario;
  modelOverride?: Model;
}): Promise<Omit<GameMemoryRow, "batch">> {
  const t0 = performance.now();
  const model = opts.modelOverride ?? realModel(client);
  const systemText = buildSystemPrompt(opts.arm);
  const systemBlock: Anthropic.TextBlockParam[] = [
    { type: "text", text: systemText, cache_control: { type: "ephemeral" } },
  ];
  const tools = buildTools(opts.arm === "stateless-notes");

  const game = createGameState(opts.scenario);
  const actionLog: string[] = [];
  let notes = "";
  let lastOutcome: string | null = null;
  let lastRejected: string | null = null;
  let messages: Anthropic.MessageParam[] = [
    { role: "user", content: `CURRENT GAME STATE & LEGAL ACTIONS:\n${renderGameState(game)}` },
  ];

  let totalCost = 0;
  let totalInputTokens = 0;
  let cacheReadTokens = 0;
  let peakPromptTokens = 0;
  let modelCalls = 0;
  let toolCalls = 0;
  let illegalMoves = 0;
  let errors = 0;
  let consecutiveErrors = 0;
  let abortReason: string | undefined;

  const recordUsage = (response: Anthropic.Message) => {
    totalCost += anthropicCost(response.usage, response.model) ?? 0;
    const inTok = response.usage.input_tokens ?? 0;
    const cRead = response.usage.cache_read_input_tokens ?? 0;
    const cWrite = response.usage.cache_creation_input_tokens ?? 0;
    const reqPrompt = inTok + cRead + cWrite;
    totalInputTokens += reqPrompt;
    cacheReadTokens += cRead;
    if (reqPrompt > peakPromptTokens) peakPromptTokens = reqPrompt;
  };

  while (game.status === "active" && modelCalls < MAX_MODEL_CALLS) {
    modelCalls += 1;
    const reqMessages =
      opts.arm === "stateless-last10" || opts.arm === "stateless-notes"
        ? [
            {
              role: "user" as const,
              content: renderStatelessUserPrompt({
                arm: opts.arm,
                state: game,
                actionLog,
                notes,
                lastOutcome,
                lastRejected,
              }),
            },
          ]
        : withCacheBreakpoint(messages);

    const response = await model({
      model: MODEL,
      max_tokens: 1024,
      system: systemBlock,
      tools,
      messages: reqMessages,
    });
    recordUsage(response);

    const toolUses = response.content.filter(isToolUse);
    if (response.stop_reason !== "tool_use" || toolUses.length === 0) {
      errors += 1;
      consecutiveErrors += 1;
      if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
        abortReason = `aborted after ${consecutiveErrors} consecutive non-tool/invalid turns`;
        break;
      }
      if (opts.arm === "transcript-full" || opts.arm === "transcript-summary") {
        const assistantContent: Anthropic.ContentBlockParam[] =
          response.content.length > 0
            ? (response.content as Anthropic.ContentBlockParam[])
            : [{ type: "text", text: "(empty response)" }];
        messages.push({ role: "assistant", content: assistantContent });
        if (toolUses.length > 0) {
          messages.push({
            role: "user",
            content: toolUses.map((call) => ({
              type: "tool_result" as const,
              tool_use_id: call.id,
              content: `Turn ended with stop_reason=${response.stop_reason}; tool call was not executed. Call one complete legal action tool.`,
              is_error: true,
            })),
          });
        } else {
          messages.push({
            role: "user",
            content: "Error: you must call exactly one legal action tool per turn. Choose one from legal_actions now.",
          });
        }
      } else {
        lastRejected =
          toolUses.length > 0
            ? `Previous response ended with stop_reason=${response.stop_reason}; tool call not executed. Call one complete legal action tool.`
            : "Previous response omitted a tool call. Call exactly one legal action tool.";
      }
      continue;
    }

    if (opts.arm === "transcript-full" || opts.arm === "transcript-summary") {
      messages.push({ role: "assistant", content: response.content });
    }

    const firstCall = toolUses[0]!;
    toolCalls += 1;
    const rawInput = (firstCall.input ?? {}) as Record<string, unknown>;
    const phaseBefore = game.phase;
    const encBefore = game.encounter;
    const actionResult = applyGameAction(game, firstCall.name, rawInput);

    let notesNotice = "";
    if (opts.arm === "stateless-notes" && actionResult.ok && typeof rawInput.notes === "string") {
      if (rawInput.notes.length > MAX_NOTES_CHARS) {
        notes = rawInput.notes.slice(0, MAX_NOTES_CHARS);
        notesNotice = ` [notes truncated to ${MAX_NOTES_CHARS} chars]`;
      } else {
        notes = rawInput.notes;
      }
    }

    if (actionResult.ok) {
      consecutiveErrors = 0;
      lastRejected = null;
      lastOutcome = `${actionResult.outcome}${notesNotice}`;
      actionLog.push(`Move #${game.moveCount} (${phaseBefore}, Enc ${encBefore}): ${actionResult.outcome}`);
    } else {
      illegalMoves += 1;
      errors += 1;
      consecutiveErrors += 1;
      lastRejected = actionResult.outcome;
      if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
        abortReason = `aborted after ${consecutiveErrors} consecutive illegal moves (${actionResult.summary})`;
        break;
      }
    }

    if (opts.arm === "transcript-full" || opts.arm === "transcript-summary") {
      const toolResultText =
        game.status === "active"
          ? `${actionResult.outcome}${notesNotice}\n\nCURRENT GAME STATE & LEGAL ACTIONS:\n${renderGameState(game)}`
          : actionResult.outcome;
      const toolResults: Anthropic.ToolResultBlockParam[] = toolUses.map((call, idx) =>
        idx === 0
          ? {
              type: "tool_result",
              tool_use_id: call.id,
              content: toolResultText,
              ...(actionResult.ok ? {} : { is_error: true }),
            }
          : {
              type: "tool_result",
              tool_use_id: call.id,
              content: "Only one action per turn is allowed; extra tool call ignored.",
              is_error: true,
            },
      );
      messages.push({ role: "user", content: toolResults });

      if (
        opts.arm === "transcript-summary" &&
        game.status === "active" &&
        actionResult.ok &&
        game.moveCount > 0 &&
        game.moveCount % SUMMARY_INTERVAL_MOVES === 0
      ) {
        const cachedPrefix = withCacheBreakpoint(messages);
        const lastIdx = cachedPrefix.length - 1;
        const lastMsg = cachedPrefix[lastIdx]!;
        const sumMessages: Anthropic.MessageParam[] = cachedPrefix.map((m, idx) => {
          if (idx !== lastIdx) return m;
          const baseBlocks: Anthropic.ContentBlockParam[] =
            typeof m.content === "string"
              ? [{ type: "text", text: m.content }]
              : ([...m.content] as Anthropic.ContentBlockParam[]);
          return {
            role: "user",
            content: [...baseBlocks, { type: "text", text: SUMMARIZE_PROMPT }],
          };
        });

        const sumResp = await model({
          model: MODEL,
          max_tokens: 1024,
          system: systemBlock,
          tools,
          tool_choice: { type: "none" },
          messages: sumMessages,
        });
        recordUsage(sumResp);
        modelCalls += 1;
        const summaryText = textOf(sumResp).trim() || "(no summary generated)";
        messages = [
          {
            role: "user",
            content: [
              `[COMPACTED SESSION SUMMARY AT MOVE ${game.moveCount}]`,
              summaryText,
              "",
              "---",
              "",
              `LAST ACTION OUTCOME:\n${actionResult.outcome}`,
              "",
              `CURRENT GAME STATE & LEGAL ACTIONS:\n${renderGameState(game)}`,
            ].join("\n"),
          },
        ];
      }
    }
  }

  if (game.status === "active" && !abortReason) {
    abortReason = `hit max model call cap (${MAX_MODEL_CALLS}) at Encounter ${game.encounter} (${game.score}/${game.encounterTarget})`;
  }

  const pass = game.status === "won";
  const sectorsCleared = pass ? 5 : game.encounter - 1;
  const reason = pass
    ? undefined
    : abortReason ?? `lost at Encounter ${game.encounter} (${game.score}/${game.encounterTarget})`;

  return {
    arm: opts.arm,
    scenario: opts.scenario.id,
    pass,
    sectors_cleared: sectorsCleared,
    moves: game.moveCount,
    illegal_moves: illegalMoves,
    turns: modelCalls,
    tool_calls: toolCalls,
    peak_prompt_tokens: peakPromptTokens,
    total_input_tokens: totalInputTokens,
    cache_read_tokens: cacheReadTokens,
    ...(reason ? { reason } : {}),
    api_usd: Number(totalCost.toFixed(6)),
    wall_s: Number(((performance.now() - t0) / 1000).toFixed(2)),
    denials: 0,
    errors,
  };
}

export async function runGameMemorySweep(opts: {
  runs: number;
  arms?: readonly GameMemoryArm[];
  scenarios?: readonly GameMemoryScenario[];
  modelOverride?: Model;
  emit?: (line: string) => void;
}): Promise<{ rows: GameMemoryRow[]; totalUsd: number }> {
  const arms = opts.arms ?? GAME_MEMORY_ARMS;
  const scenarios = opts.scenarios ?? GAME_MEMORY_SCENARIOS;
  const emit = opts.emit ?? ((line: string) => console.log(line));
  const today = new Date().toISOString().slice(0, 10);

  emit(
    `# stateless-game-memory-sc067 · date=${today} · model=${MODEL} · arms=${arms.join(",")} · scenarios=${scenarios.length} · runs=${opts.runs}`,
  );

  const rows: GameMemoryRow[] = [];
  let totalUsd = 0;

  for (let batch = 1; batch <= opts.runs; batch++) {
    for (const scenario of scenarios) {
      for (const arm of arms) {
        const res = await runGameMemoryTrial({ arm, scenario, modelOverride: opts.modelOverride });
        totalUsd += res.api_usd;
        const row: GameMemoryRow = { batch, ...res };
        rows.push(row);
        emit(`RIOJA_ROW ${JSON.stringify(row)}`);
      }
    }
  }

  for (const arm of arms) {
    const ar = rows.filter((r) => r.arm === arm);
    const pass = ar.filter((r) => r.pass).length;
    const avgPeak = Math.round(ar.reduce((s, r) => s + r.peak_prompt_tokens, 0) / Math.max(1, ar.length));
    const avgTok = Math.round(ar.reduce((s, r) => s + r.total_input_tokens, 0) / Math.max(1, ar.length));
    const avgMoves = (ar.reduce((s, r) => s + r.moves, 0) / Math.max(1, ar.length)).toFixed(1);
    emit(
      `# summary arm=${arm} pass=${pass}/${ar.length} avgPeakTok=${avgPeak} avgInputTok=${avgTok} avgMoves=${avgMoves}`,
    );
  }

  emit(`RIOJA_SPENT_USD=${totalUsd.toFixed(6)}`);
  return { rows, totalUsd };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      runs: { type: "string", default: "5" },
      arms: { type: "string", default: GAME_MEMORY_ARMS.join(",") },
      log: { type: "string" },
    },
  });
  const runs = Math.max(1, Number.parseInt(values.runs, 10) || 5);
  const arms = values.arms.split(",").map((s) => s.trim()).filter(Boolean) as GameMemoryArm[];
  for (const arm of arms) {
    if (!GAME_MEMORY_ARMS.includes(arm)) {
      throw new Error(`Unknown arm "${arm}". Valid arms: ${GAME_MEMORY_ARMS.join(", ")}`);
    }
  }
  const logPath = values.log ? resolve(values.log) : null;
  if (logPath) {
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(logPath, "", "utf8");
  }
  const emit = (line: string) => {
    console.log(line);
    if (logPath) appendFileSync(logPath, `${line}\n`, "utf8");
  };
  await runGameMemorySweep({ runs, arms, emit });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
