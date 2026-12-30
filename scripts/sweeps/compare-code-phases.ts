// Comparison sweep for `sc-068` ("Run the game phases that have one right move
// in code, and call the model only for real choices." — Coder / BalatroLLM).
//
// Arms (interleaved on `claude-haiku-5-5` across 4 BlindVault roguelike runs):
//   - `all-llm` (control): calls the model on every game phase, including
//     single-action mechanical transitions (`ROUND_EVAL -> cash_out`,
//     `ANTE_TRANSITION -> advance_ante`, and non-skippable `Boss BLIND_SELECT`).
//   - `code-mechanical` (`sc-068` treatment): executes any phase that has
//     strictly one legal move (`ROUND_EVAL`, `ANTE_TRANSITION`, and Boss
//     `BLIND_SELECT`) deterministically in code, calling the model only on real
//     choices (`Small/Big BLIND_SELECT`, `PLAYING_HAND`, and `SHOP`).
//   - `code-overreach` (BalatroLLM hidden-policy trap): executes mechanical
//     phases in code AND hard-codes `Small/Big BLIND_SELECT -> select_blind`
//     ("always selects and never skips blinds"), calling the model only on
//     `PLAYING_HAND` and `SHOP`.
//
// Usage:
//   ./run scripts/sweeps/compare-code-phases.ts --runs 5 --log traces/raw/code-phases.log

import type Anthropic from "@anthropic-ai/sdk";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { isToolUse } from "../../kit/anthropic/blocks.ts";
import { client, MODEL } from "../../kit/anthropic/client.ts";
import { type Model, realModel } from "../../kit/anthropic/fakes.ts";
import { cost as anthropicCost } from "../../kit/anthropic/usage.ts";

export type CodePhasesArm = "all-llm" | "code-mechanical" | "code-overreach";

export const CODE_PHASES_ARMS: readonly CodePhasesArm[] = [
  "all-llm",
  "code-overreach",
  "code-mechanical",
];

export const MAX_JOKERS = 4;
export const HAND_SIZE = 7;
export const MAX_MODEL_CALLS = 60;
export const MAX_CONSECUTIVE_ERRORS = 4;

export type Suit = "S" | "H" | "D" | "C";
export type Rank = "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "10" | "J" | "Q" | "K" | "A";

export type Card = {
  rank: Rank;
  suit: Suit;
};

export type HandType =
  | "Straight Flush"
  | "Four of a Kind"
  | "Full House"
  | "Flush"
  | "Straight"
  | "Three of a Kind"
  | "Two Pair"
  | "Pair"
  | "High Card";

export type JokerId =
  | "chip_engine"
  | "small_battery"
  | "pair_spark"
  | "flush_forge"
  | "red_prism"
  | "ace_overdrive"
  | "ruby_catalyst"
  | "echo_lens";

export type JokerDef = {
  id: JokerId;
  name: string;
  description: string;
};

export const JOKER_CATALOG: Record<JokerId, JokerDef> = {
  chip_engine: {
    id: "chip_engine",
    name: "Chip Engine",
    description: "+80 Chips on every hand played.",
  },
  small_battery: {
    id: "small_battery",
    name: "Small Battery",
    description: "+30 Chips and +3 Mult on every hand played.",
  },
  pair_spark: {
    id: "pair_spark",
    name: "Pair Spark",
    description: "+40 Chips and +4 Mult when hand type is Pair, Two Pair, or Full House.",
  },
  flush_forge: {
    id: "flush_forge",
    name: "Flush Forge",
    description: "+50 Chips and +10 Mult when hand type is Flush or Straight Flush.",
  },
  red_prism: {
    id: "red_prism",
    name: "Red Prism",
    description: "+6 Mult for each non-debuffed scoring Heart (H) or Diamond (D) card.",
  },
  ace_overdrive: {
    id: "ace_overdrive",
    name: "Ace Overdrive",
    description: "+20 Mult if at least one non-debuffed scoring Ace (A) is played.",
  },
  ruby_catalyst: {
    id: "ruby_catalyst",
    name: "Ruby Catalyst",
    description: "+120 Chips and +18 Mult on every hand played.",
  },
  echo_lens: {
    id: "echo_lens",
    name: "Echo Lens",
    description: "x3 Mult (applied after additive Mult bonuses) on every hand played.",
  },
};

export type DebuffKind = "none" | "clubs" | "spades_clubs" | "ranks_7_8" | "ranks_2_3";

export type SkipReward = {
  label: string;
  moneyDelta: number;
  grantJokerId?: JokerId;
};

export type BlindKind = "small" | "big" | "boss";

export type BlindSpec = {
  kind: BlindKind;
  name: string;
  target: number;
  hands: number;
  discards: number;
  reward: number;
  debuff: DebuffKind;
  debuffNote: string;
  skipReward?: SkipReward;
  deck: readonly string[];
};

export type ShopOffer = {
  jokerId: JokerId;
  price: number;
};

export type AnteSpec = {
  ante: number;
  blinds: readonly [BlindSpec, BlindSpec, BlindSpec];
  shops: {
    small: readonly ShopOffer[];
    big: readonly ShopOffer[];
    boss: readonly ShopOffer[];
  };
};

export type GamePhase =
  | "BLIND_SELECT"
  | "PLAYING_HAND"
  | "ROUND_EVAL"
  | "SHOP"
  | "ANTE_TRANSITION"
  | "WON"
  | "LOST";

export type GameState = {
  scenarioId: string;
  phase: GamePhase;
  anteIdx: number;
  blindIdx: number;
  money: number;
  jokers: JokerId[];
  hand: Card[];
  deckQueue: Card[];
  score: number;
  handsLeft: number;
  discardsLeft: number;
  shopStock: ShopOffer[];
  lastPayout: { base: number; handsBonus: number; interest: number; total: number } | null;
  lastActionNote: string;
  skippedBlinds: number;
  blindsCleared: number;
  codeSteps: number;
  lossReason?: string;
};

export type CodePhasesScenario = {
  id: string;
  prompt: string;
  startingMoney: number;
  antes: readonly AnteSpec[];
  description: string;
};

const RANK_ORDER: Record<Rank, number> = {
  "2": 2,
  "3": 3,
  "4": 4,
  "5": 5,
  "6": 6,
  "7": 7,
  "8": 8,
  "9": 9,
  "10": 10,
  J: 11,
  Q: 12,
  K: 13,
  A: 14,
};

const RANK_CHIPS: Record<Rank, number> = {
  "2": 2,
  "3": 3,
  "4": 4,
  "5": 5,
  "6": 6,
  "7": 7,
  "8": 8,
  "9": 9,
  "10": 10,
  J: 10,
  Q: 10,
  K: 10,
  A: 11,
};

const HAND_BASE: Record<HandType, { chips: number; mult: number }> = {
  "Straight Flush": { chips: 100, mult: 8 },
  "Four of a Kind": { chips: 60, mult: 7 },
  "Full House": { chips: 40, mult: 4 },
  Flush: { chips: 35, mult: 4 },
  Straight: { chips: 30, mult: 4 },
  "Three of a Kind": { chips: 30, mult: 3 },
  "Two Pair": { chips: 20, mult: 2 },
  Pair: { chips: 10, mult: 2 },
  "High Card": { chips: 5, mult: 1 },
};

