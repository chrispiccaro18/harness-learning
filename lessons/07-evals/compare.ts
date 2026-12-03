// A control against its arms, case by case: e-compare.ts's comparison, which
// the later scripts (g to i) print as well, each with columns of its own.
//
// For each case and arm:
//
//   gap      the arm's pass rate minus the control's, in points
//   floor    how big a gap chance alone makes 95% of the time, if the change
//            did nothing (gapFloor in stats.ts)
//   p        how often chance made a gap at least this big
//   verdict  "better" or "worse" past the floor, "noise" under it, and
//            "BROKE" for a case the control passed every time and the arm
//            failed twice or more: stage 2's regression rule
import type { Result } from "./eval.ts";
import { groupBy, tally } from "./report.ts";
import { gapFloor } from "./stats.ts";

export type Verdict = "BROKE" | "better" | "worse" | "noise" | "";

/** One arm on one case. */
export type Cell = { passed: number; runs: number; gap: number; floor: number; p: number; verdict: Verdict };

export type ArmSummary = { better: number; worse: number; broke: number; cost: number; runs: number };

export function compareArms(results: Result[], control: string, arms: string[]) {
  const cells = new Map<string, Map<string, Cell>>(arms.map((a) => [a, new Map()]));
  const summary = new Map<string, ArmSummary>(arms.map((a) => [a, { better: 0, worse: 0, broke: 0, cost: 0, runs: 0 }]));
  const rows: Record<string, string>[] = [];
  let controlCost = 0;
  let controlRuns = 0;
  for (const [id, rs] of groupBy(results, (r) => r.case)) {
    const ctl = rs.filter((r) => r.design === control);
    if (!ctl.length) continue;
    controlCost += ctl.reduce((s, r) => s + r.cost, 0);
    controlRuns += ctl.length;
    const c = tally(ctl);
    const row: Record<string, string> = { case: id, [control]: `${c.c}/${c.n}` };
    for (const arm of arms) {
      const mine = rs.filter((r) => r.design === arm);
      if (!mine.length) continue;
      const t = tally(mine);
      const { observed: gap, floor, p } = gapFloor(
        ctl.map((r) => r.ok),
        mine.map((r) => r.ok),
      );
      const broke = c.c === c.n && t.n - t.c >= 2;
      const verdict: Verdict = broke ? "BROKE" : gap > floor ? "better" : gap < -floor ? "worse" : gap === 0 ? "" : "noise";
      const s = summary.get(arm) as ArmSummary;
      s.cost += mine.reduce((sum, r) => sum + r.cost, 0);
      s.runs += mine.length;
      if (verdict === "BROKE") s.broke++;
      if (verdict === "better") s.better++;
      if (verdict === "worse") s.worse++;
      cells.get(arm)?.set(id, { passed: t.c, runs: t.n, gap, floor, p, verdict });
      row[arm] = gap === 0 ? `${t.c}/${t.n}` : `${t.c}/${t.n} ${signed(gap)} (floor ${pts(floor)}, p ${p.toFixed(3)}) ${verdict}`;
    }
    rows.push(row);
  }
  return { rows, cells, summary, controlCost, controlRuns };
}

/** Each arm's totals, one row per arm, with its cost against the control's. */
export function armRows(compared: ReturnType<typeof compareArms>, control: string) {
  return [...compared.summary].map(([arm, s]) => ({
    arm,
    "cases better, past the floor": s.better,
    "cases worse": s.worse,
    "cases broken": s.broke,
    cost: `$${s.cost.toFixed(3)}`,
    // Per run, so arms with different run counts still compare.
    [`vs ${control}`]: compared.controlCost && s.runs ? `${(s.cost / s.runs / (compared.controlCost / compared.controlRuns)).toFixed(2)}×` : "-",
  }));
}

export function pts(x: number) {
  return `${Math.round(x * 100)} pts`;
}

export function signed(x: number) {
  return x === 0 ? "±0" : `${x > 0 ? "+" : "−"}${Math.round(Math.abs(x) * 100)}`;
}
