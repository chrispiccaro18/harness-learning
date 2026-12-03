// origin: lessons/05-context/glossary.ts@b87ebc8
// users: envs/customer-ops/glossary.ts, envs/customer-ops/world.ts, field/customer-ops/gardener.ts
//
// A glossary: the words people use, and what they mean in a domain's data.
// Whole-word lookup, resolving a raw value to a canonical one, and the
// contract checks that keep a glossary in step with the data. Graduated from
// lesson 05 when customer-ops needed one too. Provider-neutral and
// domain-agnostic: no SDK, nothing from envs/.
//
// Nothing here is shown to the model. Lesson 05 renders its glossary into the
// prompt in its own words, and customer-ops renders its own
// (envs/customer-ops/glossary.ts), in wording 05's runs didn't measure.

export type Term<Field extends string = string> = {
  /** Phrases people write ("board pack", "Juniper", "AC-7731"). */
  say: string[];
  /** Structured field filters in the domain's canonical schema. */
  means?: Partial<Record<Field, string>>;
  /** Free-text variants to search for when no structured field captures it. */
  search?: string[];
  /** Human-readable provenance or disambiguation note. */
  note?: string;
  /** Optional provenance pointer (e.g. thread ID or staff author). */
  source?: string;
};

export type Glossary<Field extends string = string> = {
  version: number;
  scope?: string;
  terms: Term<Field>[];
};

const norm = (s: string) => s.toLowerCase().trim();
const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whole-word containment: "done" is in "all done", not in "abandoned". */
const containsPhrase = (text: string, words: string) =>
  new RegExp(`(^|\\W)${escapeRegex(norm(words))}(\\W|$)`).test(norm(text));

/** Entries matching a phrase: exact matches first, then whole-word substrings. */
export function lookup<Field extends string>(g: Glossary<Field>, phrase: string): Term<Field>[] {
  const p = norm(phrase);
  if (!p) return [];
  const exact = g.terms.filter((t) => t.say.some((s) => norm(s) === p));
  const inside = g.terms.filter((t) => !exact.includes(t) && t.say.some((s) => containsPhrase(p, s)));
  return [...exact, ...inside];
}

/**
 * Resolve a raw user/model filter string to a canonical value in `values[field]`.
 * Canonical values always match first; otherwise unambiguous glossary aliases win.
 */
export function resolve<Field extends string>(
  g: Glossary<Field>,
  values: Record<Field, readonly string[]>,
  field: Field,
  raw: string,
  opts?: { substringFields?: readonly Field[] },
): string | undefined {
  const v = norm(raw);
  if (!v) return undefined;
  const allowSub = opts?.substringFields?.includes(field) ?? false;
  const canonical =
    values[field].find((x) => norm(x) === v) ??
    (allowSub ? values[field].find((x) => norm(x).includes(v)) : undefined);
  if (canonical !== undefined) return canonical;

  const meanings = new Set(
    lookup(g, raw)
      .flatMap((t) => {
        const mapped = t.means?.[field];
        return mapped !== undefined && values[field].includes(mapped) ? [mapped] : [];
      }),
  );
  return meanings.size === 1 ? [...meanings][0] : undefined;
}

/**
 * Deterministic contract checks keeping a glossary honest against the domain's
 * valid field values and optional text corpus:
 * - Every entry must define `means` or `search`
 * - Every `means[field]` value must exist in `values[field]`
 * - Every `search` term must appear in `corpus` (when `corpus` is supplied)
 * - No phrase may appear twice within the same glossary scope
 */
export function contractProblems<Field extends string>(
  g: Glossary<Field>,
  values: Record<Field, readonly string[]>,
  corpus?: readonly string[],
): string[] {
  const problems: string[] = [];
  const normedCorpus = corpus?.map(norm);
  const seen = new Set<string>();

  for (const t of g.terms) {
    const label = `"${t.say[0] ?? "(empty)"}"`;
    if (t.say.length === 0 || t.say.some((s) => !norm(s))) {
      problems.push(`${label} has an empty alias in say[]`);
    }
    const hasMeans = t.means !== undefined && Object.keys(t.means).length > 0;
    const hasSearch = t.search !== undefined && t.search.length > 0;
    if (!hasMeans && !hasSearch) {
      problems.push(`${label} means nothing: give it \`means\` or \`search\``);
    }
    for (const [field, value] of Object.entries(t.means ?? {}) as [Field, string | undefined][]) {
      const allowed = values[field];
      if (!allowed || value === undefined || !allowed.includes(value)) {
        problems.push(`${label} means ${field} = ${String(value)}, which the schema never stores`);
      }
    }
    if (normedCorpus) {
      for (const s of t.search ?? []) {
        if (!normedCorpus.some((doc) => doc.includes(norm(s)))) {
          problems.push(`${label} searches for "${s}", which no record contains`);
        }
      }
    }
    for (const s of t.say) {
      const key = norm(s);
      if (seen.has(key)) problems.push(`"${s}" is listed in more than one entry`);
      seen.add(key);
    }
  }
  return problems;
}
