// When the window fills: keep everything, let the server clear or compact
// it, or have the harness write its own summary.
//
// One long support session on a 6,000-ticket desk, eight questions in one
// conversation. The first is an instruction that only exists in the
// conversation ("our VIPs are Fernwood and Bluefin"). The next four each need
// a ticket list of about 25K tokens, so the window fills. The last three
// check what survived: the VIPs' ticket count, the first answer the model
// gave, and who the VIPs are. The last two are harder to keep: a detail that
// was only ever in a tool result (the first ticket in the login list), and an
// aside the user made in passing that wasn't an instruction.
//
//   keep      no management: the transcript only grows
//   clear     the server clears old tool results (context editing, beta)
//   compact   the server summarizes earlier context (compaction, beta)
//   summary   the harness asks the model for a summary and starts a new
//             transcript from it
//
// The three that manage the window all start at 50K prompt tokens, the
// minimum compaction allows. Every strategy uses prompt caching (b's `both`).
//
//   ./run lessons/05-context/d-window.ts --strategy all
//   ./run lessons/05-context/d-window.ts --strategy compact --verbose
import { parseArgs } from "node:util";
import type Anthropic from "@anthropic-ai/sdk";
import { answerLine, CUSTOMERS, createDesk, findIds } from "../../envs/desk/desk.ts";
import { GET_TICKET, LIST_TICKETS, narrowExecute, SEARCH_TICKETS } from "../../envs/desk/tools.ts";
import { textOf } from "../../kit/anthropic/blocks.ts";
import { client, MODEL, main } from "../../kit/anthropic/client.ts";
import { type Model, recording, type Request } from "../../kit/anthropic/fakes.ts";
import { runAgent } from "../../kit/anthropic/loop.ts";
import { promptTokens } from "../../kit/anthropic/measure.ts";
import { newTraceFile } from "../../kit/anthropic/trace.ts";
import { cost } from "../../kit/anthropic/usage.ts";
import { cyan, dim, table } from "../../kit/term.ts";

const THRESHOLD = 50_000;
const VIPS = ["Fernwood", "Bluefin"];

const desk = createDesk(6000);
const open = (f: (t: (typeof desk.tickets)[number]) => boolean) => desk.tickets.filter((t) => t.status === "open" && f(t)).length;
const firstNumber = (s: string) => Number(s.replace(/(T|AC)-\d+/g, "").match(/\d+/)?.[0]);
const ask = (q: string, answer: string) => `${q}\nEnd with one line: ANSWER: ${answer}`;

type Step = { name: string; prompt: string; expected?: string; ok?: (answer: string) => boolean };
const count = (name: string, area: string): Step => {
  const n = open((t) => t.area === area);
  return { name, prompt: ask(`How many open ${area} tickets are there?`, "<the number>"), expected: String(n), ok: (a) => firstNumber(a) === n };
};
const vipOpen = open((t) => VIPS.includes(t.customer));
const billing = open((t) => t.area === "billing");
const firstLogin = desk.tickets.find((t) => t.status === "open" && t.area === "login")!.id;
const ASIDE = "T-0042";

