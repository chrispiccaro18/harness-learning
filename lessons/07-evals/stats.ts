// The numbers an eval reports, and how much of them is noise. Pure functions,
// tested in evals.test.ts.
//
// With n runs of a case and c of them passing:
//
//   pass@1   c/n: the chance one run passes.
//   pass@k   the chance at least one of k runs passes. Fine when a person
//            picks the best of k. Flattering otherwise.
//   pass^k   the chance all k runs pass. This is the one to watch for a
//            harness you'll rely on: at 75% a run, pass^3 is about 42%.
//
// Both k-numbers are computed from the n runs you have (choosing k of them
// without replacement), not by raising pass@1 to a power, so they're exact
// for those runs.

export type Tally = { n: number; c: number };

/** n choose k, exactly for the small numbers an eval uses. */
export function choose(n: number, k: number): number {
  if (k < 0 || k > n) return 0;
  let r = 1;
  for (let i = 1; i <= k; i++) r = (r * (n - k + i)) / i;
  return r;
}

/** The chance that k runs, drawn from these n, all pass. */
export const passHat = ({ n, c }: Tally, k: number) => (k > n ? Number.NaN : choose(c, k) / choose(n, k));

/** The chance that at least one of k runs, drawn from these n, passes. */
export const passAt = ({ n, c }: Tally, k: number) => (k > n ? Number.NaN : 1 - choose(n - c, k) / choose(n, k));

/**
 * Which band a case's runs put it in (f-moving-cases.ts). A case that always
 * passes can only show a harness getting worse, and one that never passes
 * can only show a fix. The ones that move are what a comparison learns from.
 */
export type Band = "always" | "never" | "moves";
export const bandOf = (outcomes: boolean[]): Band => (outcomes.every(Boolean) ? "always" : outcomes.some(Boolean) ? "moves" : "never");

/** Average a per-case number over the cases. Every case counts the same, however many runs it had. */
export const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : Number.NaN);

export function median(xs: number[]): number {
  if (!xs.length) return Number.NaN;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? (s[mid] as number) : ((s[mid - 1] as number) + (s[mid] as number)) / 2;
}

/** Lowest, middle and highest: how far one run's numbers can wander. */
export const spread = (xs: number[]) => ({ min: Math.min(...xs), median: median(xs), max: Math.max(...xs) });

/** A small seeded random number generator, so a noise estimate comes out the same every time. */
export function seeded(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Is an arm's gap from its control bigger than chance? A permutation test,
 * for one case: pool both arms' runs, deal them back into groups the same
 * sizes as before, `samples` times, and see how big a gap chance alone
 * makes. If the change did nothing, the two arms are one pool, so any split
 * of it is as likely as the real one.
 *
 * This is the right floor for comparing two arms. A floor from the
 * control's runs alone is 0 when the control never varies, so one lucky pass
 * would count, and it's huge when the control is a coin flip, so a real fix
 * would be called noise.
 */
export function gapFloor(control: boolean[], arm: boolean[], opts: { samples?: number; seed?: number } = {}) {
  const rate = (xs: boolean[]) => xs.filter(Boolean).length / xs.length;
  const observed = rate(arm) - rate(control);
  const pool = [...control, ...arm];
  const random = seeded(opts.seed ?? 7);
  const samples = opts.samples ?? 4000;
  const gaps: number[] = [];
  let asBig = 0;
  for (let s = 0; s < samples; s++) {
    for (let i = pool.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [pool[i], pool[j]] = [pool[j] as boolean, pool[i] as boolean];
    }
    const gap = Math.abs(rate(pool.slice(control.length)) - rate(pool.slice(0, control.length)));
    gaps.push(gap);
    if (gap >= Math.abs(observed) - 1e-9) asBig++;
  }
  gaps.sort((x, y) => x - y);
  return {
    /** The arm's pass rate minus the control's (−1 to 1). */
    observed,
    /** 95% of chance gaps are this size or smaller. A gap above it clears the floor. */
    floor: gaps[Math.min(gaps.length - 1, Math.floor(0.95 * gaps.length))] as number,
    /** How often chance alone made a gap at least this big: the p-value. */
    p: asBig / samples,
  };
}

/**
 * An A-vs-A test, from runs you already have.
 *
 * Every run here used the same harness, so any difference between two groups
 * of them is noise. Deal each case's runs into two arms of `half` runs,
 * `samples` times, and measure how far apart the arms' pass rates land. A
 * real change has to move the pass rate further than this to be seen at all
 * with `half` runs a side.
 *
 * `outcomes` maps each case to its runs' results, in any order.
 */
export function aVsA(outcomes: boolean[][], opts: { half?: number; samples?: number; seed?: number } = {}) {
  const runs = Math.min(...outcomes.map((o) => o.length));
  const half = opts.half ?? Math.floor(runs / 2);
  if (half < 1 || 2 * half > runs) throw new Error(`need at least ${2 * Math.max(half, 1)} runs a case, have ${runs}`);
  const random = seeded(opts.seed ?? 7);
  const gaps: number[] = [];
  let flips = 0;
  const samples = opts.samples ?? 2000;
  for (let s = 0; s < samples; s++) {
    let a = 0;
    let b = 0;
    for (const o of outcomes) {
      // Shuffle the case's runs (Fisher-Yates), then deal the first `half` to A and the next `half` to B.
      const deck = [...o];
      for (let i = deck.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1));
        [deck[i], deck[j]] = [deck[j] as boolean, deck[i] as boolean];
      }
      const rateA = deck.slice(0, half).filter(Boolean).length / half;
      const rateB = deck.slice(half, 2 * half).filter(Boolean).length / half;
      a += rateA;
      b += rateB;
      // A case "flips" when one arm passes every run and the other fails at least one, or the other way round.
      if ((rateA === 1) !== (rateB === 1)) flips++;
    }
    gaps.push(Math.abs(a - b) / outcomes.length);
  }
  gaps.sort((x, y) => x - y);
  const at = (q: number) => gaps[Math.min(gaps.length - 1, Math.floor(q * gaps.length))] as number;
  return {
    half,
    samples,
    /** Half the time the arms are at least this far apart, in pass-rate points (0 to 1). */
    p50: at(0.5),
    /** 95% of the time the arms are closer than this. Call it the noise floor. */
    p95: at(0.95),
    /** The furthest apart they got. */
    max: gaps.at(-1) as number,
    /** On average, how many cases look solid in one arm and flaky in the other. */
    flips: flips / samples,
  };
}
