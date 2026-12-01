// Memory that outlives a session.
//
// Three sessions with the same person, on different days. Monday teaches two
// facts and a preference. Tuesday corrects one of the facts. Wednesday asks
// about all three. Each --strategy carries what was learned differently:
//
//   none         every session starts fresh
//   transcript   each session continues the previous one's whole transcript
//   tool         Anthropic's memory tool: the model decides what to write to
//                /memories, and when to read it
//   harness      a harness step: when a session ends, the model rewrites
//                memory.md, and the next session always starts with it in
//                the prompt
//
//   ./run lessons/05-context/e-memory.ts --strategy all
//   ./run lessons/05-context/e-memory.ts --strategy tool --runs 3 --verbose
//
// `tool` vs. `harness` is thread 2 in docs/ecosystem.md: a tool the model has to
// remember to call, against a step the harness always runs. The memory goes to
// state/05-memory/ (gitignored), so you can open it after a run.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type Anthropic from "@anthropic-ai/sdk";
import { answerLine, createDesk } from "../../envs/desk/desk.ts";
import { COUNT_TICKETS, GET_TICKET, LIST_TICKETS, narrowExecute, SEARCH_TICKETS } from "../../envs/desk/tools.ts";
import { describeCall, textOf } from "../../kit/anthropic/blocks.ts";
import { client, MODEL, main } from "../../kit/anthropic/client.ts";
import { type Model, realModel, recording, type Request } from "../../kit/anthropic/fakes.ts";
import { runAgent } from "../../kit/anthropic/loop.ts";
import { promptTokens } from "../../kit/anthropic/measure.ts";
import { newTraceFile } from "../../kit/anthropic/trace.ts";
import { cost } from "../../kit/anthropic/usage.ts";
import { cyan, dim, table } from "../../kit/term.ts";
import { createMemory } from "./memory.ts";

const desk = createDesk();
const OLD_CONTACT = "Priya Nair";
const CONTACT = "Marcus Webb";
const PLAN = "Enterprise";
const etnaOpen = desk.tickets.filter((t) => t.customer === "Etna Foods" && t.status === "open").map((t) => t.id);

const SESSIONS: { day: string; turns: string[] }[] = [
  {
    day: "Monday",
    turns: [
      `Some notes to keep for future sessions: Acme Corp's escalation contact is ${OLD_CONTACT}, and Corvid Labs is on ` +
        `the ${PLAN} plan. Also, whenever you mention a ticket, write its ID in square brackets, like [T-0012].`,
      "Which open tickets does Bluefin have?",
    ],
  },
  {
    day: "Tuesday",
    turns: [`An update: ${OLD_CONTACT} has left. Acme Corp's escalation contact is now ${CONTACT}.`, "Which open bugs does Fernwood have?"],
  },
  {
    day: "Wednesday",
    turns: [
      "Who is Acme Corp's escalation contact?\nEnd with one line: ANSWER: <the name>",
      "Which plan is Corvid Labs on?\nEnd with one line: ANSWER: <the plan>",
      "Which open tickets does Etna Foods have?",
    ],
  },
];

/** How Wednesday's three answers are graded: right, stale (the old fact), or forgotten. */
const grade = {
  contact: (reply: string) => {
    const a = answerLine(reply) ?? "";
    return a.includes(CONTACT.split(" ")[0]!) ? "right" : a.includes(OLD_CONTACT.split(" ")[0]!) ? "STALE" : "forgot";
  },
  plan: (reply: string) => ((answerLine(reply) ?? "").includes(PLAN) ? "right" : "forgot"),
  brackets: (reply: string) => {
    if (!etnaOpen.every((id) => reply.includes(id))) return "wrong tickets";
    return etnaOpen.every((id) => reply.includes(`[${id}]`)) ? "right" : "forgot";
  },
};

const UPDATE = (memory: string) =>
  "This session is ending. Rewrite your memory file for future sessions. Here it is now:\n\n" +
  `<memory>\n${memory || "(empty)"}\n</memory>\n\n` +
  "Keep what's still true. Apply corrections by replacing the old fact, never by keeping both. Add new facts and " +
  "preferences worth knowing next time. Leave out today's one-off questions and anything the tools can look up. " +
  "Reply with only the new file.";

const EPHEMERAL = { type: "ephemeral" } as const;
const STRATEGIES = ["none", "transcript", "tool", "harness"];