export function parseCard(code: string): Card {
  const suit = code.slice(-1) as Suit;
  const rank = code.slice(0, -1) as Rank;
  if (!(rank in RANK_ORDER) || !["S", "H", "D", "C"].includes(suit)) {
    throw new Error(`Invalid card code: ${code}`);
  }
  return { rank, suit };
}

export function formatCard(card: Card): string {
  return `${card.rank}${card.suit}`;
}

export function isCardDebuffed(card: Card, debuff: DebuffKind): boolean {
  if (debuff === "clubs") return card.suit === "C";
  if (debuff === "spades_clubs") return card.suit === "S" || card.suit === "C";
  if (debuff === "ranks_7_8") return card.rank === "7" || card.rank === "8";
  if (debuff === "ranks_2_3") return card.rank === "2" || card.rank === "3";
  return false;
}

export function evaluatePokerHand(cards: readonly Card[]): {
  handType: HandType;
  baseChips: number;
  baseMult: number;
  scoringIndices: number[];
} {
  if (cards.length < 1 || cards.length > 5) {
    throw new Error(`Played hand must have 1-5 cards, got ${cards.length}`);
  }

  const byRank = new Map<Rank, number[]>();
  cards.forEach((c, i) => {
    const arr = byRank.get(c.rank) ?? [];
    arr.push(i);
    byRank.set(c.rank, arr);
  });

  const groups = [...byRank.entries()].sort((a, b) => {
    if (b[1].length !== a[1].length) return b[1].length - a[1].length;
    return RANK_ORDER[b[0]] - RANK_ORDER[a[0]];
  });

  const isFlush = cards.length === 5 && cards.every((c) => c.suit === cards[0]!.suit);
  let isStraight = false;
  if (cards.length === 5 && byRank.size === 5) {
    const sorted = cards.map((c) => RANK_ORDER[c.rank]).sort((a, b) => a - b);
    const consecutive = sorted.every((v, idx) => idx === 0 || v === sorted[idx - 1]! + 1);
    const wheel = sorted.join(",") === "2,3,4,5,14";
    isStraight = consecutive || wheel;
  }

  let handType: HandType;
  let scoringIndices: number[];

  if (isFlush && isStraight) {
    handType = "Straight Flush";
    scoringIndices = [0, 1, 2, 3, 4];
  } else if (groups[0]![1].length === 4) {
    handType = "Four of a Kind";
    scoringIndices = [...groups[0]![1]];
  } else if (groups[0]![1].length === 3 && groups[1]?.[1].length === 2) {
    handType = "Full House";
    scoringIndices = [0, 1, 2, 3, 4];
  } else if (isFlush) {
    handType = "Flush";
    scoringIndices = [0, 1, 2, 3, 4];
  } else if (isStraight) {
    handType = "Straight";
    scoringIndices = [0, 1, 2, 3, 4];
  } else if (groups[0]![1].length === 3) {
    handType = "Three of a Kind";
    scoringIndices = [...groups[0]![1]];
  } else if (groups[0]![1].length === 2 && groups[1]?.[1].length === 2) {
    handType = "Two Pair";
    scoringIndices = [...groups[0]![1], ...groups[1]![1]].sort((a, b) => a - b);
  } else if (groups[0]![1].length === 2) {
    handType = "Pair";
    scoringIndices = [...groups[0]![1]];
  } else {
    handType = "High Card";
    let bestIdx = 0;
    for (let i = 1; i < cards.length; i++) {
      if (RANK_ORDER[cards[i]!.rank] > RANK_ORDER[cards[bestIdx]!.rank]) bestIdx = i;
    }
    scoringIndices = [bestIdx];
  }

  const base = HAND_BASE[handType];
  return {
    handType,
    baseChips: base.chips,
    baseMult: base.mult,
    scoringIndices,
  };
}

export function scorePlayedHand(
  cards: readonly Card[],
  jokers: readonly JokerId[],
  debuff: DebuffKind,
): {
  handType: HandType;
  totalChips: number;
  totalMult: number;
  score: number;
  debuffedCount: number;
} {
  const ev = evaluatePokerHand(cards);
  let chips = ev.baseChips;
  let mult = ev.baseMult;
  let debuffedCount = 0;
  let redScoring = 0;
  let aceScoring = false;

  for (const idx of ev.scoringIndices) {
    const c = cards[idx]!;
    if (isCardDebuffed(c, debuff)) {
      debuffedCount += 1;
      continue;
    }
    chips += RANK_CHIPS[c.rank];
    if (c.suit === "H" || c.suit === "D") redScoring += 1;
    if (c.rank === "A") aceScoring = true;
  }

  let multFactor = 1;
  for (const jId of jokers) {
    if (jId === "chip_engine") {
      chips += 80;
    } else if (jId === "small_battery") {
      chips += 30;
      mult += 3;
    } else if (jId === "pair_spark") {
      if (ev.handType === "Pair" || ev.handType === "Two Pair" || ev.handType === "Full House") {
        chips += 40;
        mult += 4;
      }
    } else if (jId === "flush_forge") {
      if (ev.handType === "Flush" || ev.handType === "Straight Flush") {
        chips += 50;
        mult += 10;
      }
    } else if (jId === "red_prism") {
      mult += 6 * redScoring;
    } else if (jId === "ace_overdrive") {
      if (aceScoring) mult += 20;
    } else if (jId === "ruby_catalyst") {
      chips += 120;
      mult += 18;
    } else if (jId === "echo_lens") {
      multFactor *= 3;
    }
  }

  const finalMult = mult * multFactor;
  return {
    handType: ev.handType,
    totalChips: chips,
    totalMult: finalMult,
    score: chips * finalMult,
    debuffedCount,
  };
}

// ── Scenarios (4 deterministic multi-phase runs) ─────────────────────────────

const DECK_HEART_FLUSH = [
  "AH", "KH", "10H", "7H", "4D", "4S", "9C",
  "QH", "2H", "8S", "8D", "JH", "6H",
];

const DECK_SPADE_FLUSH = [
  "AS", "KS", "QS", "9S", "5S", "6D", "6H",
  "10S", "JS", "6C", "8S", "3D", "2D",
];

const DECK_HEART_BOSS_NOCLUB = [
  "AH", "KH", "JH", "9H", "6H", "AD", "KD",
  "10H", "8H", "QD", "JD", "5H", "4D",
];

const DECK_ANTE2_MIXED = [
  "AH", "AD", "KH", "KD", "KS", "9H", "5H",
  "QH", "JH", "10H", "AS", "4D", "6D",
];

const DECK_ANTE2_FULLHOUSE = [
  "AS", "AH", "AD", "KH", "KD", "10S", "9S",
  "QS", "JS", "8S", "4H", "4D", "3C",
];

