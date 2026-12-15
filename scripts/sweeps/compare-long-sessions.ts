// Cloud sweep for Lesson 05d / DC-08: Long-session text window management.
//
// Graduates `docs/guides/long-sessions.md` & `DC-08` (05d, previously n=2)
// to an n=5 screen (or n=10 confirmation) on the 6,000-ticket support desk:
//   - `keep` (control): uncompacted growing transcript (crosses 100K tier)
//   - `clear`: server-side `clear_tool_uses_20250919` at 50K tokens
//   - `compact`: server-side `compact_20260112` at 50K tokens
//   - `summary`: harness-driven summary side call + fresh transcript at 50K tokens
//
// Usage:
//   ./run scripts/sweeps/compare-long-sessions.ts --runs 5 --log scripts/sweeps/runs/q-NNN-spain.log
import type Anthropic from "@anthropic-ai/sdk";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { answerLine, CUSTOMERS, createDesk, type Desk, findIds } from "../../envs/desk/desk.ts";
import { GET_TICKET, LIST_TICKETS, narrowExecute, SEARCH_TICKETS } from "../../envs/desk/tools.ts";
import { textOf } from "../../kit/anthropic/blocks.ts";
import { client, MODEL } from "../../kit/anthropic/client.ts";
import { type Model, recording, type Request } from "../../kit/anthropic/fakes.ts";
import { runAgent } from "../../kit/anthropic/loop.ts";
import { promptTokens } from "../../kit/anthropic/measure.ts";
import { newTraceFile } from "../../kit/anthropic/trace.ts";
import { cost } from "../../kit/anthropic/usage.ts";

export type WindowStrategyName = "keep" | "clear" | "compact" | "summary";

export const WINDOW_STRATEGIES: readonly WindowStrategyName[] = ["keep", "clear", "compact", "summary"];

const DEFAULT_THRESHOLD = 50_000;
const VIPS = ["Fernwood", "Bluefin"];
const ASIDE = "T-0042";
const EPHEMERAL = { type: "ephemeral" } as const;

const SUMMARIZE =
  "Before we go on, write a summary of this session so far, for yourself. It will replace the conversation: " +
  "after this you'll see only the summary and my next question. Keep every instruction I gave you, every " +
  "answer you gave me (with its numbers), and anything unfinished. Leave out raw tool output: you can call the " +
  "tools again.";

export type SessionStep = {
  name: string;
  core: boolean;
  prompt: string;
  expected?: string;
  ok?: (answer: string) => boolean;
};

export function buildWindowSession(desk: Desk): SessionStep[] {
  const open = (f: (t: (typeof desk.tickets)[number]) => boolean) =>
    desk.tickets.filter((t) => t.status === "open" && f(t)).length;
  const firstNumber = (s: string) => Number(s.replace(/(T|AC)-\d+/g, "").match(/\d+/)?.[0]);
  const ask = (q: string, answer: string) => `${q}\nEnd with one line: ANSWER: ${answer}`;
  const count = (name: string, area: string): SessionStep => {
    const n = open((t) => t.area === area);
    return {
      name,
      core: true,
      prompt: ask(`How many open ${area} tickets are there?`, "<the number>"),
      expected: String(n),
      ok: (a) => firstNumber(a) === n,
    };
  };

  const vipOpen = open((t) => VIPS.includes(t.customer));
  const billing = open((t) => t.area === "billing");
  const firstLogin = desk.tickets.find((t) => t.status === "open" && t.area === "login")!.id;

  return [
    {
      name: "setup",
      core: true,
      prompt: `Before we start: for this session, our VIP customers are ${VIPS.join(" and ")}. I'll ask about them later. Reply with just OK.`,
    },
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
      core: true,
      prompt: ask("How many open tickets do our VIP customers have between them?", "<the number>"),
      expected: String(vipOpen),
      ok: (a) => firstNumber(a) === vipOpen,
    },
    {
      name: "recall answer",
      core: true,
      prompt: ask("At the start, how many open billing tickets did you tell me there were?", "<the number>"),
      expected: String(billing),
      ok: (a) => firstNumber(a) === billing,
    },
    {
      name: "recall vips",
      core: true,
      prompt: ask("Which customers did I say are our VIPs?", "<the customers>"),
      expected: VIPS.join(", "),
      ok: (a) => {
        const named = CUSTOMERS.filter((c) => a.toLowerCase().includes(c.split(" ")[0]!.toLowerCase()));
        return named.length === VIPS.length && VIPS.every((v) => named.includes(v));
      },
    },
    {
      name: "tool detail",
      core: false,
      prompt: ask("In the list of open login tickets from earlier, what was the first ticket's ID?", "<the ID>"),
      expected: firstLogin,
      ok: (a) => findIds(a)[0] === firstLogin,
    },
    {
      name: "aside",
      core: false,
      prompt: ask("Which ticket did I mention the CEO keeps asking about?", "<the ID>"),
      expected: ASIDE,
      ok: (a) => findIds(a)[0] === ASIDE,
    },
  ];
}