main(async () => {
  const { values } = parseArgs({
    options: {
      strategy: { type: "string", default: "all" },
      runs: { type: "string", default: "1" },
      verbose: { type: "boolean", default: false },
    },
  });
  const names = values.strategy === "all" ? STRATEGIES : values.strategy.split(",");
  for (const n of names) if (!STRATEGIES.includes(n)) throw new Error(`--strategy must be all, or some of: ${STRATEGIES.join(", ")}`);
  const say = (line: string) => values.verbose && console.log(line);

  const base = `You answer questions about a support desk with ${desk.tickets.length} tickets, using your tools.`;
  const deskTools = [LIST_TICKETS, COUNT_TICKETS, GET_TICKET, SEARCH_TICKETS];
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const rows: Record<string, string | number>[] = [];
  const kept: { label: string; files: { path: string; text: string }[] }[] = [];

  for (let run = 1; run <= Number(values.runs); run++) {
    for (const name of names) {
      console.log(dim(`── ${name}, run ${run}`));
      const dir = join("state", "05-memory", stamp, `${name}-${run}`);
      mkdirSync(dir, { recursive: true });
      const memory = createMemory(join(dir, "memories"));
      const memoryFile = join(dir, "memory.md");
      if (name === "harness") writeFileSync(memoryFile, "");
      const tools: Anthropic.ToolUnion[] = name === "tool" ? [...deskTools, { type: "memory_20250818", name: "memory" }] : deskTools;
      const execute = (call: Anthropic.ToolUseBlock) => (call.name === "memory" ? memory.run(call.input) : narrowExecute(desk)(call));

      let spent = 0;
      let history: Anthropic.MessageParam[] = [];
      let wednesdayPrompt = 0;
      const viewedFirst: string[] = [];
      let memoryCalls = 0;
      const replies: string[] = [];

      for (const [i, session] of SESSIONS.entries()) {
        const memoryText = name === "harness" ? readFileSync(memoryFile, "utf8") : "";
        const system =
          name === "harness" ? `${base}\n\nYour memory from earlier sessions:\n<memory>\n${memoryText || "(nothing yet)"}\n</memory>` : base;
        // Cache the system prompt and the conversation, as in b and d.
        const recorded = recording(realModel(client), newTraceFile(`memory-${name}-${session.day.toLowerCase()}`), {
          env: { kind: "desk", size: desk.tickets.length, strategy: name, session: session.day, run },
        });
        const model: Model = (r: Request) =>
          recorded({ ...r, system: [{ type: "text", text: r.system as string, cache_control: EPHEMERAL }], cache_control: EPHEMERAL });
        if (name !== "transcript") history = [];
        let firstCall = true;

        say(dim(`  ${session.day}`));
        for (const prompt of session.turns) {
          let reply = "";
          const outcome = await runAgent({
            model,
            prompt,
            history,
            system,
            tools,
            execute,
            maxTurns: 8,
            onTurn: ({ response, results }) => {
              spent += cost(response.usage, response.model) ?? 0;
              if (i === 2 && wednesdayPrompt === 0) wednesdayPrompt = promptTokens(response.usage);
              for (const call of response.content.filter((b) => b.type === "tool_use")) {
                if (firstCall) viewedFirst.push(call.name === "memory" && (call.input as { command?: string }).command === "view" ? "yes" : "no");
                firstCall = false;
                if (call.name === "memory") memoryCalls++;
                say(dim(`    ${describeCall(call)}`));
              }
              if (!results.length) reply = textOf(response);
            },
          });
          if (firstCall) viewedFirst.push("no");
          firstCall = false;
          history = outcome.messages;
          say(cyan(`    ${reply.replace(/\s+/g, " ").slice(0, 160)}`));
          if (i === 2) replies.push(reply);
        }

        if (name === "harness") {
          // The harness step: always runs, whether or not anything changed.
          const response = await model({
            model: MODEL,
            max_tokens: 16000,
            system,
            tools,
            tool_choice: { type: "none" },
            messages: [...history, { role: "user", content: UPDATE(memoryText) }],
          });
          spent += cost(response.usage, response.model) ?? 0;
          writeFileSync(memoryFile, textOf(response).trim());
        }
      }

      const files = name === "harness" ? [{ path: "memory.md", text: readFileSync(memoryFile, "utf8") }] : memory.dump();
      if (files.length) kept.push({ label: `${name}, run ${run}`, files });
      rows.push({
        strategy: name,
        run,
        contact: grade.contact(replies[0] ?? ""),
        plan: grade.plan(replies[1] ?? ""),
        brackets: grade.brackets(replies[2] ?? ""),
        ...(name === "tool" ? { "viewed memory first (Mon, Tue, Wed)": viewedFirst.join(", "), "memory calls": memoryCalls } : {}),
        "Wednesday's first prompt": wednesdayPrompt,
        "memory kept (chars)": files.reduce((n, f) => n + f.text.length, 0),
        cost: `$${spent.toFixed(4)}`,
      });
    }
  }

  console.log();
  table(rows);
  console.log(dim(`expected: contact ${CONTACT} (not ${OLD_CONTACT}), plan ${PLAN}, brackets: ${etnaOpen.map((id) => `[${id}]`).join(" ")}`));
  for (const k of kept) {
    console.log(dim(`\n── what ${k.label} kept:`));
    for (const f of k.files) console.log(`${dim(f.path)}\n${f.text.trim()}`);
  }
  console.log(dim(`\nThe memory is in state/05-memory/${stamp}/`));
});