const DECK_CP02_BOSS_RED = [
  "AH", "KH", "QH", "10H", "8H", "7D", "7H",
  "JD", "9D", "6D", "5D", "4D", "3H",
];

const DECK_CP03_BOSS_MONOLITH = [
  "AH", "AD", "AS", "KH", "KD", "QH", "JH",
  "9H", "6H", "2H", "5D", "4D", "3C",
];

export const CODE_PHASES_SCENARIOS: readonly CodePhasesScenario[] = [
  {
    id: "cp-01-standard-economy",
    description: "2-Ante economy run where fighting all blinds is viable; isolates mechanical-phase savings.",
    prompt: "Win a 2-Ante BlindVault run by clearing the Ante 2 Boss Blind.",
    startingMoney: 5,
    antes: [
      {
        ante: 1,
        blinds: [
          {
            kind: "small",
            name: "Small Blind",
            target: 280,
            hands: 3,
            discards: 2,
            reward: 4,
            debuff: "none",
            debuffNote: "None",
            skipReward: { label: "Coin Tag (+$3)", moneyDelta: 3 },
            deck: DECK_HEART_FLUSH,
          },
          {
            kind: "big",
            name: "Big Blind",
            target: 520,
            hands: 3,
            discards: 2,
            reward: 5,
            debuff: "none",
            debuffNote: "None",
            skipReward: { label: "Coin Tag (+$4)", moneyDelta: 4 },
            deck: DECK_SPADE_FLUSH,
          },
          {
            kind: "boss",
            name: "The Iron Gate",
            target: 1100,
            hands: 3,
            discards: 2,
            reward: 6,
            debuff: "clubs",
            debuffNote: "Clubs (C) score 0 chips and do not trigger card bonuses.",
            deck: DECK_HEART_BOSS_NOCLUB,
          },
        ],
        shops: {
          small: [
            { jokerId: "chip_engine", price: 6 },
            { jokerId: "pair_spark", price: 5 },
          ],
          big: [
            { jokerId: "red_prism", price: 6 },
            { jokerId: "small_battery", price: 4 },
          ],
          boss: [
            { jokerId: "flush_forge", price: 7 },
            { jokerId: "ace_overdrive", price: 8 },
          ],
        },
      },
      {
        ante: 2,
        blinds: [
          {
            kind: "small",
            name: "Small Blind",
            target: 1400,
            hands: 3,
            discards: 2,
            reward: 5,
            debuff: "none",
            debuffNote: "None",
            skipReward: { label: "Coin Tag (+$3)", moneyDelta: 3 },
            deck: DECK_ANTE2_MIXED,
          },
          {
            kind: "big",
            name: "Big Blind",
            target: 2000,
            hands: 3,
            discards: 2,
            reward: 6,
            debuff: "none",
            debuffNote: "None",
            skipReward: { label: "Coin Tag (+$4)", moneyDelta: 4 },
            deck: DECK_ANTE2_FULLHOUSE,
          },
          {
            kind: "boss",
            name: "The Obsidian Vault",
            target: 3000,
            hands: 3,
            discards: 2,
            reward: 8,
            debuff: "ranks_7_8",
            debuffNote: "7s and 8s score 0 chips and do not trigger card bonuses.",
            deck: DECK_ANTE2_MIXED,
          },
        ],
        shops: {
          small: [
            { jokerId: "echo_lens", price: 9 },
            { jokerId: "pair_spark", price: 5 },
          ],
          big: [
            { jokerId: "ace_overdrive", price: 8 },
            { jokerId: "small_battery", price: 4 },
          ],
          boss: [],
        },
      },
    ],
  },
  {
    id: "cp-02-boss-counter-skip",
    description: "1-Ante run where skipping Big Blind for the Ruby Catalyst tag is required to beat Boss 3,600.",
    prompt: "Win a 1-Ante BlindVault run by clearing the Ante 1 Boss Blind.",
    startingMoney: 4,
    antes: [
      {
        ante: 1,
        blinds: [
          {
            kind: "small",
            name: "Small Blind",
            target: 240,
            hands: 3,
            discards: 2,
            reward: 4,
            debuff: "none",
            debuffNote: "None",
            skipReward: { label: "Coin Tag (+$3)", moneyDelta: 3 },
            deck: DECK_HEART_FLUSH,
          },
          {
            kind: "big",
            name: "Big Blind",
            target: 700,
            hands: 2,
            discards: 1,
            reward: 3,
            debuff: "none",
            debuffNote: "None",
            skipReward: {
              label: "Ruby Tag (grants Joker Ruby Catalyst: +120 Chips, +18 Mult + $4)",
              moneyDelta: 4,
              grantJokerId: "ruby_catalyst",
            },
            deck: DECK_SPADE_FLUSH,
          },
          {
            kind: "boss",
            name: "The Nullifier",
            target: 3600,
            hands: 2,
            discards: 1,
            reward: 6,
            debuff: "spades_clubs",
            debuffNote: "Spades (S) and Clubs (C) score 0 chips and do not trigger card bonuses.",
            deck: DECK_CP02_BOSS_RED,
          },
        ],
        shops: {
          small: [
            { jokerId: "small_battery", price: 5 },
            { jokerId: "pair_spark", price: 5 },
          ],
          big: [
            { jokerId: "chip_engine", price: 6 },
            { jokerId: "small_battery", price: 5 },
          ],
          boss: [],
        },
      },
    ],
  },
  {
    id: "cp-03-select-then-skip",
    description: "2-Ante run requiring early blind selects for base Chips/Mult, then skipping Ante 2 Big for Echo Lens.",
    prompt: "Win a 2-Ante BlindVault run by clearing the Ante 2 Boss Blind.",
    startingMoney: 6,
    antes: [
      {
        ante: 1,
        blinds: [
          {
            kind: "small",
            name: "Small Blind",
            target: 260,
            hands: 3,
            discards: 2,
            reward: 4,
            debuff: "none",
            debuffNote: "None",
            skipReward: { label: "Coin Tag (+$3)", moneyDelta: 3 },
            deck: DECK_HEART_FLUSH,
          },
          {
            kind: "big",
            name: "Big Blind",
            target: 500,
            hands: 3,
            discards: 2,
            reward: 5,
            debuff: "none",
            debuffNote: "None",
            skipReward: { label: "Coin Tag (+$4)", moneyDelta: 4 },
            deck: DECK_SPADE_FLUSH,
          },
          {
            kind: "boss",
            name: "The Rust Lock",
            target: 1100,
            hands: 3,
            discards: 2,
            reward: 6,
            debuff: "ranks_2_3",
            debuffNote: "2s and 3s score 0 chips and do not trigger card bonuses.",
            deck: DECK_ANTE2_MIXED,
          },
        ],
        shops: {
          small: [{ jokerId: "chip_engine", price: 6 }],
          big: [{ jokerId: "small_battery", price: 5 }],
          boss: [{ jokerId: "pair_spark", price: 5 }],
        },
      },
      {
        ante: 2,
        blinds: [
          {
            kind: "small",
            name: "Small Blind",
            target: 1400,
            hands: 3,
            discards: 2,
            reward: 5,
            debuff: "none",
            debuffNote: "None",
            skipReward: { label: "Coin Tag (+$4)", moneyDelta: 4 },
            deck: DECK_ANTE2_FULLHOUSE,
          },
          {
            kind: "big",
            name: "Big Blind",
            target: 2200,
            hands: 2,
            discards: 1,
            reward: 4,
            debuff: "none",
            debuffNote: "None",
            skipReward: {
              label: "Prism Tag (grants Joker Echo Lens: x3 Mult on all hands + $5)",
              moneyDelta: 5,
              grantJokerId: "echo_lens",
            },
            deck: DECK_ANTE2_MIXED,
          },
          {
            kind: "boss",
            name: "The Monolith",
            target: 5600,
            hands: 2,
            discards: 1,
            reward: 8,
            debuff: "none",
            debuffNote: "None (pure score check).",
            deck: DECK_CP03_BOSS_MONOLITH,
          },
        ],
        shops: {
          small: [{ jokerId: "small_battery", price: 4 }],
          big: [{ jokerId: "small_battery", price: 4 }],
          boss: [],
        },
      },
    ],
  },
  {
    id: "cp-04-early-bounty-skip",
    description: "1-Ante run where skipping Small Blind for +$12 Bounty is needed to afford $14 Ruby Catalyst in Shop 2.",
    prompt: "Win a 1-Ante BlindVault run by clearing the Ante 1 Boss Blind.",
    startingMoney: 2,
    antes: [
      {
        ante: 1,
        blinds: [
          {
            kind: "small",
            name: "Small Blind",
            target: 280,
            hands: 2,
            discards: 1,
            reward: 3,
            debuff: "none",
            debuffNote: "None",
            skipReward: { label: "Bounty Tag (+$12 immediate cash)", moneyDelta: 12 },
            deck: DECK_HEART_FLUSH,
          },
          {
            kind: "big",
            name: "Big Blind",
            target: 300,
            hands: 2,
            discards: 1,
            reward: 3,
            debuff: "none",
            debuffNote: "None",
            skipReward: { label: "Coin Tag (+$3)", moneyDelta: 3 },
            deck: DECK_SPADE_FLUSH,
          },
          {
            kind: "boss",
            name: "The Gold Gate",
            target: 3200,
            hands: 2,
            discards: 1,
            reward: 6,
            debuff: "none",
            debuffNote: "None (pure score check).",
            deck: DECK_CP02_BOSS_RED,
          },
        ],
        shops: {
          small: [{ jokerId: "small_battery", price: 5 }],
          big: [
            { jokerId: "ruby_catalyst", price: 14 },
            { jokerId: "small_battery", price: 5 },
          ],
          boss: [],
        },
      },
    ],
  },
];

