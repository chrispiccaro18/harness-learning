// Is a fork free? Measuring cached-prefix forks vs. fresh subagents.
//
// Tests Ibryam's claim that forks are "essentially free" because they reuse the
// parent's prompt cache. Cached reads are discounted (0.1x on Haiku 5.5), not
// free, and output tokens are never cached.
//
// Setup:
//   - A parent conversation builds a shared ~3k+ token prefix (system prompt +
//     desk policy reference + all 40 ticket summaries read on turn 1).
//   - Then 3 parallel sub-questions run two ways:
//       fork:  inherits the parent's cached prefix (with `cache_control` on the
//              last shared block) and asks the sub-question directly.
//       fresh: starts each subagent with a minimal prompt and desk tools, with
//              no parent history.
//   - A unique session nonce ensures no cross-run cache bleed.
//
//   ./run lessons/09-composition/c-fork-cache.ts
import { randomUUID } from "node:crypto";
import type Anthropic from "@anthropic-ai/sdk";
import { answerLine, createDesk, type Desk, openBugCounts, ticketLine } from "../../envs/desk/desk.ts";
import { COUNT_TICKETS, GET_TICKET, LIST_TICKETS, narrowExecute, SEARCH_TICKETS } from "../../envs/desk/tools.ts";
import { client, main } from "../../kit/anthropic/client.ts";
import { type Model, realModel, type Request } from "../../kit/anthropic/fakes.ts";
import { cyan, dim, table } from "../../kit/term.ts";
import { runSubagent, sumUsage, type UsageTotals } from "./orchestrator.ts";

const EPHEMERAL = { type: "ephemeral" } as const;

export type SubQuestion = {
  id: string;
  prompt: string;
  check: (reply: string, desk: Desk) => boolean;
};

export function subQuestions(): SubQuestion[] {
  return [
    {
      id: "top-bugs",
      prompt:
        "From the support desk tickets, which customer has the most open bugs and how many?\n" +
        "End with one line: ANSWER: <customer>, <count>",
      check(reply, desk) {
        const [customer, count] = openBugCounts(desk)[0] ?? ["nobody", 0];
        const line = answerLine(reply);
        return !!line && line.includes(customer) && new RegExp(`\\b${count}\\b`).test(line);
      },
    },
    {
      id: "billing-open",
      prompt:
        "How many open tickets (of any kind) are in the billing area?\n" +
        "End with one line: ANSWER: <count>",
      check(reply, desk) {
        const expected = desk.tickets.filter((t) => t.status === "open" && t.area === "billing").length;
        const line = answerLine(reply);
        return !!line && new RegExp(`\\b${expected}\\b`).test(line);
      },
    },
    {
      id: "closed-total",
      prompt:
        "How many closed tickets are on the desk in total?\n" +
        "End with one line: ANSWER: <count>",
      check(reply, desk) {
        const expected = desk.tickets.filter((t) => t.status === "closed").length;
        const line = answerLine(reply);
        return !!line && new RegExp(`\\b${expected}\\b`).test(line);
      },
    },
  ];
}

/**
 * Build a deterministic parent prefix large enough to exceed Haiku's minimum
 * cache threshold (~2,500+ tokens): desk handbook + all 40 ticket summaries.
 */
export function buildParentPrefix(desk: Desk, sessionNonce: string): {
  system: string;
  history: Anthropic.MessageParam[];
} {
  const handbook = Array.from({ length: 18 }, (_, i) => {
    const n = i + 1;
    return (
      `Policy Section ${n}: Support desk triage procedures require verifying ticket status (open vs closed), ` +
      `kind (bug, question, feature), area (billing, sync, export, login), and exact customer name before ` +
      `summarizing counts. Never estimate from memory when the ticket table is present in context.`
    );
  }).join("\n");

  const system =
    `Session ${sessionNonce}.\n` +
    "You are a support desk analyst. Answer accurately and end with the requested ANSWER: line.\n\n" +
    `## Desk Handbook\n${handbook}`;

  const allLines = desk.tickets.map(ticketLine).join("\n");
  const history: Anthropic.MessageParam[] = [
    {
      role: "user",
      content: [
        {
          type: "text",
          text:
            `Here is the complete snapshot of all ${desk.tickets.length} support desk tickets for this session:\n\n` +
            `${allLines}\n\nAcknowledge that you have loaded the snapshot in one short sentence.`,
          cache_control: EPHEMERAL,
        },
      ],
    },
    {
      role: "assistant",
      content: [{ type: "text", text: `Loaded all ${desk.tickets.length} support desk tickets and ready for follow-up questions.` }],
    },
  ];

  return { system, history };
}

/**
 * Prepare a fork request: attach `cache_control` to the system prompt so the
 * tools + system + cached history prefix are all eligible for cache reads.
 */
export function prepareForkRequest(request: Request): Request {
  const system: Anthropic.TextBlockParam[] | undefined =
    typeof request.system === "string"
      ? [{ type: "text", text: request.system, cache_control: EPHEMERAL }]
      : request.system;
  return { ...request, system };
}

export type ForkVsFreshReport = {
  parentWarm: UsageTotals;
  forkWorkers: { id: string; ok: boolean; stats: UsageTotals }[];
  freshWorkers: { id: string; ok: boolean; stats: UsageTotals }[];
  forkTotal: UsageTotals;
  freshTotal: UsageTotals;
  forkWallMs: number;
  freshWallMs: number;
};

