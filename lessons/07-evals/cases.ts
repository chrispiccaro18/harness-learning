// The eval set and its graders.
//
// The cases are data, in evals/desk.jsonl: they outlive this lesson and any
// harness it builds. Each one is an input (a question about the desk) plus
// how to judge the output. The judging is code, and it reads only the final
// ANSWER line, as lesson 04 learned to (envs/desk/desk.ts, answerLine).
//
// Every expected answer is about the default desk (createDesk(): 40 tickets,
// seed 4) and is written down in the data, not computed. evals.test.ts
// computes each one again from the desk, so a change to the desk fails a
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
  | { kind: "text"; all: string[]; none?: string[] };

export type Case = {
  id: string;
  /** "dev" cases are for working on the harness. "held-out" ones are for checking it at the end. */
  split: "dev" | "held-out";
  tags: string[];
  prompt: string;
  /** What the ANSWER line should look like. It's added to the prompt. */
  answer: string;
  grade: Grade;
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

/** The prompt a run gets: the question, and the ANSWER line it should end with. */
export const promptFor = (c: Case) => `${c.prompt}\nEnd with one line: ANSWER: ${c.answer}`;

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
    g.kind === "ids" ? g.ids.join(" ") || "none" : g.kind === "number" ? String(g.n) : g.all.join(", ");
  if (line === undefined) return { ok: false, expected, got, why: "no ANSWER line" };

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