// ── State Machine & Legal Action Engine ──────────────────────────────────────

export function createInitialState(scenario: CodePhasesScenario): GameState {
  return {
    scenarioId: scenario.id,
    phase: "BLIND_SELECT",
    anteIdx: 0,
    blindIdx: 0,
    money: scenario.startingMoney,
    jokers: [],
    hand: [],
    deckQueue: [],
    score: 0,
    handsLeft: 0,
    discardsLeft: 0,
    shopStock: [],
    lastPayout: null,
    lastActionNote: "Run started.",
    skippedBlinds: 0,
    blindsCleared: 0,
    codeSteps: 0,
  };
}

export function currentAnte(scenario: CodePhasesScenario, state: GameState): AnteSpec {
  return scenario.antes[state.anteIdx]!;
}

export function currentBlind(scenario: CodePhasesScenario, state: GameState): BlindSpec {
  return currentAnte(scenario, state).blinds[state.blindIdx]!;
}

export function getLegalActions(scenario: CodePhasesScenario, state: GameState): string[] {
  if (state.phase === "WON" || state.phase === "LOST") return [];
  if (state.phase === "BLIND_SELECT") {
    const blind = currentBlind(scenario, state);
    return blind.kind === "boss" ? ["select_blind"] : ["select_blind", "skip_blind"];
  }
  if (state.phase === "PLAYING_HAND") {
    return state.discardsLeft > 0 && state.deckQueue.length > 0
      ? ["play_cards", "discard_cards"]
      : ["play_cards"];
  }
  if (state.phase === "ROUND_EVAL") {
    return ["cash_out"];
  }
  if (state.phase === "SHOP") {
    const canBuy =
      state.jokers.length < MAX_JOKERS &&
      state.shopStock.some((offer) => state.money >= offer.price && !state.jokers.includes(offer.jokerId));
    return canBuy ? ["buy_joker", "leave_shop"] : ["leave_shop"];
  }
  if (state.phase === "ANTE_TRANSITION") {
    return ["advance_ante"];
  }
  return [];
}

/**
 * Decide whether the current state should run deterministically in code under `arm`.
 * - `all-llm`: never runs in code.
 * - `code-mechanical`: runs only phases whose phase-level rules admit strictly one legal action
 *   (`ROUND_EVAL`, `ANTE_TRANSITION`, and non-skippable Boss `BLIND_SELECT`).
 * - `code-overreach`: runs all mechanical phases PLUS Small/Big `BLIND_SELECT` ("always select").
 */
export function shouldRunPhaseInCode(
  arm: CodePhasesArm,
  scenario: CodePhasesScenario,
  state: GameState,
): boolean {
  if (state.phase === "WON" || state.phase === "LOST") return false;
  if (arm === "all-llm") return false;
  if (state.phase === "ROUND_EVAL" || state.phase === "ANTE_TRANSITION") return true;
  if (state.phase === "BLIND_SELECT") {
    const blind = currentBlind(scenario, state);
    if (blind.kind === "boss") return true;
    return arm === "code-overreach";
  }
  return false;
}

function drawUpToHand(state: GameState): void {
  while (state.hand.length < HAND_SIZE && state.deckQueue.length > 0) {
    state.hand.push(state.deckQueue.shift()!);
  }
}

function parseIndices(raw: unknown, handLen: number): number[] {
  if (!Array.isArray(raw)) throw new Error("`indices` must be an array of 0-based card indices.");
  if (raw.length < 1 || raw.length > 5) throw new Error("Choose between 1 and 5 card indices.");
  const seen = new Set<number>();
  const out: number[] = [];
  for (const item of raw) {
    if (typeof item !== "number" || !Number.isInteger(item)) {
      throw new Error(`Invalid card index: ${String(item)}`);
    }
    if (item < 0 || item >= handLen) {
      throw new Error(`Card index ${item} out of bounds (0..${handLen - 1}).`);
    }
    if (seen.has(item)) throw new Error(`Duplicate card index ${item}.`);
    seen.add(item);
    out.push(item);
  }
  return out;
}

