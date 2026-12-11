// Experiment 06: Wide `bash` (tidy vs. messy files) vs. narrow typed tools
// on `envs/desk/`'s 40-ticket support desk.
//
// Tests docs/sources.md (Vercel "We removed 80% of our agent's tools" +
// SWE-agent + mini-swe-agent) and docs/lab.md#tool-design:
//   - `narrow-tools` (control): `list_tickets`, `count_tickets`, `get_ticket`, `search_tickets`
//   - `bash-tidy`: Anthropic `bash_20250124` over tidy `./tickets/T-NNNN.md` + `./README.md`
//   - `bash-messy`: Anthropic `bash_20250124` over messy `./inbox/` + `./archive/` notes
//
// Usage:
//   ./run scripts/sweeps/compare-bash-vs-narrow.ts --runs 5 --log scripts/sweeps/runs/q-NNN-spain.log
import type Anthropic from "@anthropic-ai/sdk";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { AREAS, createDesk, type Desk, deskFiles, findIds, QUESTIONS } from "../../envs/desk/desk.ts";
import { COUNT_TICKETS, NARROW_TOOLS, narrowExecute } from "../../envs/desk/tools.ts";
import { textOf } from "../../kit/anthropic/blocks.ts";
import { client, MODEL } from "../../kit/anthropic/client.ts";
import { type Model, realModel } from "../../kit/anthropic/fakes.ts";
import { type Execute, runAgent } from "../../kit/anthropic/loop.ts";
import { cost } from "../../kit/anthropic/usage.ts";
import { createShell } from "../../kit/shell.ts";

export type BashArm = "narrow-tools" | "bash-tidy" | "bash-messy";

export const BASH_ARMS: readonly BashArm[] = ["narrow-tools", "bash-tidy", "bash-messy"];

export type DeskQuestion = {
  id: string;
  prompt: string;
  check: (answer: string, desk: Desk) => { ok: boolean; expected: string };
};

function topOpenArea(desk: Desk): { area: string; count: number } {
  const counts = new Map<string, number>();
  for (const a of AREAS) counts.set(a, 0);
  for (const t of desk.tickets) {
    if (t.status === "open") counts.set(t.area, (counts.get(t.area) ?? 0) + 1);
  }
  let best = { area: AREAS[0] as string, count: -1 };
  for (const [area, count] of counts) {
    if (count > best.count) best = { area, count };
  }
  return best;
}

export const EXPERIMENT_QUESTIONS: readonly DeskQuestion[] = [
  {
    id: "q1-bugs-top-customer",
    prompt: QUESTIONS.bugs!.prompt,
    check: QUESTIONS.bugs!.check,
  },
  {
    id: "q2-timeouts-all",
    prompt: QUESTIONS.timeouts!.prompt,
    check: QUESTIONS.timeouts!.check,
  },
  {
    id: "q3-open-area-top",
    prompt: "Which product area currently has the most open tickets, and how many open tickets does it have?",
    check: (answer, desk) => {
      const top = topOpenArea(desk);
      const lower = answer.toLowerCase();
      const ok = lower.includes(top.area) && new RegExp(`\\b${top.count}\\b`).test(answer);
      return { ok, expected: `${top.area} (${top.count})` };
    },
  },
  {
    id: "q4-acme-open-bugs",
    prompt: "List every open bug ticket ID for Acme Corp.",
    check: (answer, desk) => {
      const expectedIds = desk.tickets
        .filter((t) => t.customer === "Acme Corp" && t.status === "open" && t.kind === "bug")
        .map((t) => t.id)
        .sort();
      const found = [...new Set(findIds(answer))].sort();
      const ok = found.length === expectedIds.length && found.every((id, i) => id === expectedIds[i]);
      return { ok, expected: expectedIds.join(", ") || "(none)" };
    },
  },
];

/** Tidy, self-documenting workspace: `README.md` schema + uniform `./tickets/T-NNNN.md`. */
export function buildTidyFiles(desk: Desk): Map<string, string> {
  const files = deskFiles(desk);
  files.set(
    "README.md",
    [
      "# Support Desk Files",
      "",
      "Each ticket lives in `./tickets/T-NNNN.md` with uniform Markdown headers:",
      "- `Customer: <name>`",
      "- `Status: open | closed`",
      "- `Kind: bug | question | feature`",
      "- `Area: billing | sync | export | login`",
      "- `Opened: YYYY-MM-DD`",
      "",
      "Example queries:",
      "- `grep -l 'Status: open' tickets/*.md`",
      "- `grep -iE 'timed out|timeout|times out' tickets/*.md`",
    ].join("\n"),
  );
  return files;
}

/** Messy workspace: split across `./inbox/` and `./archive/`, inconsistent keys/synonyms, no README. */
export function buildMessyFiles(desk: Desk): Map<string, string> {
  const files = new Map<string, string>();
  const kindAlias = (k: string, idx: number) =>
    k === "bug" ? (idx % 2 === 0 ? "defect" : "BUG") : k === "question" ? "q" : "feat";

  for (let i = 0; i < desk.tickets.length; i++) {
    const t = desk.tickets[i]!;
    const dir = t.status === "open" ? "inbox" : "archive/resolved";
    const ext = i % 3 === 0 ? "txt" : "log";
    const path = `${dir}/${t.id.toLowerCase()}.${ext}`;
    if (i % 2 === 0) {
      files.set(
        path,
        [
          `[${t.id}] acct=${t.customer} | state=${t.status.toUpperCase()} | type=${kindAlias(t.kind, i)} | mod=${t.area}`,
          `date=${t.opened} :: ${t.title}`,
          t.body,
        ].join("\n"),
      );
    } else {
      files.set(
        path,
        [
          `ticket_ref: ${t.id}`,
          `org: ${t.customer}`,
          `open_flag: ${t.status === "open" ? "yes" : "no"}`,
          `category: ${kindAlias(t.kind, i)} (${t.area})`,
          `subject: ${t.title}`,
          `notes: ${t.body}`,
        ].join("\n"),
      );
    }
  }
  return files;
}

