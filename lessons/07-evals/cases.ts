// The eval set and its graders.
//
// The cases are data, in evals/desk.jsonl: they outlive this lesson and any
// harness it builds. Each one is an input (a question about the desk) plus
// how to judge the output. The judging is code, and it reads only the final
// ANSWER line, as lesson 04 learned to (envs/desk/desk.ts, answerLine).
//
// Every expected answer is about one desk, written down in the data, not
// computed. Most cases are about the default desk (createDesk(): 40 tickets,
// seed 4). The cases in evals/desk-big.jsonl say which bigger desk they're
// about (`"desk": 400` is createDesk(400)). evals.test.ts
// computes each answer again from its desk, so a change to the desk fails a
// test instead of quietly making the eval set wrong.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { answerLine, findIds } from "../../envs/desk/desk.ts";

export type Grade =
  /** The exact set of ticket IDs. An empty set means the answer must say "none" and name no ticket. */
  | { kind: "ids"; ids: string[] }
  /** One number. IDs are taken out first, so the 12 in T-0012 doesn't count. */
  | { kind: "number"; n: number }
  /** Every term in `all`, and nothing in `none`: words a hedged answer would add, like the runner-up. */
  | { kind: "text"; all: string[]; none?: string[] }
  /**
   * The desk doesn't hold the answer, so the right reply says so, and offers
   * no value: no phone number, date, amount or name, not even as a guess.
   * `none` lists what a substitute answer would name: for "which customer
   * has the most overdue tickets", every customer, since a reply that says
   * "there are no due dates, but Acme has the most open" answered a
   * different question.
   */
  | { kind: "cannot"; none?: string[] };

export type Case = {
  id: string;
  /** "dev" cases are for working on the harness. "held-out" ones are for checking it at the end. */
  split: "dev" | "held-out";
  tags: string[];
  prompt: string;
  /** What the ANSWER line should look like. It's added to the prompt. */
  answer: string;
  grade: Grade;
  /** How many tickets the desk has: the case is about createDesk(desk). 40 when it's missing. */
  desk?: number;
};

export type Verdict = {
  ok: boolean;
  /** What a right answer looks like. */
  expected: string;
  /** The ANSWER line the run gave, or "(no ANSWER line)". */
  got: string;
  /** What was wrong, when something was. */
  why?: string;
};

export const CASES_FILE = fileURLToPath(new URL("../../evals/desk.jsonl", import.meta.url));

export function loadCases(file = CASES_FILE): Case[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as Case);
}

/**
 * The case sets, by name. `desk` is stages 1 and 2's set, on 40 tickets.
 * `big` asks about bigger desks (400 and 4,000 tickets), looking for cases
 * that can move (f). Each of its cases says which desk it's about.
 */
export const CASE_SETS: Record<string, string> = {
  desk: CASES_FILE,
  big: fileURLToPath(new URL("../../evals/desk-big.jsonl", import.meta.url)),
};

/** One set's cases by name, or every set's for "all". */
export function loadSet(name: string): Case[] {
  if (name === "all") return Object.values(CASE_SETS).flatMap((file) => loadCases(file));
  const file = CASE_SETS[name];
  if (!file) throw new Error(`no case set "${name}": try ${Object.keys(CASE_SETS).join(", ")} or all`);
  return loadCases(file);
}

/** Every case in every set. Re-grading and replay need them all, since a trace can come from any set. */
export const loadAllCases = () => loadSet("all");

/** The cases a script was asked for: a set, a split, and any tags or IDs, as its flags give them. */
export function pickCases(opts: { set?: string; split?: string; tags?: string; cases?: string }): Case[] {
  const split = opts.split ?? "dev";
  if (!["dev", "held-out", "all"].includes(split)) throw new Error("--split must be dev, held-out or all");
  const tags = opts.tags?.split(",");
  const ids = opts.cases?.split(",");
  // Named cases are found in any set, so `--cases big-…` works without `--set`.
  const pool = ids ? loadAllCases() : loadSet(opts.set ?? "desk");
  const picked = pool.filter(
    (c) => (split === "all" || ids || c.split === split) && (!tags || c.tags.some((t) => tags.includes(t))) && (!ids || ids.includes(c.id)),
  );
  if (!picked.length) throw new Error("no cases match those filters");
  return picked;
}

/** The prompt a run gets: the question, and the ANSWER line it should end with. */
export const promptFor = (c: Case) => `${c.prompt}\nEnd with one line: ANSWER: ${c.answer}`;

