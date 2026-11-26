// A small support desk full of tickets. Lesson 04 built it to compare tool
// designs, and later lessons reuse it as a test bed.
//
// The desk is generated from a seed, so the same `size` always produces the
// same tickets, and the right answers can be computed instead of guessed.
// This file is the data and what the tools return, and it never imports an
// SDK. The tools themselves are Anthropic-shaped, so they're in tools.ts.

export const AREAS = ["billing", "sync", "export", "login"] as const;
export const KINDS = ["bug", "question", "feature"] as const;
export type Area = (typeof AREAS)[number];
export type Kind = (typeof KINDS)[number];

export type Ticket = {
  id: string;
  customer: string;
  status: "open" | "closed";
  kind: Kind;
  area: Area;
  opened: string;
  title: string;
  body: string;
};

// What a ticket ID looks like. The desk makes IDs with formatId, and the tool
// descriptions, the errors, the forgiving variant in b-errors.ts and the
// grader all build on these too, so none of them can drift from the data.
export const ID_PREFIX = "T-";
export const ID_DIGITS = 4;
export const formatId = (n: number) => `${ID_PREFIX}${String(n).padStart(ID_DIGITS, "0")}`;
/** The ticket number in anything a person might write: "T-0012", "t-12", "12", "ticket 12". */
export function parseId(text: string): number | undefined {
  const digits = text.match(/\d+/)?.[0];
  return digits === undefined ? undefined : Number(digits);
}
export const EXAMPLE_ID = formatId(42);
/** Every ID mentioned in some text, in order. */
export const findIds = (text: string) => text.match(new RegExp(`${ID_PREFIX}\\d{${ID_DIGITS}}`, "g")) ?? [];

export const CUSTOMERS = ["Acme Corp", "Bluefin", "Corvid Labs", "Dunmore & Sons", "Etna Foods", "Fernwood"];

// `timeout` marks the issues that are about something timing out. They're
// worded three different ways on purpose: "timed out", "timeout", "times out".
const ISSUES: { area: Area; kind: Kind; title: string; body: string; timeout?: true }[] = [
  { area: "billing", kind: "bug", title: "Invoice shows the wrong tax rate", body: "Our October invoice charged 21% VAT, but we're registered at 9%." },
  { area: "billing", kind: "bug", title: "Charged twice this month", body: "Two identical charges hit our card on the 1st." },
  { area: "billing", kind: "question", title: "How do we change the billing contact?", body: "Our finance lead changed. Where do we update the address invoices go to?" },
  { area: "billing", kind: "feature", title: "Annual invoicing", body: "We'd like one invoice a year instead of twelve." },
  { area: "sync", kind: "bug", title: "Sync stalls at 99%", body: "The progress bar sits at 99% for hours. Restarting the app doesn't help." },
  { area: "sync", kind: "bug", title: "Large projects won't sync", body: "Projects over about 2,000 items fail with 'request timed out' after a minute.", timeout: true },
  { area: "sync", kind: "bug", title: "Duplicate items after sync", body: "Every item edited offline shows up twice once the laptop reconnects." },
  { area: "sync", kind: "feature", title: "A 'sync now' button", body: "We'd like to force a sync before a meeting instead of waiting." },
  { area: "export", kind: "bug", title: "CSV export drops the last row", body: "Every CSV export is missing the final row of the table." },
  { area: "export", kind: "bug", title: "Export never finishes for big workspaces", body: "Exporting our main workspace spins for ten minutes, then shows a gateway timeout.", timeout: true },
  { area: "export", kind: "bug", title: "Exported dates are in UTC", body: "Due dates in the export are in UTC, not our local time, so some land on the wrong day." },
  { area: "export", kind: "question", title: "Where do scheduled exports go?", body: "We set up a weekly export but can't find the files anywhere." },
  { area: "login", kind: "bug", title: "SSO login loops back to the sign-in page", body: "After the Okta redirect we land on the sign-in page again." },
  { area: "login", kind: "bug", title: "Password reset email never arrives", body: "Reset emails don't arrive for anyone at our domain. Spam folders are empty." },
  { area: "login", kind: "bug", title: "Signed out every few minutes", body: "The session times out after about five minutes idle. It used to last a day.", timeout: true },
  { area: "login", kind: "question", title: "Can we require 2FA for everyone?", body: "Is there an admin setting that makes two-factor mandatory?" },
];

const DETAILS = [
  "This blocks our month-end close.",
  "It happens in Chrome and Firefox.",
  "It started after last week's update.",
  "Three people on our team see it.",
  "Not urgent, but it's annoying.",
  "We'd appreciate an update by Friday.",
];

/** A tiny seeded random number generator (an LCG): good enough for test data, useless for anything else. */
function random(seed: number) {
  let s = seed;
  return () => (s = (s * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
}

export type Desk = { tickets: Ticket[]; byId: Map<string, Ticket>; timeoutIds: Set<string> };

export function createDesk(size = 40, seed = 4): Desk {
  const r = random(seed);
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)] as T;
  const tickets: Ticket[] = [];
  const timeoutIds = new Set<string>();
  for (let i = 1; i <= size; i++) {
    const issue = pick(ISSUES);
    const id = formatId(i);
    const day = 1 + Math.floor(r() * 85); // Sept 1 to late Nov 2026
    const opened = new Date(Date.UTC(2026, 8, day)).toISOString().slice(0, 10);
    tickets.push({
      id,
      customer: pick(CUSTOMERS),
      status: r() < 0.6 ? "open" : "closed",
      kind: issue.kind,
      area: issue.area,
      opened,
      title: issue.title,
      body: `${issue.body} ${pick(DETAILS)}`,
    });
    if (issue.timeout) timeoutIds.add(id);
  }
  return { tickets, byId: new Map(tickets.map((t) => [t.id, t])), timeoutIds };
}