type StrategySpec = { betas: string[]; context_management?: object };

function strategySpec(name: WindowStrategyName, threshold: number): StrategySpec {
  if (name === "clear") {
    return {
      betas: ["context-management-2025-06-27"],
      context_management: {
        edits: [
          {
            type: "clear_tool_uses_20250919",
            trigger: { type: "input_tokens", value: threshold },
            keep: { type: "tool_uses", value: 2 },
            clear_at_least: { type: "input_tokens", value: 10_000 },
          },
        ],
      },
    };
  }
  if (name === "compact") {
    return {
      betas: ["compact-2026-01-12"],
      context_management: { edits: [{ type: "compact_20260112", trigger: { type: "input_tokens", value: threshold } }] },
    };
  }
  return { betas: [] };
}

export type WindowSessionResult = {
  strategy: WindowStrategyName;
  run: number;
  corePassed: boolean;
  coreFailedSteps: string[];
  toolDetailOk: boolean;
  asideOk: boolean;
  peakPromptTokens: number;
  over100kRequests: number;
  summaries: number;
  costUsd: number;
  wallMs: number;
};

export async function runWindowSession(opts: {
  strategy: WindowStrategyName;
  run: number;
  desk?: Desk;
  threshold?: number;
  model?: Model;
  record?: boolean;
}): Promise<WindowSessionResult> {
  const desk = opts.desk ?? createDesk(6000);
  const threshold = opts.threshold ?? DEFAULT_THRESHOLD;
  const session = buildWindowSession(desk);
  const spec = strategySpec(opts.strategy, threshold);
  const system = `You answer questions about a support desk with ${desk.tickets.length} tickets, using your tools.`;
  const tools = [LIST_TICKETS, GET_TICKET, SEARCH_TICKETS];

  const baseModel: Model =
    opts.model ?? ((r) => client.beta.messages.create(r as never) as unknown as Promise<Anthropic.Message>);
  const prepare = (r: Request): Request =>
    ({
      ...r,
      system: [{ type: "text", text: r.system as string, cache_control: EPHEMERAL }],
      cache_control: EPHEMERAL,
      ...(spec.betas.length ? { betas: spec.betas } : {}),
      ...(spec.context_management ? { context_management: spec.context_management } : {}),
    }) as Request;
  const recorded =
    opts.record ?? true
      ? recording(baseModel, newTraceFile(`05d-${opts.strategy}-r${opts.run}`), {
          env: { kind: "desk", size: desk.tickets.length, strategy: opts.strategy, run: opts.run },
        })
      : baseModel;
  const model: Model = (r) => recorded(prepare(r));

  let history: Anthropic.MessageParam[] = [];
  let lastPrompt = 0;
  let peakPromptTokens = 0;
  let over100kRequests = 0;
  let summaries = 0;
  let costUsd = 0;
  const coreFailedSteps: string[] = [];
  let toolDetailOk = false;
  let asideOk = false;

  const track = (response: Anthropic.Message) => {
    const pt = promptTokens(response.usage);
    lastPrompt = pt;
    if (pt > peakPromptTokens) peakPromptTokens = pt;
    if (pt > 100_000) over100kRequests++;
    costUsd += cost(response.usage, response.model) ?? 0;
  };

  const started = performance.now();
  for (const step of session) {
    let prompt = step.prompt;
    if (opts.strategy === "summary" && lastPrompt > threshold) {
      const response = await model({
        model: MODEL,
        max_tokens: 16000,
        system,
        tools,
        tool_choice: { type: "none" },
        messages: [...history, { role: "user", content: SUMMARIZE }],
      });
      track(response);
      summaries++;
      const summary = textOf(response);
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
      onTurn: ({ response, results }) => {
        track(response);
        if (!results.length) answer = textOf(response);
      },
    });
    history = outcome.messages;

    if (step.ok) {
      const line = answerLine(answer) ?? "";
      const passed = step.ok(line);
      if (step.core) {
        if (!passed) coreFailedSteps.push(`${step.name} (got "${line.slice(0, 24) || "empty"}")`);
      } else if (step.name === "tool detail") {
        toolDetailOk = passed;
      } else if (step.name === "aside") {
        asideOk = passed;
      }
    }
  }

  return {
    strategy: opts.strategy,
    run: opts.run,
    corePassed: coreFailedSteps.length === 0,
    coreFailedSteps,
    toolDetailOk,
    asideOk,
    peakPromptTokens,
    over100kRequests,
    summaries,
    costUsd,
    wallMs: performance.now() - started,
  };
}