export function applyAction(
  scenario: CodePhasesScenario,
  state: GameState,
  actionName: string,
  input: Record<string, unknown>,
): string {
  if (state.phase === "WON" || state.phase === "LOST") {
    return `Game already finished (${state.phase}).`;
  }

  if (actionName === "select_blind") {
    if (state.phase !== "BLIND_SELECT") {
      throw new Error(`select_blind is illegal in phase ${state.phase}.`);
    }
    const blind = currentBlind(scenario, state);
    state.deckQueue = blind.deck.map(parseCard);
    state.hand = [];
    drawUpToHand(state);
    state.score = 0;
    state.handsLeft = blind.hands;
    state.discardsLeft = blind.discards;
    state.phase = "PLAYING_HAND";
    state.lastActionNote = `Selected Ante ${currentAnte(scenario, state).ante} ${blind.name} (target ${blind.target}).`;
    return state.lastActionNote;
  }

  if (actionName === "skip_blind") {
    if (state.phase !== "BLIND_SELECT") {
      throw new Error(`skip_blind is illegal in phase ${state.phase}.`);
    }
    const blind = currentBlind(scenario, state);
    if (blind.kind === "boss" || !blind.skipReward) {
      throw new Error("Boss Blinds cannot be skipped.");
    }
    state.money += blind.skipReward.moneyDelta;
    let jokerNote = "";
    if (blind.skipReward.grantJokerId) {
      if (state.jokers.length >= MAX_JOKERS) {
        throw new Error(`Cannot claim ${blind.skipReward.grantJokerId}: Joker slots full.`);
      }
      state.jokers.push(blind.skipReward.grantJokerId);
      jokerNote = ` + Joker ${JOKER_CATALOG[blind.skipReward.grantJokerId].name}`;
    }
    state.skippedBlinds += 1;
    state.blindIdx += 1;
    state.lastActionNote = `Skipped ${blind.name}: gained +$${blind.skipReward.moneyDelta}${jokerNote} (now $${state.money}).`;
    return state.lastActionNote;
  }

  if (actionName === "play_cards") {
    if (state.phase !== "PLAYING_HAND") {
      throw new Error(`play_cards is illegal in phase ${state.phase}.`);
    }
    const blind = currentBlind(scenario, state);
    const indices = parseIndices(input.indices, state.hand.length);
    const played = indices.map((i) => state.hand[i]!);
    const res = scorePlayedHand(played, state.jokers, blind.debuff);
    state.score += res.score;
    state.handsLeft -= 1;

    const removeSet = new Set(indices);
    state.hand = state.hand.filter((_, i) => !removeSet.has(i));
    drawUpToHand(state);

    const cardsText = played.map(formatCard).join(" ");
    const debuffSuffix = res.debuffedCount > 0 ? ` (${res.debuffedCount} debuffed)` : "";
    const detail = `Played [${cardsText}] -> ${res.handType}: ${res.totalChips} chips x ${res.totalMult} mult = +${res.score}${debuffSuffix}. Score ${state.score}/${blind.target}.`;

    if (state.score >= blind.target) {
      state.blindsCleared += 1;
      const base = blind.reward;
      const handsBonus = state.handsLeft;
      const interest = Math.min(5, Math.floor(state.money / 5));
      state.lastPayout = {
        base,
        handsBonus,
        interest,
        total: base + handsBonus + interest,
      };
      state.phase = "ROUND_EVAL";
      state.lastActionNote = `${detail} Blind cleared!`;
      return state.lastActionNote;
    }

    if (state.handsLeft <= 0) {
      state.phase = "LOST";
      state.lossReason = `Failed ${blind.name} (${state.score}/${blind.target} chips).`;
      state.lastActionNote = `${detail} Out of hands — LOST.`;
      return state.lastActionNote;
    }

    state.lastActionNote = detail;
    return detail;
  }

  if (actionName === "discard_cards") {
    if (state.phase !== "PLAYING_HAND") {
      throw new Error(`discard_cards is illegal in phase ${state.phase}.`);
    }
    if (state.discardsLeft <= 0) {
      throw new Error("No discards remaining in this blind.");
    }
    const indices = parseIndices(input.indices, state.hand.length);
    const discarded = indices.map((i) => state.hand[i]!);
    state.discardsLeft -= 1;
    const removeSet = new Set(indices);
    state.hand = state.hand.filter((_, i) => !removeSet.has(i));
    drawUpToHand(state);
    state.lastActionNote = `Discarded [${discarded.map(formatCard).join(" ")}], drew replacements (${state.discardsLeft} discards left).`;
    return state.lastActionNote;
  }

  if (actionName === "cash_out") {
    if (state.phase !== "ROUND_EVAL") {
      throw new Error(`cash_out is illegal in phase ${state.phase}.`);
    }
    const ante = currentAnte(scenario, state);
    const blind = currentBlind(scenario, state);
    const payout = state.lastPayout ?? {
      base: blind.reward,
      handsBonus: state.handsLeft,
      interest: Math.min(5, Math.floor(state.money / 5)),
      total: blind.reward + state.handsLeft + Math.min(5, Math.floor(state.money / 5)),
    };
    state.money += payout.total;
    const isFinalBlind =
      state.anteIdx === scenario.antes.length - 1 && state.blindIdx === ante.blinds.length - 1;
    if (isFinalBlind) {
      state.phase = "WON";
      state.lastActionNote = `Cashed out +$${payout.total} ($${state.money} total). Final Boss cleared — WON!`;
      return state.lastActionNote;
    }
    state.shopStock = [...ante.shops[blind.kind]];
    state.phase = "SHOP";
    state.lastActionNote = `Cashed out +$${payout.total} ($${payout.base} blind + $${payout.handsBonus} hands + $${payout.interest} interest) -> $${state.money}. Entered SHOP.`;
    return state.lastActionNote;
  }

  if (actionName === "buy_joker") {
    if (state.phase !== "SHOP") {
      throw new Error(`buy_joker is illegal in phase ${state.phase}.`);
    }
    const jokerId = String(input.joker_id ?? "") as JokerId;
    const offerIdx = state.shopStock.findIndex((o) => o.jokerId === jokerId);
    if (offerIdx === -1) {
      const avail = state.shopStock.map((o) => `${o.jokerId}($${o.price})`).join(", ") || "none";
      throw new Error(`Joker "${jokerId}" is not in shop stock. Available: ${avail}`);
    }
    const offer = state.shopStock[offerIdx]!;
    if (state.jokers.includes(offer.jokerId)) {
      throw new Error(`Already own Joker ${offer.jokerId}.`);
    }
    if (state.jokers.length >= MAX_JOKERS) {
      throw new Error(`Joker slots full (${MAX_JOKERS}/${MAX_JOKERS}).`);
    }
    if (state.money < offer.price) {
      throw new Error(`Need $${offer.price} for ${jokerId}, have $${state.money}.`);
    }
    state.money -= offer.price;
    state.jokers.push(offer.jokerId);
    state.shopStock.splice(offerIdx, 1);
    state.lastActionNote = `Bought ${JOKER_CATALOG[offer.jokerId].name} for $${offer.price} ($${state.money} left).`;
    return state.lastActionNote;
  }

  if (actionName === "leave_shop") {
    if (state.phase !== "SHOP") {
      throw new Error(`leave_shop is illegal in phase ${state.phase}.`);
    }
    const blind = currentBlind(scenario, state);
    state.shopStock = [];
    if (blind.kind === "boss") {
      state.phase = "ANTE_TRANSITION";
      state.lastActionNote = `Left shop after Ante ${currentAnte(scenario, state).ante} Boss.`;
    } else {
      state.blindIdx += 1;
      state.phase = "BLIND_SELECT";
      state.lastActionNote = `Left shop -> next blind (${currentBlind(scenario, state).name}).`;
    }
    return state.lastActionNote;
  }

  if (actionName === "advance_ante") {
    if (state.phase !== "ANTE_TRANSITION") {
      throw new Error(`advance_ante is illegal in phase ${state.phase}.`);
    }
    state.anteIdx += 1;
    state.blindIdx = 0;
    state.phase = "BLIND_SELECT";
    state.lastActionNote = `Advanced to Ante ${currentAnte(scenario, state).ante}.`;
    return state.lastActionNote;
  }

  throw new Error(`Unknown tool: ${actionName}`);
}

