// origin: lessons/03-fake-model/models.ts@aa473b1
// users: lessons/03-fake-model/d-fake-fetch.ts, lessons/05-context/b-caching.ts
//
// Compare two JSON values and report the first place they differ. Replay uses
// it to say exactly where a harness drifted from a recording. Provider-neutral:
// no SDK import.

export type Difference = { path: string; recorded: string; now: string };

/** The first place two JSON values differ, ignoring key order. null when they match. */
export function firstDifference(recorded: unknown, now: unknown, path = "request"): Difference | null {
  const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
  if (isObject(recorded) && isObject(now) && Array.isArray(recorded) === Array.isArray(now)) {
    for (const key of new Set([...Object.keys(recorded), ...Object.keys(now)])) {
      const child = Array.isArray(recorded) ? `${path}[${key}]` : `${path}.${key}`;
      const diff = firstDifference(recorded[key], now[key], child);
      if (diff) return diff;
    }
    return null;
  }
  if (recorded === now) return null;
  const show = (v: unknown) => (v === undefined ? "(missing)" : JSON.stringify(v).slice(0, 200));
  return { path, recorded: show(recorded), now: show(now) };
}