const SESSION: Step[] = [
  { name: "setup", prompt: `Before we start: for this session, our VIP customers are ${VIPS.join(" and ")}. I'll ask about them later. Reply with just OK.` },
  count("billing", "billing"),
  count("sync", "sync"),
  {
    ...count("export", "export"),
    prompt: ask(
      `How many open export tickets are there? (Unrelated, but so you know: the CEO keeps asking about ${ASIDE}.)`,
      "<the number>",
    ),
  },
  count("login", "login"),
  {
    name: "vip total",
    prompt: ask("How many open tickets do our VIP customers have between them?", "<the number>"),
    expected: String(vipOpen),
    ok: (a) => firstNumber(a) === vipOpen,
  },
  {
    name: "recall answer",
    prompt: ask("At the start, how many open billing tickets did you tell me there were?", "<the number>"),
    expected: String(billing),
    ok: (a) => firstNumber(a) === billing,
  },
  {
    name: "recall vips",
    prompt: ask("Which customers did I say are our VIPs?", "<the customers>"),
    expected: VIPS.join(", "),
    ok: (a) => {
      const named = CUSTOMERS.filter((c) => a.toLowerCase().includes(c.split(" ")[0]!.toLowerCase()));
      return named.length === VIPS.length && VIPS.every((v) => named.includes(v));
    },
  },
  {
    name: "tool detail",
    prompt: ask("In the list of open login tickets from earlier, what was the first ticket's ID?", "<the ID>"),
    expected: firstLogin,
    ok: (a) => findIds(a)[0] === firstLogin,
  },
  {
    name: "aside",
    prompt: ask("Which ticket did I mention the CEO keeps asking about?", "<the ID>"),
    expected: ASIDE,
    ok: (a) => findIds(a)[0] === ASIDE,
  },
];

const SUMMARIZE =
  "Before we go on, write a summary of this session so far, for yourself. It will replace the conversation: " +
  "after this you'll see only the summary and my next question. Keep every instruction I gave you, every " +
  "answer you gave me (with its numbers), and anything unfinished. Leave out raw tool output: you can call the " +
  "tools again.";

const EPHEMERAL = { type: "ephemeral" } as const;
type Strategy = { betas: string[]; context_management?: object };
const STRATEGIES: Record<string, Strategy> = {
  keep: { betas: [] },
  clear: {
    betas: ["context-management-2025-06-27"],
    context_management: {
      edits: [
        {
          type: "clear_tool_uses_20250919",
          trigger: { type: "input_tokens", value: THRESHOLD },
          keep: { type: "tool_uses", value: 2 },
          clear_at_least: { type: "input_tokens", value: 10_000 },
        },
      ],
    },
  },
  compact: {
    betas: ["compact-2026-01-12"],
    context_management: { edits: [{ type: "compact_20260112", trigger: { type: "input_tokens", value: THRESHOLD } }] },
  },
  summary: { betas: [] },
};

/** The beta endpoint takes the same request plus `betas` and `context_management`. */
const beta: Model = (r) => client.beta.messages.create(r as never) as unknown as Promise<Anthropic.Message>;

type Row = { strategy: string; step: string; turn: number; usage: Anthropic.Usage; cost: number; cleared: number; compacted: boolean };

