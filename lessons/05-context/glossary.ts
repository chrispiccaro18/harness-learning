// The glossary: the words people use, and what they mean in the desk's data.
//
// It's data, not code. Adding an alias is an edit to glossary.json, with no
// code change and nothing else to update. Renaming a value the data stores
// (area "sync" becoming "syncing") is a migration: the tickets, the glossary
// and the tool schemas all change, and old traces still say "sync".
// contractProblems() is the test that keeps the glossary and the data in step.
import { readFileSync } from "node:fs";
import { AREAS, CUSTOMERS, type Desk, KINDS } from "../../envs/desk/desk.ts";

export const FIELDS = ["status", "kind", "area", "customer"] as const;
export type Field = (typeof FIELDS)[number];

/**
 * One entry. `say` is what people write. `means` is the filter that finds it
 * in the data. `search` is for things the data only has as free text: every
 * wording to search for.
 */
export type Term = { say: string[]; means?: Partial<Record<Field, string>>; search?: string[]; note?: string };
export type Glossary = { version: number; terms: Term[] };

/** What each field can hold in the data. */
export const VALUES: Record<Field, readonly string[]> = {
  status: ["open", "closed"],
  kind: KINDS,
  area: AREAS,
  customer: CUSTOMERS,
};

export function loadGlossary(): Glossary {
  return JSON.parse(readFileSync(new URL("./glossary.json", import.meta.url), "utf8")) as Glossary;
}

/**
 * The same glossary with `n` more account codes: the kind of entry a real
 * glossary has hundreds of. None of the questions use them. They're only
 * there to make the glossary bigger.
 */
export function withFiller(g: Glossary, n: number): Glossary {
  const extra = Array.from({ length: n }, (_, i): Term => {
    const customer = CUSTOMERS[i % CUSTOMERS.length]!;
    return { say: [`AC-${8000 + i}`], means: { customer }, note: `A regional account of ${customer}.` };
  });
  return { ...g, terms: [...g.terms, ...extra] };
}

const norm = (s: string) => s.toLowerCase().trim();
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Whether `words` appear in `text` as whole words: "done" is in "all done", not in "abandoned". */
const contains = (text: string, words: string) => new RegExp(`(^|\\W)${escape(norm(words))}(\\W|$)`).test(norm(text));

/** Entries for a phrase: exact matches first, then entries whose words appear in it. */
export function lookup(g: Glossary, phrase: string): Term[] {
  const p = norm(phrase);
  if (!p) return [];
  const exact = g.terms.filter((t) => t.say.some((s) => norm(s) === p));
  const inside = g.terms.filter((t) => !exact.includes(t) && t.say.some((s) => contains(p, s)));
  return [...exact, ...inside];
}

/** One entry as a line of text, for the prompt or a tool result. */
export function describe(t: Term): string {
  const words = t.say.map((s) => `"${s}"`).join(", ");
  const meaning = t.means
    ? Object.entries(t.means).map(([field, value]) => `${field} = ${value}`).join(", ")
    : `search ticket text for ${(t.search ?? []).map((s) => `"${s}"`).join(", ")}`;
  return `${words}: ${meaning}.${t.note ? ` ${t.note}` : ""}`;
}

export function renderGlossary(g: Glossary): string {
  return [
    `Glossary (version ${g.version}): words people use, and what they mean in the desk's data.`,
    ...g.terms.map((t) => `- ${describe(t)}`),
  ].join("\n");
}

/**
 * A filter value as the data stores it: the value itself, a customer's name
 * or part of it, or the one thing a glossary word means for that field.
 * Undefined when it can't tell.
 */
export function resolve(g: Glossary, field: Field, value: string): string | undefined {
  const v = norm(value);
  const own = VALUES[field].find((x) => norm(x) === v) ?? (field === "customer" ? CUSTOMERS.find((c) => norm(c).includes(v)) : undefined);
  if (own) return own;
  const meanings = new Set(lookup(g, value).flatMap((t) => t.means?.[field] ?? []));
  return meanings.size === 1 ? [...meanings][0] : undefined;
}

/**
 * Ways the glossary could be wrong about the data. A test runs this, so a
 * change to either side fails there before a model sees it. It can only check
 * what's checkable: a value that doesn't exist, a wording no ticket uses, a
 * word listed twice. It can't tell you about a wording the glossary is missing.
 */
export function contractProblems(g: Glossary, desk: Desk): string[] {
  const problems: string[] = [];
  const text = desk.tickets.map((t) => norm(`${t.title}\n${t.body}`));
  const seen = new Set<string>();
  for (const t of g.terms) {
    const name = `"${t.say[0]}"`;
    if (!t.means && !t.search) problems.push(`${name} means nothing: give it \`means\` or \`search\``);
    for (const [field, value] of Object.entries(t.means ?? {})) {
      if (!VALUES[field as Field]?.includes(value)) problems.push(`${name} means ${field} = ${value}, which the data never stores`);
    }
    for (const s of t.search ?? []) {
      if (!text.some((x) => x.includes(norm(s)))) problems.push(`${name} searches for "${s}", which no ticket contains`);
    }
    for (const s of t.say) {
      if (seen.has(norm(s))) problems.push(`"${s}" is in more than one entry`);
      seen.add(norm(s));
    }
  }
  return problems;
}
