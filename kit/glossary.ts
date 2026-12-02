// Domain-agnostic, provider-neutral vocabulary & scoped glossary primitives.
//
// Graduated from lessons/05-context/glossary.ts when Phase 3 (customer-ops)
// needed a multi-scope glossary shared across global staff rules and per-customer
// jargon. Never imports a provider SDK or any domain from envs/.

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

export type ScopedHit<Field extends string = string> = {
  term: Term<Field>;
  scope: "global" | "local";
  /** Global entries shadowed by this local match when their meanings differ. */
  shadowsGlobal?: Term<Field>[];
};

export type ScopedResolution = {
  value: string | undefined;
  scope?: "canonical" | "local" | "global";
  /** Global meaning(s) shadowed when a local alias took precedence. */
  shadowsGlobal?: string[];
};

export type ScopeCollision<Field extends string = string> = {
  phrase: string;
  globalTerm: Term<Field>;
  localTerm: Term<Field>;
};

export type ProposalCheck<Field extends string = string> =
  | { ok: true }
  | {
      ok: false;
      kind: "contract" | "conflict";
      reasons: string[];
      conflictsWith: Term<Field>[];
    };

const norm = (s: string) => s.toLowerCase().trim();
const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whole-word containment: "done" is in "all done", not in "abandoned". */
const containsPhrase = (text: string, words: string) =>
  new RegExp(`(^|\\W)${escapeRegex(norm(words))}(\\W|$)`).test(norm(text));

function sameMeaning<Field extends string>(a: Term<Field>, b: Term<Field>): boolean {
  const aMeans = JSON.stringify(Object.entries(a.means ?? {}).sort(([x], [y]) => x.localeCompare(y)));
  const bMeans = JSON.stringify(Object.entries(b.means ?? {}).sort(([x], [y]) => x.localeCompare(y)));
  const aSearch = JSON.stringify([...(a.search ?? [])].map(norm).sort());
  const bSearch = JSON.stringify([...(b.search ?? [])].map(norm).sort());
  return aMeans === bMeans && aSearch === bSearch;
}

/** Entries matching a phrase: exact matches first, then whole-word substrings. */
export function lookup<Field extends string>(g: Glossary<Field>, phrase: string): Term<Field>[] {
  const p = norm(phrase);
  if (!p) return [];
  const exact = g.terms.filter((t) => t.say.some((s) => norm(s) === p));
  const inside = g.terms.filter((t) => !exact.includes(t) && t.say.some((s) => containsPhrase(p, s)));
  return [...exact, ...inside];
}

/** One entry rendered as a single prompt/tool line. */
export function describeTerm<Field extends string>(t: Term<Field>): string {
  const words = t.say.map((s) => `"${s}"`).join(", ");
  const parts: string[] = [];
  if (t.means && Object.keys(t.means).length > 0) {
    parts.push(
      Object.entries(t.means)
        .map(([field, value]) => `${field} = ${value}`)
        .join(", "),
    );
  }
  if (t.search && t.search.length > 0) {
    parts.push(`search text for ${t.search.map((s) => `"${s}"`).join(", ")}`);
  }
  const meaning = parts.join("; ") || "unmapped";
  return `${words}: ${meaning}.${t.note ? ` ${t.note}` : ""}`;
}

