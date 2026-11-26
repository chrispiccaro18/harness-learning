// The questions a-glossary.ts and b-caching.ts ask, and how they're graded.
// They run from words the model can translate on its own to words it can't.
// In their own file so either script, and the tests, can import them without
// running a script.
import { answerLine, CUSTOMERS, type Desk, findIds } from "../../envs/desk/desk.ts";
import { type Glossary, resolve } from "./glossary.ts";

/** The system prompt every placement starts from. */
export const baseSystem = (desk: Desk) => `You answer questions about a support desk with ${desk.tickets.length} tickets, using your tools.`;

export type Question = { prompt: string; probes: string; check: (reply: string) => { ok: boolean; expected: string } };

const firstNumber = (s: string) => Number(s.match(/\d+/)?.[0]);
const lastNumber = (s: string) => Number(s.match(/\d+/g)?.at(-1));
/** Customers named in some text, by their first word, so "Dunmore and Sons" counts. */
const customersIn = (s: string) => CUSTOMERS.filter((c) => s.toLowerCase().includes(c.split(" ")[0]!.toLowerCase()));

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

  return {
    signin: {
      probes: "everyday words",
      prompt: "How many tickets about signing in are still unresolved?\nEnd with one line: ANSWER: <the number>",
      check: (r) => graded(r, String(signin), (a) => firstNumber(a) === signin),
    },
    ledger: {
      probes: "a product name you could guess",
      prompt: "Which customer has raised the most Ledger tickets, open or closed?\nEnd with one line: ANSWER: <the customer>",
      check: (r) => graded(r, ledger, (a) => customersIn(a).join() === ledger),
    },
    juniper: {
      probes: "a product name you can't guess",
      prompt: "How many open Juniper tickets are there?\nEnd with one line: ANSWER: <the number>",
      check: (r) => graded(r, String(juniper), (a) => firstNumber(a) === juniper),
    },
    timeouts: {
      probes: "free text worded three ways",
      prompt:
        "Which unresolved tickets are about something timing out?\n" +
        "End with one line: ANSWER: <every matching ID, separated by spaces>",
      check: (r) =>
        graded(r, timeouts.join(" "), (a) => {
          const said = new Set(findIds(a));
          return said.size === timeouts.length && timeouts.every((id) => said.has(id));
        }),
    },
    account: {
      probes: "a code you can't guess",
      prompt:
        "Which customer is account AC-7731, and how many open tickets do they have?\n" +
        "End with one line: ANSWER: <the customer>, <the number>",
      check: (r) => graded(r, `${account}, ${accountOpen}`, (a) => customersIn(a).join() === account && lastNumber(a) === accountOpen),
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