export async function runForkVsFresh(opts: {
  desk: Desk;
  model: Model;
  sessionNonce?: string;
  record?: boolean;
}): Promise<ForkVsFreshReport> {
  const { desk, model, sessionNonce = randomUUID().slice(0, 8), record = true } = opts;
  const tools = [LIST_TICKETS, COUNT_TICKETS, GET_TICKET, SEARCH_TICKETS];
  const { system, history } = buildParentPrefix(desk, sessionNonce);
  const questions = subQuestions();

  // Step 1: Warm the parent prefix with one lightweight parent turn so the
  // shared prefix (tools + system + snapshot message) is written to cache.
  const warm = await runSubagent({
    role: "parent-warm",
    depth: 0,
    model,
    prompt: "Confirm the total number of tickets in the snapshot above in one short sentence.",
    history,
    system,
    tools,
    execute: narrowExecute(desk),
    maxTurns: 2,
    prepare: prepareForkRequest,
    traceLabel: "09c-parent-warm",
    env: { kind: "09c-fork-cache", part: "parent-warm", sessionNonce },
    record,
  });

  // Step 2: 3 parallel cached-prefix forks inheriting `history` + `system`.
  const forkStart = Date.now();
  const forkRuns = await Promise.all(
    questions.map((q) =>
      runSubagent({
        role: `fork-${q.id}`,
        depth: 1,
        model,
        prompt: q.prompt,
        history,
        system,
        tools,
        execute: narrowExecute(desk),
        maxTurns: 4,
        prepare: prepareForkRequest,
        traceLabel: `09c-fork-${q.id}`,
        env: { kind: "09c-fork-cache", part: "fork", question: q.id, sessionNonce },
        record,
      }),
    ),
  );
  const forkWallMs = Date.now() - forkStart;

  // Step 3: 3 parallel fresh subagents with minimal system prompt and NO parent history.
  const freshStart = Date.now();
  const freshRuns = await Promise.all(
    questions.map((q) =>
      runSubagent({
        role: `fresh-${q.id}`,
        depth: 1,
        model,
        prompt: q.prompt,
        system: `Session ${sessionNonce}-fresh. You are a support desk subagent. Use the desk tools to answer accurately.`,
        tools,
        execute: narrowExecute(desk),
        maxTurns: 6,
        traceLabel: `09c-fresh-${q.id}`,
        env: { kind: "09c-fork-cache", part: "fresh", question: q.id, sessionNonce },
        record,
      }),
    ),
  );
  const freshWallMs = Date.now() - freshStart;

  const forkWorkers = forkRuns.map((r, i) => ({
    id: questions[i]!.id,
    ok: questions[i]!.check(r.answer, desk),
    stats: r.stats,
  }));
  const freshWorkers = freshRuns.map((r, i) => ({
    id: questions[i]!.id,
    ok: questions[i]!.check(r.answer, desk),
    stats: r.stats,
  }));

  return {
    parentWarm: warm.stats,
    forkWorkers,
    freshWorkers,
    forkTotal: sumUsage(forkWorkers.map((w) => w.stats)),
    freshTotal: sumUsage(freshWorkers.map((w) => w.stats)),
    forkWallMs,
    freshWallMs,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main(async () => {
    const desk = createDesk(40, 4);
    const model = realModel(client);

    console.log(cyan("Is a fork free? Cached-prefix forks vs. fresh subagents (3 parallel workers)"));
    const report = await runForkVsFresh({ desk, model });

    const rows = [
      {
        arm: "parent-warm (1 turn)",
        passed: "-",
        "prompt in": report.parentWarm.input,
        "cache write": report.parentWarm.cacheWrite,
        "cache read": report.parentWarm.cacheRead,
        out: report.parentWarm.output,
        cost: `$${report.parentWarm.cost.toFixed(5)}`,
        "wall ms": report.parentWarm.ms,
      },
      {
        arm: "3× fork (cached prefix)",
        passed: `${report.forkWorkers.filter((w) => w.ok).length}/${report.forkWorkers.length}`,
        "prompt in": report.forkTotal.input,
        "cache write": report.forkTotal.cacheWrite,
        "cache read": report.forkTotal.cacheRead,
        out: report.forkTotal.output,
        cost: `$${report.forkTotal.cost.toFixed(5)}`,
        "wall ms": report.forkWallMs,
      },
      {
        arm: "3× fresh (no history)",
        passed: `${report.freshWorkers.filter((w) => w.ok).length}/${report.freshWorkers.length}`,
        "prompt in": report.freshTotal.input,
        "cache write": report.freshTotal.cacheWrite,
        "cache read": report.freshTotal.cacheRead,
        out: report.freshTotal.output,
        cost: `$${report.freshTotal.cost.toFixed(5)}`,
        "wall ms": report.freshWallMs,
      },
    ];
    table(rows);

    const cacheShare =
      report.forkTotal.input > 0 ? ((report.forkTotal.cacheRead / report.forkTotal.input) * 100).toFixed(1) : "0.0";
    console.log(
      dim(
        `Fork cache-read share: ${cacheShare}% (${report.forkTotal.cacheRead}/${report.forkTotal.input} tokens). ` +
          `Fork-only cost = $${report.forkTotal.cost.toFixed(5)} vs. Fresh = $${report.freshTotal.cost.toFixed(5)}.`,
      ),
    );
  });
}