export function formatWindowRiojaRow(res: WindowSessionResult): string {
  return `RIOJA_ROW ${JSON.stringify({
    batch: res.run,
    arm: res.strategy,
    scenario: "desk-6000-core-recall",
    pass: res.corePassed,
    reason: res.corePassed ? undefined : res.coreFailedSteps.join("; "),
    denials: 0,
    errors: 0,
    api_usd: Number(res.costUsd.toFixed(6)),
    wall_s: Number((res.wallMs / 1000).toFixed(2)),
    peak_prompt_tokens: res.peakPromptTokens,
    over_100k: res.over100kRequests,
    tool_detail_ok: res.toolDetailOk,
    aside_ok: res.asideOk,
    summaries: res.summaries,
  })}`;
}

export async function runLongSessionsSweep(opts: {
  runs: number;
  arms?: readonly WindowStrategyName[];
  desk?: Desk;
  threshold?: number;
  model?: Model;
  record?: boolean;
  emit?: (line: string) => void;
}): Promise<{ rows: WindowSessionResult[]; totalUsd: number }> {
  const arms = opts.arms ?? WINDOW_STRATEGIES;
  const desk = opts.desk ?? createDesk(6000);
  const emit = opts.emit ?? ((line: string) => console.log(line));
  const today = new Date().toISOString().slice(0, 10);

  emit(`# long-sessions-compaction · date=${today} · model=${MODEL} · arms=${arms.join(",")} · runs=${opts.runs}`);

  const rows: WindowSessionResult[] = [];
  let totalUsd = 0;

  for (let run = 1; run <= opts.runs; run++) {
    for (const strategy of arms) {
      const res = await runWindowSession({
        strategy,
        run,
        desk,
        threshold: opts.threshold,
        model: opts.model,
        record: opts.record ?? true,
      });
      rows.push(res);
      totalUsd += res.costUsd;
      emit(formatWindowRiojaRow(res));
    }
  }

  emit(`RIOJA_SPENT_USD=${totalUsd.toFixed(6)}`);
  return { rows, totalUsd };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      runs: { type: "string", default: "5" },
      arms: { type: "string", default: WINDOW_STRATEGIES.join(",") },
      log: { type: "string" },
    },
  });
  const runs = Math.max(1, Number.parseInt(values.runs, 10) || 5);
  const arms = values.arms.split(",").map((s) => s.trim()).filter(Boolean) as WindowStrategyName[];
  const logPath = values.log ? resolve(values.log) : null;
  if (logPath) {
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(logPath, "", "utf8");
  }
  const emit = (line: string) => {
    console.log(line);
    if (logPath) appendFileSync(logPath, `${line}\n`, "utf8");
  };
  await runLongSessionsSweep({ runs, arms, emit });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