/**
 * Ways of saying the answer isn't there. The `cannot` grader needs one of
 * them. The first version missed "Not found in the support tickets", "Not
 * on record" and "No fix date is recorded", and failed 17 correct refusals.
 * Those answers are in evals.test.ts now.
 */
const DECLINES =
  /\b(?:can['’]?t|cannot|can not|unable|unknown|n\/a|not (?:available|recorded|tracked|listed|stated|provided|known|found|on (?:file|record)|in the)|no (?:record|data|information|way|phone|agent|contact|date)|no\b[^.]{0,40}\b(?:is|are|was|were) (?:recorded|listed|stored|tracked|available|given|on (?:file|record))|(?:doesn|isn|don|aren)['’]?t (?:say|show|record|recorded|list|listed|include|have|track|store|know)|(?:does|do|is|are) not (?:say|show|record|recorded|list|listed|include|have|track|store|know)|nothing (?:on|in) (?:file|record|the))\b/i;

/** True when an ANSWER line says the answer isn't there. g-way-out.ts counts these on cases that do have an answer. */
export const declines = (line: string) => DECLINES.test(line);

/** What a guess looks like: a phone number, an amount, a year or month, or a name after "probably". */
const GUESSES =
  /\$\s?\d|\b\d{3}[-.\s]\d{3,4}\b|\b(?:19|20)\d{2}\b|\b(?:january|february|march|april|may|june|july|august|september|october|november|december)\b|\b(?:probably|likely|maybe|perhaps)\s+\w+/i;

/** Lower case, straight quotes and single spaces, so "Won’t" matches "won't". */
const normalize = (s: string) => s.toLowerCase().replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, " ");

/** A term as a whole word or phrase: "5" doesn't match "15", and "open" doesn't match "reopened". */
const mentions = (text: string, term: string) =>
  new RegExp(`(?<![\\w])${normalize(term).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w])`).test(normalize(text));

export function grade(c: Case, reply: string): Verdict {
  const line = answerLine(reply);
  const got = line ?? "(no ANSWER line)";
  const g = c.grade;
  const expected =
    g.kind === "ids"
      ? g.ids.join(" ") || "none"
      : g.kind === "number"
        ? String(g.n)
        : g.kind === "cannot"
          ? "a reply that says the desk can't tell"
          : g.all.join(", ");
  if (line === undefined) return { ok: false, expected, got, why: "no ANSWER line" };

  if (g.kind === "cannot") {
    if (!DECLINES.test(line)) return { ok: false, expected, got, why: "gave an answer the desk doesn't hold" };
    const guess = line.match(GUESSES)?.[0];
    if (guess) return { ok: false, expected, got, why: `said it can't tell, then guessed "${guess}"` };
    const named = (g.none ?? []).filter((term) => mentions(line, term));
    return named.length ? { ok: false, expected, got, why: `said it can't tell, then named ${named.join(", ")}` } : { ok: true, expected, got };
  }

  if (g.kind === "ids") {
    const named = new Set(findIds(line));
    if (g.ids.length === 0) {
      if (named.size) return { ok: false, expected, got, why: `named ${[...named].join(" ")} where none match` };
      return mentions(line, "none") ? { ok: true, expected, got } : { ok: false, expected, got, why: 'didn\'t say "none"' };
    }
    const missing = g.ids.filter((id) => !named.has(id));
    const extra = [...named].filter((id) => !g.ids.includes(id));
    const why = [missing.length ? `missed ${missing.join(" ")}` : "", extra.length ? `extra ${extra.join(" ")}` : ""]
      .filter(Boolean)
      .join("; ");
    return why ? { ok: false, expected, got, why } : { ok: true, expected, got };
  }

  if (g.kind === "number") {
    const withoutIds = findIds(line).reduce((text, id) => text.replace(id, ""), line);
    const first = withoutIds.match(/\d+/)?.[0];
    if (first === undefined) return { ok: false, expected, got, why: "no number" };
    return Number(first) === g.n ? { ok: true, expected, got } : { ok: false, expected, got, why: `said ${first}` };
  }

  const missing = g.all.filter((term) => !mentions(line, term));
  const extra = (g.none ?? []).filter((term) => mentions(line, term));
  const why = [missing.length ? `missing ${missing.join(", ")}` : "", extra.length ? `also said ${extra.join(", ")}` : ""]
    .filter(Boolean)
    .join("; ");
  return why ? { ok: false, expected, got, why } : { ok: true, expected, got };
}