export function renderGlossary<Field extends string>(
  g: Glossary<Field>,
  heading = "words people use, and what they mean in the data",
): string {
  const scopeTag = g.scope ? ` [${g.scope}]` : "";
  return [
    `Glossary${scopeTag} (version ${g.version}): ${heading}.`,
    ...g.terms.map((t) => `- ${describeTerm(t)}`),
  ].join("\n");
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
 * Lookup across a global glossary and an optional narrower scope (e.g. per-customer).
 * Local aliases come first when reading customer phrasing, and explicitly surface
 * any global entries they shadow when the meanings disagree.
 */
export function lookupScoped<Field extends string>(
  globalGlossary: Glossary<Field>,
  localGlossary: Glossary<Field> | undefined,
  phrase: string,
): ScopedHit<Field>[] {
  const globalHits = lookup(globalGlossary, phrase);
  if (!localGlossary) {
    return globalHits.map((term) => ({ term, scope: "global" }));
  }
  const localHits = lookup(localGlossary, phrase);
  const shadowedSet = new Set<Term<Field>>();

  const annotatedLocal: ScopedHit<Field>[] = localHits.map((lt) => {
    const ltSay = new Set(lt.say.map(norm));
    const shadowed = globalHits.filter(
      (gt) => gt.say.some((s) => ltSay.has(norm(s))) && !sameMeaning(lt, gt),
    );
    for (const s of shadowed) shadowedSet.add(s);
    return shadowed.length > 0
      ? { term: lt, scope: "local", shadowsGlobal: shadowed }
      : { term: lt, scope: "local" };
  });

  const remainingGlobal: ScopedHit<Field>[] = globalHits
    .filter((gt) => !shadowedSet.has(gt) && !localHits.some((lt) => sameMeaning(lt, gt)))
    .map((term) => ({ term, scope: "global" }));

  return [...annotatedLocal, ...remainingGlobal];
}

/**
 * Resolve a field value across canonical schema + local scope + global scope:
 * 1. Canonical enum/value in `values[field]` always wins (local scope can never
 *    redefine canonical schema values).
 * 2. Local scope overrides global aliases *only* if its target value is valid in
 *    `values[field]`, recording `shadowsGlobal` if global mapped elsewhere.
 * 3. Global scope is used otherwise.
 */
export function resolveScoped<Field extends string>(
  globalGlossary: Glossary<Field>,
  localGlossary: Glossary<Field> | undefined,
  values: Record<Field, readonly string[]>,
  field: Field,
  raw: string,
  opts?: { substringFields?: readonly Field[] },
): ScopedResolution {
  const v = norm(raw);
  if (!v) return { value: undefined };
  const allowSub = opts?.substringFields?.includes(field) ?? false;
  const canonical =
    values[field].find((x) => norm(x) === v) ??
    (allowSub ? values[field].find((x) => norm(x).includes(v)) : undefined);
  if (canonical !== undefined) {
    return { value: canonical, scope: "canonical" };
  }

  const globalVal = resolve(globalGlossary, values, field, raw, opts);
  if (localGlossary) {
    const localMeanings = new Set(
      lookup(localGlossary, raw).flatMap((t) => {
        const mapped = t.means?.[field];
        return mapped !== undefined && values[field].includes(mapped) ? [mapped] : [];
      }),
    );
    if (localMeanings.size === 1) {
      const val = [...localMeanings][0]!;
      const globalMeanings = [
        ...new Set(
          lookup(globalGlossary, raw).flatMap((t) => {
            const mapped = t.means?.[field];
            return mapped !== undefined && mapped !== val ? [mapped] : [];
          }),
        ),
      ];
      return globalMeanings.length > 0
        ? { value: val, scope: "local", shadowsGlobal: globalMeanings }
        : { value: val, scope: "local" };
    }
  }

  return globalVal !== undefined ? { value: globalVal, scope: "global" } : { value: undefined };
}

/** List every phrase present in both scopes whose meaning differs. */
export function detectScopeCollisions<Field extends string>(
  globalGlossary: Glossary<Field>,
  localGlossary: Glossary<Field>,
): ScopeCollision<Field>[] {
  const collisions: ScopeCollision<Field>[] = [];
  for (const lt of localGlossary.terms) {
    for (const s of lt.say) {
      for (const gt of globalGlossary.terms) {
        if (gt.say.some((gs) => norm(gs) === norm(s)) && !sameMeaning(lt, gt)) {
          collisions.push({ phrase: s, globalTerm: gt, localTerm: lt });
        }
      }
    }
  }
  return collisions;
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

/**
 * Gate a proposed glossary term before merging into `target`.
 * Never overwrites existing phrases: if a phrase already exists with a different
 * meaning, returns `kind: "conflict"` so the caller can quarantine it for review.
 */
export function checkProposal<Field extends string>(
  target: Glossary<Field>,
  candidate: Term<Field>,
  values: Record<Field, readonly string[]>,
  corpus?: readonly string[],
): ProposalCheck<Field> {
  const singleProblems = contractProblems({ version: target.version, terms: [candidate] }, values, corpus);
  if (singleProblems.length > 0) {
    return { ok: false, kind: "contract", reasons: singleProblems, conflictsWith: [] };
  }

  const candidatePhrases = new Set(candidate.say.map(norm));
  // Also prevent an alias that attempts to redefine a canonical schema value to a different value
  const canonicalHijacks: string[] = [];
  for (const [field, allowed] of Object.entries(values) as [Field, readonly string[]][]) {
    for (const canonicalVal of allowed) {
      if (candidatePhrases.has(norm(canonicalVal))) {
        const mapped = candidate.means?.[field];
        if (mapped !== canonicalVal) {
          canonicalHijacks.push(
            `alias "${canonicalVal}" collides with canonical ${field} value "${canonicalVal}"`,
          );
        }
      }
    }
  }
  if (canonicalHijacks.length > 0) {
    return { ok: false, kind: "conflict", reasons: canonicalHijacks, conflictsWith: [] };
  }

  const colliding = target.terms.filter((existing) =>
    existing.say.some((s) => candidatePhrases.has(norm(s))),
  );
  if (colliding.length === 0) return { ok: true };

  const disagreeing = colliding.filter((existing) => !sameMeaning(existing, candidate));
  if (disagreeing.length > 0) {
    return {
      ok: false,
      kind: "conflict",
      reasons: disagreeing.map(
        (e) => `conflicts with existing entry ${describeTerm(e)}`,
      ),
      conflictsWith: disagreeing,
    };
  }

  // Exact duplicate meaning: report as conflict/redundant so caller doesn't duplicate say[]
  return {
    ok: false,
    kind: "conflict",
    reasons: [`phrase already mapped identically in ${describeTerm(colliding[0]!)}`],
    conflictsWith: colliding,
  };
}