// ── ways to show a ticket ───────────────────────────────────────────────────

/** One line per ticket: what a list should show. */
export const ticketLine = (t: Ticket) =>
  `${t.id}  ${t.status.padEnd(6)}  ${t.kind.padEnd(8)}  ${t.area.padEnd(7)}  ${t.customer.padEnd(14)}  ${t.title}`;

/** The whole ticket, as a Markdown file. This is what `cat` shows in lesson 04's fake shell. */
export const ticketFile = (t: Ticket) =>
  [
    `id: ${t.id}`,
    `customer: ${t.customer}`,
    `status: ${t.status}`,
    `kind: ${t.kind}`,
    `area: ${t.area}`,
    `opened: ${t.opened}`,
    "",
    `# ${t.title}`,
    "",
    t.body,
    "",
  ].join("\n");

/** The desk as files, for the shell: `tickets/T-0001.md` and so on. */
export const deskFiles = (desk: Desk) => new Map(desk.tickets.map((t) => [`tickets/${t.id}.md`, ticketFile(t)]));

// ── questions with answers the harness can check ────────────────────────────

export type Check = { ok: boolean; expected: string };

export type Question = { prompt: string; check: (answer: string, desk: Desk) => Check };

export function openBugCounts(desk: Desk): [string, number][] {
  const counts = new Map<string, number>();
  for (const t of desk.tickets) {
    if (t.status === "open" && t.kind === "bug") counts.set(t.customer, (counts.get(t.customer) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1]);
}

// Each question asks for a final ANSWER line, and the check reads only that
// line. Grading the whole reply is unreliable: a careful answer mentions the
// runner-up, or the tickets it ruled out, and a text search can't tell those
// apart from the claim. Making the output checkable is part of designing a
// task you mean to measure (lesson 07).
/** The text after the final `ANSWER:` line. Grade only this, never the whole reply. */
export const answerLine = (answer: string) => answer.match(/ANSWER:\s*(.+)$/im)?.[1]?.trim();

export const QUESTIONS: Record<string, Question> = {
  bugs: {
    prompt:
      "Which customer has the most open bugs, and how many do they have?\n" +
      "End with one line: ANSWER: <customer>, <count>",
    check(reply, desk) {
      const [customer, count] = openBugCounts(desk)[0] ?? ["nobody", 0];
      const answer = answerLine(reply);
      const ok = !!answer && answer.includes(customer) && new RegExp(`\\b${count}\\b`).test(answer);
      return { ok, expected: `${customer}, ${count}${answer ? "" : "; no ANSWER line"}` };
    },
  },
  timeouts: {
    prompt:
      "Which open tickets are about something timing out? List their IDs and customers.\n" +
      "End with one line: ANSWER: <every matching ID, separated by spaces>",
    check(reply, desk) {
      const expected = desk.tickets.filter((t) => t.status === "open" && desk.timeoutIds.has(t.id)).map((t) => t.id);
      const answer = answerLine(reply);
      if (!answer) return { ok: false, expected: `${expected.join(" ")}; no ANSWER line` };
      const mentioned = new Set(findIds(answer));
      const missing = expected.filter((id) => !mentioned.has(id));
      const extra = [...mentioned].filter((id) => !expected.includes(id));
      const ok = missing.length === 0 && extra.length === 0;
      const notes = [missing.length ? `missed ${missing.join(" ")}` : "", extra.length ? `extra ${extra.join(" ")}` : ""];
      return { ok, expected: [expected.join(" "), ...notes].filter(Boolean).join("; ") };
    },
  },
};

// ── what the tools return ───────────────────────────────────────────────────

/** count_tickets' result. A filter that's null or missing means "any". */
export function countTickets(desk: Desk, input: Record<string, string | null | undefined>): string {
  const { group_by, ...filters } = input;
  const set = Object.entries(filters).filter(([, v]) => v != null);
  const counts = new Map<string, number>();
  for (const t of desk.tickets) {
    if (set.every(([k, v]) => t[k as keyof Ticket] === v)) {
      const key = t[group_by as keyof Ticket];
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  if (!counts.size) return "No tickets match.";
  return [...counts].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k}: ${n}`).join("\n");
}

/** Lines for a list result, with a count first so the model never has to count lines. */
export function listResult(tickets: Ticket[], what: string): string {
  if (tickets.length === 0) return `No tickets ${what}.`;
  return [`${tickets.length} tickets ${what}:`, ...tickets.map(ticketLine)].join("\n");
}

export function getTicket(desk: Desk, id: string): string {
  const ticket = desk.byId.get(id.trim().toUpperCase());
  if (ticket) return ticketFile(ticket);
  const n = parseId(id);
  const guess = n === undefined ? undefined : formatId(n);
  const hint = guess && desk.byId.has(guess) ? ` Did you mean ${guess}?` : "";
  throw new Error(`No ticket "${id}". IDs look like ${EXAMPLE_ID}: "${ID_PREFIX}" and ${ID_DIGITS} digits.${hint}`);
}
