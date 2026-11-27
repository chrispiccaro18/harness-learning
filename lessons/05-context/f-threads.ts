// Message threads vs. sending the whole transcript every time.
//
// One session of six questions on a 3,000-ticket desk, each needing a ticket
// list of about 12K tokens, so the conversation grows to about 80K. Each
// --mode sends it differently:
//
//   full     stateless: every request carries the whole conversation
//   thread   a message thread (beta): after the first request, only new messages
//   lost     a thread that breaks partway through, so the wrapper replays the
//            conversation from the harness's own copy
//
//   ./run lessons/05-context/f-threads.ts --mode all
//
// Compare what went over the wire with what was billed.
import { parseArgs } from "node:util";
import type Anthropic from "@anthropic-ai/sdk";
import { answerLine, createDesk } from "../../envs/desk/desk.ts";
import { GET_TICKET, LIST_TICKETS, narrowExecute, SEARCH_TICKETS } from "../../envs/desk/tools.ts";
import { textOf } from "../../kit/anthropic/blocks.ts";
import { client, main } from "../../kit/anthropic/client.ts";
import { type Model, recording, type Request } from "../../kit/anthropic/fakes.ts";
import { runAgent } from "../../kit/anthropic/loop.ts";
import { promptTokens } from "../../kit/anthropic/measure.ts";
import { newTraceFile } from "../../kit/anthropic/trace.ts";
import { cost } from "../../kit/anthropic/usage.ts";
import { dim, table } from "../../kit/term.ts";
import { THREADS_BETA, threaded } from "./threads.ts";

const desk = createDesk(3000);
const openCount = (f: (t: (typeof desk.tickets)[number]) => boolean) => desk.tickets.filter((t) => t.status === "open" && f(t)).length;
const QUESTIONS = [
  ...["billing", "sync", "export", "login"].map((area) => ({ ask: `How many open ${area} tickets are there?`, n: openCount((t) => t.area === area) })),
  ...["Fernwood", "Bluefin"].map((c) => ({ ask: `How many open tickets does ${c} have?`, n: openCount((t) => t.customer === c) })),
];

const EPHEMERAL = { type: "ephemeral" } as const;
/** The beta endpoint takes the same request, plus `betas` and `thread`. */
const beta: Model = (r) => client.beta.messages.create(r as never) as unknown as Promise<Anthropic.Message>;

main(async () => {
  const { values } = parseArgs({ options: { mode: { type: "string", default: "all" } } });
  const modes = values.mode === "all" ? ["full", "thread", "lost"] : values.mode.split(",");
  const system = `You answer questions about a support desk with ${desk.tickets.length} tickets, using your tools.`;
  const tools = [LIST_TICKETS, GET_TICKET, SEARCH_TICKETS];
  const rows = [];

  for (const mode of modes) {
    console.log(dim(`── ${mode}`));
    // Measure what actually goes over the wire, and how long each call takes.
    const wire: { bytes: number; ms: number }[] = [];
    const recorded = recording(beta, newTraceFile(`threads-${mode}`), { env: { kind: "desk", size: desk.tickets.length, mode } });
    const send: Model = async (r) => {
      const started = Date.now();
      try {
        return await recorded(r);
      } finally {
        wire.push({ bytes: JSON.stringify(r).length, ms: Date.now() - started });
      }
    };
    const thread = mode === "full" ? undefined : threaded(send, { loseAfter: mode === "lost" ? 5 : undefined });
    // Same caching as b and d, on every mode. Top-level cache_control is one of
    // a thread's fixed fields, so it has to be identical on every request.
    const cached = (r: Request): Request => ({
      ...r,
      system: [{ type: "text", text: r.system as string, cache_control: EPHEMERAL }],
      cache_control: EPHEMERAL,
      ...(thread ? {} : { betas: [THREADS_BETA] }),
    }) as Request;
    const inner = thread ?? send;
    const model: Model = (r) => inner(cached(r));

    let history: Anthropic.MessageParam[] = [];
    let right = 0;
    let billed = 0;
    let spent = 0;
    for (const q of QUESTIONS) {
      let answer = "";
      const outcome = await runAgent({
        model,
        prompt: `${q.ask}\nEnd with one line: ANSWER: <the number>`,
        history,
        system,
        tools,
        execute: narrowExecute(desk),
        maxTurns: 6,
        onTurn: ({ response, results }) => {
          billed += promptTokens(response.usage);
          spent += cost(response.usage, response.model) ?? 0;
          if (!results.length) answer = textOf(response);
        },
      });
      history = outcome.messages;
      if (Number((answerLine(answer) ?? "").match(/\d+/)?.[0]) === q.n) right++;
    }
    const kb = (n: number) => `${Math.round(n / 1000)}K`;
    rows.push({
      mode,
      right: `${right}/${QUESTIONS.length}`,
      "API calls": wire.length,
      replays: thread?.stats.replays ?? 0,
      "sent, total": kb(wire.reduce((n, w) => n + w.bytes, 0)),
      "sent, largest": kb(Math.max(...wire.map((w) => w.bytes))),
      "prompt tokens billed": billed,
      "avg ms per call": Math.round(wire.reduce((n, w) => n + w.ms, 0) / wire.length),
      cost: `$${spent.toFixed(4)}`,
    });
  }
  console.log();
  table(rows);
  console.log(dim("sent = bytes of request JSON; prompt tokens billed counts cached tokens too"));
});