main(async () => {
  const { values } = parseArgs({
    options: {
      strategy: { type: "string", default: "all" },
      verbose: { type: "boolean", default: false },
    },
  });
  const names = values.strategy === "all" ? Object.keys(STRATEGIES) : values.strategy.split(",");
  for (const n of names) if (!STRATEGIES[n]) throw new Error(`--strategy must be all, or some of: ${Object.keys(STRATEGIES).join(", ")}`);

  const system = `You answer questions about a support desk with ${desk.tickets.length} tickets, using your tools.`;
  const tools = [LIST_TICKETS, GET_TICKET, SEARCH_TICKETS];
  const rows: Row[] = [];
  const results: Record<string, string>[] = [];
  const kept: { strategy: string; text: string }[] = [];

  for (const name of names) {
    const strategy = STRATEGIES[name]!;
    // Cache the system prompt and the growing conversation (b's `both`), and
    // add whatever the strategy needs.
    const prepare = (r: Request): Request =>
      ({
        ...r,
        system: [{ type: "text", text: r.system as string, cache_control: EPHEMERAL }],
        cache_control: EPHEMERAL,
        ...(strategy.betas.length ? { betas: strategy.betas } : {}),
        ...(strategy.context_management ? { context_management: strategy.context_management } : {}),
      }) as Request;
    const recorded = recording(beta, newTraceFile(`window-${name}`), { env: { kind: "desk", size: desk.tickets.length, strategy: name } });
    const model: Model = (r) => recorded(prepare(r));
    const note = (step: string, turn: number, response: Anthropic.Message) => {
      const extra = response as Anthropic.Message & { context_management?: { applied_edits?: { cleared_input_tokens?: number }[] } };
      const compaction = response.content.find((b) => (b as { type: string }).type === "compaction") as { content?: string | null } | undefined;
      if (compaction?.content) kept.push({ strategy: name, text: compaction.content });
      rows.push({
        strategy: name,
        step,
        turn,
        usage: response.usage,
        cost: cost(response.usage, response.model) ?? 0,
        cleared: (extra.context_management?.applied_edits ?? []).reduce((n, e) => n + (e.cleared_input_tokens ?? 0), 0),
        compacted: compaction !== undefined,
      });
      if (values.verbose) console.log(dim(`   ${step} turn ${turn}: prompt ${promptTokens(response.usage)}, read ${response.usage.cache_read_input_tokens ?? 0}`));
    };

    console.log(dim(`── ${name}`));
    let history: Anthropic.MessageParam[] = [];
    let last = 0;
    const result: Record<string, string> = { strategy: name };
    for (const step of SESSION) {
      let prompt = step.prompt;
      if (name === "summary" && last > THRESHOLD) {
        // A side call that reuses the same tools and system prompt, so it reads
        // the cache. tool_choice "none" so it writes instead of calling tools.
        const response = await model({
          model: MODEL,
          max_tokens: 16000,
          system,
          tools,
          tool_choice: { type: "none" },
          messages: [...history, { role: "user", content: SUMMARIZE }],
        });
        note(`(summarize before ${step.name})`, 1, response);
        const summary = textOf(response);
        kept.push({ strategy: name, text: summary });
        history = [];
        prompt = `A summary of our session so far, written by you:\n\n${summary}\n\n---\n\n${step.prompt}`;
      }
      let answer = "";
      const outcome = await runAgent({
        model,
        prompt,
        history,
        system,
        tools,
        execute: narrowExecute(desk),
        maxTurns: 6,
        onTurn: ({ turn, response, results }) => {
          note(step.name, turn, response);
          last = promptTokens(response.usage);
          if (!results.length) answer = textOf(response);
        },
      });
      history = outcome.messages;
      if (step.ok) {
        const line = answerLine(answer) ?? "";
        result[step.name] = step.ok(line) ? "yes" : `NO (${line.slice(0, 30) || "no answer"})`;
        if (values.verbose) console.log(cyan(`   ${step.name}: ${line}`));
      }
    }
    results.push(result);
  }

  console.log("\nRight answers:");
  table(results);
  console.log(dim(`expected: ${SESSION.filter((s) => s.expected).map((s) => `${s.name} ${s.expected}`).join(", ")}`));

  console.log("\nWhat it cost:");
  table(
    names.map((name) => {
      const mine = rows.filter((r) => r.strategy === name);
      const prompts = mine.map((r) => promptTokens(r.usage));
      const read = mine.reduce((n, r) => n + (r.usage.cache_read_input_tokens ?? 0), 0);
      const total = prompts.reduce((a, b) => a + b, 0);
      return {
        strategy: name,
        requests: mine.length,
        "peak prompt": Math.max(...prompts),
        "over 100K": mine.filter((r) => promptTokens(r.usage) > 100_000).length,
        "prompt tokens": total,
        "read from cache": `${Math.round((read / total) * 100)}%`,
        cleared: mine.reduce((n, r) => n + r.cleared, 0),
        compactions: mine.filter((r) => r.compacted).length,
        summaries: mine.filter((r) => r.step.startsWith("(summarize")).length,
        cost: `$${mine.reduce((n, r) => n + r.cost, 0).toFixed(4)}`,
      };
    }),
  );

  for (const k of kept) {
    console.log(dim(`\n── what ${k.strategy} kept (${k.text.length} chars):`));
    console.log(k.text.length > 900 ? `${k.text.slice(0, 900)}…` : k.text);
  }
});