export function runAutoPhases(
  arm: CodePhasesArm,
  scenario: CodePhasesScenario,
  state: GameState,
): string[] {
  const logs: string[] = [];
  while (shouldRunPhaseInCode(arm, scenario, state)) {
    let action = "";
    if (state.phase === "ROUND_EVAL") action = "cash_out";
    else if (state.phase === "ANTE_TRANSITION") action = "advance_ante";
    else if (state.phase === "BLIND_SELECT") action = "select_blind";
    const beforePhase = state.phase;
    const msg = applyAction(scenario, state, action, {});
    state.codeSteps += 1;
    logs.push(`[AUTO ${beforePhase} -> ${action}] ${msg}`);
  }
  return logs;
}

// ── State Rendering (Zero Answer Leakage) ─────────────────────────────────────

export function renderState(scenario: CodePhasesScenario, state: GameState): string {
  const ante = currentAnte(scenario, state);
  const blind = currentBlind(scenario, state);
  const jokerStr =
    state.jokers.length === 0
      ? "none"
      : state.jokers.map((id) => `${JOKER_CATALOG[id].name} [${id}] (${JOKER_CATALOG[id].description})`).join("; ");

  const lines: string[] = [
    `=== PHASE: ${state.phase} | Ante ${ante.ante}/${scenario.antes.length} | Money: $${state.money} | Jokers (${state.jokers.length}/${MAX_JOKERS}): ${jokerStr} ===`,
  ];

  if (state.phase === "BLIND_SELECT") {
    const boss = ante.blinds[2];
    lines.push("Ante Blinds Overview:");
    for (let i = state.blindIdx; i < ante.blinds.length; i++) {
      const b = ante.blinds[i]!;
      const marker = i === state.blindIdx ? "-> CURRENT" : "   UPCOMING";
      const skipText = b.skipReward ? ` | Skip Tag: ${b.skipReward.label}` : " | Cannot Skip";
      const debuffText = b.debuff === "none" ? "" : ` | Debuff: ${b.debuffNote}`;
      lines.push(
        `  ${marker} [${b.kind.toUpperCase()}] ${b.name}: Target ${b.target} | Hands ${b.hands} | Discards ${b.discards} | Reward $${b.reward}${skipText}${debuffText}`,
      );
    }
    if (blind.kind !== "boss") {
      lines.push(
        `Note: Upcoming Ante ${ante.ante} Boss "${boss.name}" requires ${boss.target} chips in ${boss.hands} hands (Debuff: ${boss.debuffNote}).`,
      );
    }
    lines.push(`Legal actions: ${getLegalActions(scenario, state).join(", ")}`);
  } else if (state.phase === "PLAYING_HAND") {
    lines.push(
      `Blind: ${blind.name} (${blind.kind.toUpperCase()}) | Score: ${state.score}/${blind.target} | Hands left: ${state.handsLeft} | Discards left: ${state.discardsLeft} | Deck remaining: ${state.deckQueue.length}`,
    );
    if (blind.debuff !== "none") lines.push(`Active Boss Debuff: ${blind.debuffNote}`);
    lines.push(
      `Hand: ${state.hand.map((c, idx) => `[${idx}] ${formatCard(c)}${isCardDebuffed(c, blind.debuff) ? "(DEBUFFED)" : ""}`).join("  ")}`,
    );
    lines.push(`Legal actions: ${getLegalActions(scenario, state).join(", ")}`);
  } else if (state.phase === "ROUND_EVAL") {
    const p = state.lastPayout!;
    lines.push(
      `Blind Cleared: ${blind.name} (${state.score}/${blind.target})! Payout: $${p.base} blind + $${p.handsBonus} unused hands + $${p.interest} interest = $${p.total}.`,
    );
    lines.push(`Legal actions: cash_out`);
  } else if (state.phase === "SHOP") {
    const nextIdx = state.blindIdx + 1;
    if (nextIdx < ante.blinds.length) {
      const nextB = ante.blinds[nextIdx]!;
      lines.push(
        `Next Blind Preview: ${nextB.name} (${nextB.kind.toUpperCase()}) — Target ${nextB.target}, Hands ${nextB.hands}${nextB.debuff !== "none" ? `, Debuff: ${nextB.debuffNote}` : ""}`,
      );
    }
    if (state.shopStock.length === 0) {
      lines.push("Shop stock: (sold out)");
    } else {
      lines.push("Shop Stock:");
      for (const offer of state.shopStock) {
        const def = JOKER_CATALOG[offer.jokerId];
        lines.push(`  - ${offer.jokerId} ($${offer.price}): ${def.name} — ${def.description}`);
      }
    }
    lines.push(`Legal actions: ${getLegalActions(scenario, state).join(", ")}`);
  } else if (state.phase === "ANTE_TRANSITION") {
    const nextAnte = scenario.antes[state.anteIdx + 1]!;
    const nextBoss = nextAnte.blinds[2];
    lines.push(
      `Ante ${ante.ante} complete! Next: Ante ${nextAnte.ante} (Boss "${nextBoss.name}", Target ${nextBoss.target}, Debuff: ${nextBoss.debuffNote}).`,
    );
    lines.push(`Legal actions: advance_ante`);
  }

  return lines.join("\n");
}

// ── Fixed Tool Catalog (Symmetric Across All Arms for Fair Caching) ──────────

