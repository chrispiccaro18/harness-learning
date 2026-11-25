// The environment: a number-guessing game. It knows nothing about LLMs.
//
// Keeping the environment apart from the harness is deliberate. b and d drive
// this same game with two different harnesses, and in Phase 2 the environment
// will be spygame instead of this.

/** A tiny seeded PRNG (mulberry32): the same seed always gives the same game. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function createGame(seed: number, max: number) {
  const secret = 1 + Math.floor(seededRandom(seed)() * max);
  let guesses = 0;
  let solved = false;
  return {
    max,
    get guesses() {
      return guesses;
    },
    get solved() {
      return solved;
    },
    /** Throws on invalid input. The harness decides what a throw means. */
    guess(n: number): string {
      if (!Number.isInteger(n) || n < 1 || n > max) throw new Error(`${n} is not a whole number from 1 to ${max}`);
      guesses++;
      if (n < secret) return `higher (guess #${guesses})`;
      if (n > secret) return `lower (guess #${guesses})`;
      solved = true;
      return `correct! found in ${guesses} guesses`;
    },
  };
}

export const task = (max: number) =>
  `I'm thinking of a whole number from 1 to ${max}. Find it with the guess tool, ` +
  `using as few guesses as you can, then tell me the number.`;

/** `--seed 7` for a repeatable game; otherwise a fresh one each run. */
export const pickSeed = (arg: string | undefined) => (arg ? Number(arg) : Math.floor(Math.random() * 1e9));

export type Game = ReturnType<typeof createGame>;

/** The `env` this lesson writes on every trace record: all a replay needs to rebuild the game. */
export type GuessEnv = { kind: "guess-game"; seed: number; max: number };
