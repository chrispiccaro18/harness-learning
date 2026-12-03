// origin: lessons/02-agent-loop/shared.ts@aa473b1
// users: field/customer-ops/compare-knowledge.ts, lessons/02-agent-loop/a-one-round-trip.ts, field/customer-ops/run.ts
//
// Terminal colors. Provider-neutral: no SDK import.
export const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
export const cyan = (s: string) => `\x1b[36m${s}\x1b[0m`;

/** Print rows as an aligned table. */
export function table(rows: Record<string, string | number>[]): void {
  if (!rows.length) return;
  const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  const width = (c: string) => Math.max(c.length, ...rows.map((r) => String(r[c] ?? "").length));
  const line = (r: Record<string, string | number>) => cols.map((c) => String(r[c] ?? "").padEnd(width(c))).join("  ");
  console.log(dim(line(Object.fromEntries(cols.map((c) => [c, c])))));
  for (const r of rows) console.log(line(r));
}