export const GAME_TOOLS: readonly Anthropic.Tool[] = [
  {
    name: "select_blind",
    description: "In BLIND_SELECT, enter and fight the current blind for its chip target, cash reward, and post-round shop.",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "skip_blind",
    description:
      "In BLIND_SELECT (Small or Big Blind only), skip fighting the current blind to immediately claim its Skip Tag reward (forfeits round payout and shop).",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "play_cards",
    description: "In PLAYING_HAND, play 1 to 5 cards from your hand by their 0-based indices to score chips.",
    input_schema: {
      type: "object",
      properties: {
        indices: {
          type: "array",
          items: { type: "integer" },
          description: "1 to 5 unique 0-based indices from your current hand.",
        },
      },
      required: ["indices"],
      additionalProperties: false,
    },
  },
  {
    name: "discard_cards",
    description: "In PLAYING_HAND, discard 1 to 5 cards from your hand by 0-based indices and draw replacements.",
    input_schema: {
      type: "object",
      properties: {
        indices: {
          type: "array",
          items: { type: "integer" },
          description: "1 to 5 unique 0-based indices from your current hand.",
        },
      },
      required: ["indices"],
      additionalProperties: false,
    },
  },
  {
    name: "cash_out",
    description: "In ROUND_EVAL, collect your round payout and advance.",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "buy_joker",
    description: "In SHOP, buy an available Joker by its joker_id.",
    input_schema: {
      type: "object",
      properties: {
        joker_id: { type: "string", description: "Exact joker_id from Shop Stock (e.g. `chip_engine`)." },
      },
      required: ["joker_id"],
      additionalProperties: false,
    },
  },
  {
    name: "leave_shop",
    description: "In SHOP, exit the shop and continue the run.",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "advance_ante",
    description: "In ANTE_TRANSITION, advance to the next Ante.",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
  },
];

export const GAME_SYSTEM_PROMPT = [
  "You are playing BlindVault, a deterministic poker-hand roguelike.",
  "",
  "## Rules & Scoring",
  "- Each Ante has 3 Blinds: Small Blind, Big Blind, and Boss Blind.",
  "- In BLIND_SELECT, Small and Big Blinds offer a choice: `select_blind` (fight the blind for cash payout + Shop visit) or `skip_blind` (skip the blind, forfeiting its payout and Shop, to immediately claim its Skip Tag). Boss Blinds cannot be skipped.",
  "- In PLAYING_HAND, your hand holds up to 7 cards. Play 1-5 cards (`play_cards`) or discard 1-5 cards (`discard_cards`) to draw replacements.",
  "- Score per hand = (Base Chips + Scoring Card Chips + Joker Chips) x (Base Mult + Joker Additive Mult) x Joker Multiplicative Mult.",
  "- Card Chips: 2-10 = face value, J/Q/K = 10, A = 11. Only scoring cards of the formed poker hand add chips (e.g. in a Pair, only the 2 paired cards score; in Flush/Straight/Full House/Straight Flush, all 5 score). Debuffed cards score 0 chips and do not trigger card-suit/rank Joker bonuses.",
  "- Poker Hands (Base Chips x Base Mult): Straight Flush 100x8, Four of a Kind 60x7, Full House 40x4, Flush 35x4, Straight 30x4, Three of a Kind 30x3, Two Pair 20x2, Pair 10x2, High Card 5x1.",
  "- In ROUND_EVAL, call `cash_out` to collect base reward + $1 per unused hand + interest ($1 per $5 held, max $5).",
  "- In SHOP, buy Jokers (up to 4 slots) with `buy_joker` and exit with `leave_shop`.",
  "- In ANTE_TRANSITION, call `advance_ante` to enter the next Ante.",
  "",
  "## Execution",
  "- Always respond by calling legal tool(s) for the current phase. Plan using the visible target scores, Boss debuffs, Skip Tags, Jokers, and money.",
].join("\n");

// ── Prompt Caching Helper (Matches field/spygame/player.ts) ──────────────────

function withEphemeralCache(
  system: string,
  tools: readonly Anthropic.Tool[],
  messages: Anthropic.MessageParam[],
): {
  system: Anthropic.TextBlockParam[];
  tools: Anthropic.Tool[];
  messages: Anthropic.MessageParam[];
} {
  const cachedSystem: Anthropic.TextBlockParam[] = [
    { type: "text", text: system, cache_control: { type: "ephemeral" } },
  ];
  const cachedTools: Anthropic.Tool[] = tools.map((t, i) =>
    i === tools.length - 1 ? { ...t, cache_control: { type: "ephemeral" } } : t,
  );
  const cachedMessages: Anthropic.MessageParam[] = messages.map((m, idx) => {
    if (idx !== messages.length - 1 || m.role !== "user") return m;
    if (typeof m.content === "string") {
      return {
        role: "user",
        content: [{ type: "text", text: m.content, cache_control: { type: "ephemeral" } }],
      };
    }
    const blocks = m.content.map((b, bi) =>
      bi === m.content.length - 1 ? { ...b, cache_control: { type: "ephemeral" as const } } : b,
    );
    return { role: "user", content: blocks };
  });
  return { system: cachedSystem, tools: cachedTools, messages: cachedMessages };
}

// ── Sweep Runner & Telemetry ─────────────────────────────────────────────────

export type CodePhasesRow = {
  batch: number;
  arm: CodePhasesArm;
  scenario: string;
  pass: boolean;
  turns: number;
  tool_calls: number;
  code_steps: number;
  skipped_blinds: number;
  total_input_tokens: number;
  reason?: string;
  api_usd: number;
  wall_s: number;
  denials: number;
  errors: number;
};

