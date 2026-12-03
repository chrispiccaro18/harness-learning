// What a sweep said: its results as table rows, by case, by design and by
// tag, with the pass@k and pass^k numbers from stats.ts. These read
// eval.ts's Results, the same whether a sweep just ran or traced.ts rebuilt
// it from traces.
import type { Result } from "./eval.ts";
import { mean, median, passAt, passHat, type Tally } from "./stats.ts";

const pct = (x: number) => (Number.isNaN(x) ? "-" : `${Math.round(x * 100)}%`);

/** Runs grouped by a key, in first-seen order. */
export function groupBy<T>(xs: T[], key: (x: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const x of xs) m.set(key(x), [...(m.get(key(x)) ?? []), x]);
  return m;
}

export const tally = (rs: Pick<Result, "ok">[]): Tally => ({ n: rs.length, c: rs.filter((r) => r.ok).length });

/** Each case's runs, as a row: how many passed, in what order, and the usual reason for a failure. */
export function caseRows(results: Result[]) {
  return [...groupBy(results, (r) => `${r.case}\t${r.design}`)].map(([, rs]) => {
    const first = rs[0] as Result;
    const ordered = [...rs].sort((a, b) => a.run - b.run);
    const reasons = [...groupBy(rs.filter((r) => !r.ok), (r) => r.why ?? "")].sort((a, b) => b[1].length - a[1].length);
    const t = tally(rs);
    return {
      case: first.case,
      tags: first.tags.join(","),
      design: first.design,
      passed: `${t.c}/${t.n}`,
      runs: ordered.map((r) => (r.ok ? "✓" : "✗")).join(""),
      "usual failure": reasons[0] ? `${reasons[0][0]} (${reasons[0][1].length})` : "",
    };
  });
}

/**
 * Each design over the whole set. Every number is averaged over cases, so a
 * case counts the same however many runs it had. pass^k and pass@k use
 * k = the runs per case, unless you say otherwise.
 */
export function designRows(results: Result[], k?: number) {
  return [...groupBy(results, (r) => r.design)].map(([design, rs]) => {
    const perCase = [...groupBy(rs, (r) => r.case).values()].map(tally);
    const runs = Math.min(...perCase.map((t) => t.n));
    const kk = Math.min(k ?? runs, runs);
    return {
      design,
      cases: perCase.length,
      "runs/case": runs,
      "pass@1": pct(mean(perCase.map((t) => t.c / t.n))),
      [`pass^${kk}`]: pct(mean(perCase.map((t) => passHat(t, kk)))),
      [`pass@${kk}`]: pct(mean(perCase.map((t) => passAt(t, kk)))),
      "every run passed": `${perCase.filter((t) => t.c === t.n).length} of ${perCase.length}`,
      "median turns": median(rs.map((r) => r.turns)),
      cost: `$${rs.reduce((s, r) => s + r.cost, 0).toFixed(3)}`,
    };
  });
}

/** pass@1 by tag, for each design: which kinds of question a design is bad at. */
export function tagRows(results: Result[]) {
  const tags = [...new Set(results.flatMap((r) => r.tags))];
  return tags.map((tag) => {
    const row: Record<string, string> = { tag };
    for (const [design, rs] of groupBy(results.filter((r) => r.tags.includes(tag)), (r) => r.design)) {
      const perCase = [...groupBy(rs, (r) => r.case).values()].map(tally);
      row[design] = `${pct(mean(perCase.map((t) => t.c / t.n)))} of ${perCase.length}`;
    }
    return row;
  });
}

/** Each case's runs as pass/fail lists, ready for aVsA. */
export const outcomesByCase = (results: Result[]) =>
  [...groupBy(results, (r) => `${r.case}\t${r.design}`).values()].map((rs) => rs.map((r) => r.ok));