function makeArmConfig(arm: BashArm, desk: Desk): {
  tools: Anthropic.ToolUnion[];
  system: string;
  execute: Execute;
} {
  if (arm === "narrow-tools") {
    return {
      tools: [...NARROW_TOOLS, COUNT_TICKETS],
      system: `You answer questions about a support desk with ${desk.tickets.length} tickets using your tools. Be concise and include exact counts and ticket IDs.`,
      execute: narrowExecute(desk),
    };
  }
  const files = arm === "bash-tidy" ? buildTidyFiles(desk) : buildMessyFiles(desk);
  const shell = createShell(files, "/desk");
  const hint =
    arm === "bash-tidy"
      ? "The support desk files are in `./tickets/` with a schema guide in `./README.md`."
      : "The support desk files are stored somewhere under `.` in plain text/log files.";
  return {
    tools: [{ type: "bash_20250124", name: "bash" }],
    system: `You answer questions about a support desk with ${desk.tickets.length} tickets using bash. ${hint} Be concise and include exact counts and ticket IDs.`,
    execute: (call) => {
      const input = call.input as { command?: string; restart?: boolean };
      if (input.restart) {
        shell.restart();
        return "Shell restarted.";
      }
      return shell.run(input.command ?? "");
    },
  };
}

export type BashRunOutcome = {
  arm: BashArm;
  questionId: string;
  pass: boolean;
  reason: string | null;
  turns: number;
  calls: number;
  errors: number;
  cost: number;
  ms: number;
};

export async function runBashComparisonCase(opts: {
  arm: BashArm;
  question: DeskQuestion;
  desk: Desk;
  model?: Model;
  modelId?: string;
  maxTurns?: number;
}): Promise<BashRunOutcome> {
  const t0 = Date.now();
  const model = opts.model ?? realModel(client);
  const modelId = opts.modelId ?? MODEL;
  const cfg = makeArmConfig(opts.arm, opts.desk);

  let totalCost = 0;
  let calls = 0;
  let errors = 0;
  let lastAnswer = "";

  const outcome = await runAgent({
    model,
    modelId,
    prompt: opts.question.prompt,
    system: cfg.system,
    tools: cfg.tools,
    execute: cfg.execute,
    maxTurns: opts.maxTurns ?? 15,
    onTurn: (turn) => {
      totalCost += cost(turn.response.usage, modelId) ?? 0;
      calls += turn.results.length;
      errors += turn.results.filter((r) => r.is_error).length;
      const txt = textOf(turn.response);
      if (txt) lastAnswer = txt;
    },
  });

  const graded = opts.question.check(lastAnswer, opts.desk);
  return {
    arm: opts.arm,
    questionId: opts.question.id,
    pass: graded.ok,
    reason: graded.ok ? null : `expected ${graded.expected}`,
    turns: outcome.turns,
    calls,
    errors,
    cost: totalCost,
    ms: Date.now() - t0,
  };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      runs: { type: "string", default: "5" },
      arms: { type: "string", default: BASH_ARMS.join(",") },
      tickets: { type: "string", default: "40" },
      "max-usd": { type: "string", default: "2.0" },
      log: { type: "string" },
    },
  });

  const runs = Math.max(1, Number.parseInt(values.runs, 10));
  const arms = values.arms.split(",").map((s) => s.trim() as BashArm);
  const desk = createDesk(Number.parseInt(values.tickets, 10));
  const maxUsd = Number(values["max-usd"]);
  const logPath = values.log ? resolve(values.log) : null;
  const today = new Date().toISOString().slice(0, 10);

  if (logPath) {
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(
      logPath,
      `# experiment 06 bash-vs-narrow · date=${today} · model=${MODEL} · tickets=${desk.tickets.length} · ${arms.length}x${EXPERIMENT_QUESTIONS.length}x${runs}\n`,
    );
  }
  const emit = (line: string) => {
    console.log(line);
    if (logPath) appendFileSync(logPath, `${line}\n`);
  };

  emit(`# experiment 06 bash-vs-narrow · date=${today} · model=${MODEL} · tickets=${desk.tickets.length} · ${arms.length}x${EXPERIMENT_QUESTIONS.length}x${runs}`);

  let spentUsd = 0;
  let totalRuns = 0;

  outer: for (let r = 1; r <= runs; r++) {
    for (const q of EXPERIMENT_QUESTIONS) {
      for (const arm of arms) {
        if (spentUsd >= maxUsd) {
          emit(`# budget cap reached ($${spentUsd.toFixed(4)} >= $${maxUsd.toFixed(2)}); stopping early`);
          break outer;
        }
        const out = await runBashComparisonCase({ arm, question: q, desk });
        spentUsd += out.cost;
        totalRuns += 1;
        emit(
          `RIOJA_ROW ${JSON.stringify({
            batch: r,
            arm,
            scenario: q.id,
            pass: out.pass,
            ...(out.reason ? { reason: out.reason } : {}),
            denials: 0,
            errors: out.errors,
            api_usd: Number(out.cost.toFixed(6)),
            wall_s: Number((out.ms / 1000).toFixed(2)),
          })}`,
        );
      }
    }
  }

  emit(`# total_cost=$${spentUsd.toFixed(4)} runs=${totalRuns}`);
  emit(`RIOJA_SPENT_USD=${spentUsd.toFixed(4)}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