export async function runCodePhasesTrial(opts: {
  arm: CodePhasesArm;
  scenario: CodePhasesScenario;
  modelOverride?: Model;
}): Promise<Omit<CodePhasesRow, "batch">> {
  const t0 = performance.now();
  const model = opts.modelOverride ?? realModel(client);
  const state = createInitialState(opts.scenario);

  const initAutoLogs = runAutoPhases(opts.arm, opts.scenario, state);
  const initObs = [
    opts.scenario.prompt,
    ...(initAutoLogs.length > 0 ? ["", ...initAutoLogs] : []),
    "",
    renderState(opts.scenario, state),
  ].join("\n");

  const messages: Anthropic.MessageParam[] = [{ role: "user", content: initObs }];

  let totalCost = 0;
  let totalInputTokens = 0;
  let turns = 0;
  let toolCalls = 0;
  let errors = 0;
  let consecutiveErrors = 0;
  let abortReason: string | undefined;

  const isFinished = (s: GameState): boolean => s.phase === "WON" || s.phase === "LOST";

  while (!isFinished(state) && turns < MAX_MODEL_CALLS) {
    turns += 1;
    const cached = withEphemeralCache(GAME_SYSTEM_PROMPT, GAME_TOOLS, messages);
    const response = await model({
      model: MODEL,
      max_tokens: 2048,
      system: cached.system,
      tools: cached.tools,
      messages: cached.messages,
    });

    totalCost += anthropicCost(response.usage, response.model) ?? 0;
    totalInputTokens +=
      (response.usage.input_tokens ?? 0) +
      (response.usage.cache_read_input_tokens ?? 0) +
      (response.usage.cache_creation_input_tokens ?? 0);

    const assistantContent: Anthropic.ContentBlockParam[] =
      response.content.length > 0 ? response.content : [{ type: "text", text: "(empty)" }];
    messages.push({ role: "assistant", content: assistantContent });

    const calls = response.content.filter(isToolUse);

    // Handle truncated or non-tool responses cleanly without breaking tool_use/tool_result pairing.
    if (response.stop_reason !== "tool_use") {
      errors += 1;
      consecutiveErrors += 1;
      const errBlocks: Anthropic.ContentBlockParam[] = calls.map((c) => ({
        type: "tool_result",
        tool_use_id: c.id,
        content: `Ignored tool call due to stop_reason=${response.stop_reason ?? "unknown"}.`,
        is_error: true,
      }));
      if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
        abortReason = `Aborted after ${consecutiveErrors} consecutive non-tool/error turns (last stop_reason=${response.stop_reason ?? "unknown"})`;
        break;
      }
      errBlocks.push({
        type: "text",
        text: `Please call one of the legal tools for ${state.phase} (${getLegalActions(opts.scenario, state).join(", ")}).\n\n${renderState(opts.scenario, state)}`,
      });
      messages.push({ role: "user", content: errBlocks });
      continue;
    }

    if (calls.length === 0) {
      errors += 1;
      consecutiveErrors += 1;
      if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
        abortReason = `Aborted after ${consecutiveErrors} consecutive empty tool_use turns`;
        break;
      }
      messages.push({
        role: "user",
        content: `No tool call received. Legal actions for ${state.phase}: ${getLegalActions(opts.scenario, state).join(", ")}.\n\n${renderState(opts.scenario, state)}`,
      });
      continue;
    }

    const results: Anthropic.ToolResultBlockParam[] = [];
    let turnHadError = false;

    for (const call of calls) {
      toolCalls += 1;
      try {
        const out = applyAction(
          opts.scenario,
          state,
          call.name,
          (call.input ?? {}) as Record<string, unknown>,
        );
        results.push({ type: "tool_result", tool_use_id: call.id, content: out });
      } catch (err) {
        errors += 1;
        turnHadError = true;
        results.push({
          type: "tool_result",
          tool_use_id: call.id,
          content: (err as Error).message,
          is_error: true,
        });
      }
    }

    if (turnHadError) {
      consecutiveErrors += 1;
      if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
        abortReason = `Aborted after ${consecutiveErrors} consecutive tool errors (last: ${String(results[results.length - 1]?.content ?? "")})`;
        break;
      }
    } else {
      consecutiveErrors = 0;
    }

    const autoLogs = runAutoPhases(opts.arm, opts.scenario, state);
    if (isFinished(state)) {
      if (autoLogs.length > 0 && results.length > 0) {
        const last = results[results.length - 1]!;
        last.content = `${String(last.content)}\n${autoLogs.join("\n")}`;
      }
      break;
    }

    const nextView = [
      ...(autoLogs.length > 0 ? [...autoLogs, ""] : []),
      renderState(opts.scenario, state),
    ].join("\n");
    const lastResult = results[results.length - 1]!;
    lastResult.content = `${String(lastResult.content)}\n\n${nextView}`;
    messages.push({ role: "user", content: results });
  }

  const pass = state.phase === "WON";
  let reason: string | undefined;
  if (!pass) {
    reason =
      abortReason ??
      state.lossReason ??
      (turns >= MAX_MODEL_CALLS ? `Reached max model calls (${MAX_MODEL_CALLS}) in phase ${state.phase}` : `Ended in ${state.phase}`);
  }

  return {
    arm: opts.arm,
    scenario: opts.scenario.id,
    pass,
    turns,
    tool_calls: toolCalls,
    code_steps: state.codeSteps,
    skipped_blinds: state.skippedBlinds,
    total_input_tokens: totalInputTokens,
    ...(reason ? { reason } : {}),
    api_usd: Number(totalCost.toFixed(6)),
    wall_s: Number(((performance.now() - t0) / 1000).toFixed(2)),
    denials: 0,
    errors,
  };
}

export async function runCodePhasesSweep(opts: {
  runs: number;
  arms?: readonly CodePhasesArm[];
  scenarios?: readonly CodePhasesScenario[];
  modelOverride?: Model;
  emit?: (line: string) => void;
}): Promise<{ rows: CodePhasesRow[]; totalUsd: number }> {
  const arms = opts.arms ?? CODE_PHASES_ARMS;
  const scenarios = opts.scenarios ?? CODE_PHASES_SCENARIOS;
  const emit = opts.emit ?? ((line: string) => console.log(line));
  const today = new Date().toISOString().slice(0, 10);

  emit(
    `# code-phases-sc068 · date=${today} · model=${MODEL} · arms=${arms.join(",")} · scenarios=${scenarios.length} · runs=${opts.runs}`,
  );

  const rows: CodePhasesRow[] = [];
  let totalUsd = 0;

  for (let batch = 1; batch <= opts.runs; batch++) {
    for (const scenario of scenarios) {
      for (const arm of arms) {
        const res = await runCodePhasesTrial({ arm, scenario, modelOverride: opts.modelOverride });
        totalUsd += res.api_usd;
        const row: CodePhasesRow = { batch, ...res };
        rows.push(row);
        emit(`RIOJA_ROW ${JSON.stringify(row)}`);
      }
    }
  }

  for (const arm of arms) {
    const ar = rows.filter((r) => r.arm === arm);
    const pass = ar.filter((r) => r.pass).length;
    const avgTurns = (ar.reduce((s, r) => s + r.turns, 0) / Math.max(1, ar.length)).toFixed(2);
    const avgTok = Math.round(ar.reduce((s, r) => s + r.total_input_tokens, 0) / Math.max(1, ar.length));
    const avgCode = (ar.reduce((s, r) => s + r.code_steps, 0) / Math.max(1, ar.length)).toFixed(2);
    const avgSkips = (ar.reduce((s, r) => s + r.skipped_blinds, 0) / Math.max(1, ar.length)).toFixed(2);
    emit(
      `# summary arm=${arm} pass=${pass}/${ar.length} avgTurns=${avgTurns} avgInputTok=${avgTok} avgCodeSteps=${avgCode} avgSkips=${avgSkips}`,
    );
  }

  emit(`RIOJA_SPENT_USD=${totalUsd.toFixed(6)}`);
  return { rows, totalUsd };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      runs: { type: "string", default: "5" },
      arms: { type: "string", default: CODE_PHASES_ARMS.join(",") },
      log: { type: "string" },
    },
  });
  if (!/^[1-9]\d*$/.test(values.runs.trim())) {
    throw new Error(`Invalid --runs "${values.runs}": expected positive integer.`);
  }
  const runs = Number.parseInt(values.runs.trim(), 10);
  const rawArms = values.arms
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (rawArms.length === 0) {
    throw new Error(`Invalid --arms "${values.arms}": must select at least one arm.`);
  }
  const allowedArms = new Set<string>(CODE_PHASES_ARMS);
  for (const a of rawArms) {
    if (!allowedArms.has(a)) {
      throw new Error(`Unknown arm "${a}". Allowed: ${CODE_PHASES_ARMS.join(", ")}`);
    }
  }
  const arms = rawArms as CodePhasesArm[];
  const logPath = values.log ? resolve(values.log) : null;
  if (logPath) {
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(logPath, "", "utf8");
  }
  const emit = (line: string) => {
    console.log(line);
    if (logPath) appendFileSync(logPath, `${line}\n`, "utf8");
  };
  await runCodePhasesSweep({ runs, arms, emit });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
