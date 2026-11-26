// The questions this lesson's scripts ask, and how they're graded. They run
// from words the model can translate on its own to words it can't. In their
// own file so any script, and the tests, can import them without running one.
//
// Each question can be graded two ways. `check` reads the ANSWER line, as
// a-glossary.ts and b-caching.ts do. `grade` reads a structured answer, as
// c-structured.ts does, and can tell "wrong" from "didn't know".
import { answerLine, CUSTOMERS, type Desk, findIds } from "../../envs/desk/desk.ts";
import { type Glossary, resolve } from "./glossary.ts";

/** The system prompt every placement starts from. */
export const baseSystem = (desk: Desk) => `You answer questions about a support desk with ${desk.tickets.length} tickets, using your tools.`;

/** A final answer as data: what c-structured.ts asks for, and what an ANSWER line is parsed into. */
export type Structured = { customer: string | null; count: number | null; ticket_ids: string[]; assumptions: string[] };

/** "unknown" means the answer left the field it needed empty: it said it didn't know. */
export type Verdict = "right" | "wrong" | "unknown";

export type Question = {
  probes: string;
  /** The question on its own. */
  ask: string;
  /** The question plus an instruction to end with an ANSWER line. */
  prompt: string;
  check: (reply: string) => { ok: boolean; expected: string };
  grade: (answer: Structured) => Verdict;
  expected: string;
};

const firstNumber = (s: string) => Number(s.match(/\d+/)?.[0]);
const lastNumber = (s: string) => Number(s.match(/\d+/g)?.at(-1));
/** Customers named in some text, by their first word, so "Dunmore and Sons" counts. */
const customersIn = (s: string) => CUSTOMERS.filter((c) => s.toLowerCase().includes(c.split(" ")[0]!.toLowerCase()));

/** Read an ANSWER line into the structured shape, as well as a regex can. */
export function fromLine(reply: string): Structured | undefined {
  const answer = answerLine(reply);
  if (answer === undefined) return undefined;
  const named = customersIn(answer);
  const numbers = answer.replace(/(T|AC)-\d+/g, "").match(/\d+/g) ?? [];
  return {
    customer: named.length === 1 ? named[0]! : null,
    count: numbers.length ? Number(numbers.at(-1)) : null,
    ticket_ids: findIds(answer),
    assumptions: [],
  };
}

const verdict = (said: unknown, ok: boolean): Verdict => (said === null ? "unknown" : ok ? "right" : "wrong");
const sameCustomer = (said: string, expected: string) => customersIn(said).join() === expected;

export function questions(desk: Desk, g: Glossary): Record<string, Question> {
  const count = (f: (t: Desk["tickets"][number]) => boolean) => desk.tickets.filter(f).length;
  const graded = (reply: string, expected: string, ok: (answer: string) => boolean) => {
    const answer = answerLine(reply);
    return answer ? { ok: ok(answer), expected } : { ok: false, expected: `${expected}; no ANSWER line` };
  };

  const signin = count((t) => t.area === "login" && t.status === "open");
  const juniper = count((t) => t.area === "export" && t.status === "open");
  const ledger = topCustomer(desk, "billing");
  const timeouts = desk.tickets.filter((t) => t.status === "open" && desk.timeoutIds.has(t.id)).map((t) => t.id);
  const account = resolve(g, "customer", "AC-7731")!;
  const accountOpen = count((t) => t.customer === account && t.status === "open");
  const asked = (ask: string, answer: string) => ({ ask, prompt: `${ask}\nEnd with one line: ANSWER: ${answer}` });
  const sameIds = (ids: string[]) => {
    const said = new Set(ids);
    return said.size === timeouts.length && timeouts.every((id) => said.has(id));
  };

  return {
    signin: {
      probes: "everyday words",
      ...asked("How many tickets about signing in are still unresolved?", "<the number>"),
      check: (r) => graded(r, String(signin), (a) => firstNumber(a) === signin),
      grade: (s) => verdict(s.count, s.count === signin),
      expected: String(signin),
    },
    ledger: {
      probes: "a product name you could guess",
      ...asked("Which customer has raised the most Ledger tickets, open or closed?", "<the customer>"),
      check: (r) => graded(r, ledger, (a) => customersIn(a).join() === ledger),
      grade: (s) => verdict(s.customer, s.customer !== null && sameCustomer(s.customer, ledger)),
      expected: ledger,
    },
    juniper: {
      probes: "a product name you can't guess",
      ...asked("How many open Juniper tickets are there?", "<the number>"),
      check: (r) => graded(r, String(juniper), (a) => firstNumber(a) === juniper),
      grade: (s) => verdict(s.count, s.count === juniper),
      expected: String(juniper),
    },
    timeouts: {
      probes: "free text worded three ways",
      ...asked("Which unresolved tickets are about something timing out?", "<every matching ID, separated by spaces>"),
      check: (r) => graded(r, timeouts.join(" "), (a) => sameIds(findIds(a))),
      grade: (s) => verdict(s.ticket_ids.length ? s.ticket_ids : null, sameIds(s.ticket_ids)),
      expected: timeouts.join(" "),
    },
    account: {
      probes: "a code you can't guess",
      ...asked("Which customer is account AC-7731, and how many open tickets do they have?", "<the customer>, <the number>"),
      check: (r) => graded(r, `${account}, ${accountOpen}`, (a) => customersIn(a).join() === account && lastNumber(a) === accountOpen),
      grade: (s) => {
        if (s.customer === null) return "unknown";
        if (!sameCustomer(s.customer, account)) return "wrong";
        return verdict(s.count, s.count === accountOpen);
      },
      expected: `${account}, ${accountOpen}`,
    },
  };
}

/** The customer with the most tickets in an area. Throws if two tie, since then the question has two right answers. */
function topCustomer(desk: Desk, area: string): string {
  const counts = new Map<string, number>();
  for (const t of desk.tickets) if (t.area === area) counts.set(t.customer, (counts.get(t.customer) ?? 0) + 1);
  const [first, second] = [...counts].sort((a, b) => b[1] - a[1]);
  if (!first || (second && second[1] === first[1])) throw new Error(`No single top customer for ${area}`);
  return first[0];
}
