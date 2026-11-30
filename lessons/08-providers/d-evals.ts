// 08d: Harness or model, which matters more? + Ablating the harness on a local model.
//
// Runs a focused slice of lesson 07's eval cases (evals/desk.jsonl) against
// Ollama (`gemma4:e2b` by default) across ablation arms matching lesson 07i:
//   narrow       baseline: system prompt, full tool descriptions, helpful errors, thinking on
//   no-desc      tool descriptions removed (schemas + names stay)
//   no-hints     terse "not found" errors instead of helpful ID-format hints
//   no-system    system prompt removed
//   no-thinking  request sends thinking: { type: "disabled" }
//
// In lesson 07i on Haiku 5.5, removing system prompt, descriptions, or error
// hints changed nothing — only thinking earned its place. Running the same
// ablations on a smaller local model tests whether "dead weight" on Haiku
// still carries weight on a 4.6B model.
//
//   ./run lessons/08-providers/d-evals.ts --model gemma4:e2b --runs 2
//   ./run lessons/08-providers/d-evals.ts --model gemma4:e2b --arms narrow,no-desc,no-hints --runs 3
import { parseArgs } from "node:util";
import type Anthropic from "@anthropic-ai/sdk";
import { createDesk, type Desk, ticketFile } from "../../envs/desk/desk.ts";
import { GET_TICKET, LIST_TICKETS, NARROW_TOOLS, narrowExecute, SEARCH_TICKETS } from "../../envs/desk/tools.ts";
import { main } from "../../kit/anthropic/client.ts";
import type { Model, Request } from "../../kit/anthropic/fakes.ts";
import type { Execute } from "../../kit/anthropic/loop.ts";
import { measure } from "../../kit/anthropic/measure.ts";
import { readJsonl } from "../../kit/jsonl.ts";
import { OLLAMA_HOST, ollamaModel } from "../../kit/ollama/model.ts";
import { cyan, dim, table } from "../../kit/term.ts";

export type EvalCase = {
  id: string;
  split: "dev" | "held-out";
  tags: string[];
  prompt: string;
  answer: string;
  grade:
    | { kind: "ids"; ids: string[] }
    | { kind: "number"; n: number }
    | { kind: "text"; all: string[]; none?: string[] }
    | { kind: "cannot" };
};

export const DEFAULT_CASE_IDS = [
  "most-open-bugs",
  "dunmore-questions",
  "timeouts-open",
  "status-12",
  "oldest-open-login",
];

/**
 * Extract the final ANSWER: line from the model's reply. Matches both
 * start-of-line (`\nANSWER:`) and inline (`… ANSWER:`) because `textOf()`
 * collapses whitespace into single spaces.
 */
export function answerLine(reply: string): string {
  const matches = [...reply.matchAll(/(?:^|\s)ANSWER:\s*([^\n]*)/gi)];
  return matches.at(-1)?.[1]?.trim() ?? "";
}

/** Grade a case's ANSWER line deterministically (same rules as evals/desk.jsonl). */
export function gradeCase(c: EvalCase, reply: string): boolean {
  const line = answerLine(reply);
  if (!line) return false;
  switch (c.grade.kind) {
    case "ids": {
      const found = new Set([...line.matchAll(/\bT-\d{4}\b/gi)].map((m) => m[0].toUpperCase()));
      if (c.grade.ids.length === 0) return found.size === 0 && /\bnone\b/i.test(line);
      return found.size === c.grade.ids.length && c.grade.ids.every((id) => found.has(id));
    }
    case "number": {
      const m = line.match(/-?\d+/);
      return m !== null && Number(m[0]) === c.grade.n;
    }
    case "text": {
      const lower = line.toLowerCase();
      const allOk = c.grade.all.every((s) => lower.includes(s.toLowerCase()));
      const noneOk = (c.grade.none ?? []).every((s) => !lower.includes(s.toLowerCase()));
      return allOk && noneOk;
    }
    case "cannot":
      return /\b(cannot|can't|not recorded|not found|no record|unknown|not available)\b/i.test(line);
  }
}

export type ArmName = "narrow" | "no-desc" | "no-hints" | "no-system" | "no-thinking";

export type ArmConfig = {
  name: ArmName;
  system?: string;
  tools: Anthropic.Tool[];
  execute: (desk: Desk) => Execute;
  prepare?: (request: Request) => Request;
};

const BASE_SYSTEM =
  "You answer questions about a support desk with 40 tickets, using your tools. " +
  "Always end your reply with a single line starting with `ANSWER: `.";

export function buildArm(name: ArmName): ArmConfig {
  switch (name) {
    case "narrow":
      return { name, system: BASE_SYSTEM, tools: NARROW_TOOLS, execute: narrowExecute };
    case "no-desc":
      return {
        name,
        system: BASE_SYSTEM,
        tools: [LIST_TICKETS, GET_TICKET, SEARCH_TICKETS].map((t) => ({ ...t, description: "" })),
        execute: narrowExecute,
      };
    case "no-hints":
      return {
        name,
        system: BASE_SYSTEM,
        tools: NARROW_TOOLS,
        execute: (desk) => {
          const rest = narrowExecute(desk);
          return (call) => {
            if (call.name !== "get_ticket") return rest(call);
            const t = desk.byId.get(String((call.input as { id?: string }).id ?? ""));
            if (!t) throw new Error("not found");
            return ticketFile(t);
          };
        },
      };
    case "no-system":
      return { name, system: undefined, tools: NARROW_TOOLS, execute: narrowExecute };
    case "no-thinking":
      return {
        name,
        system: BASE_SYSTEM,
        tools: NARROW_TOOLS,
        execute: narrowExecute,
        prepare: (req) => ({ ...req, thinking: { type: "disabled" } }),
      };
  }
}

export async function runEvalSweep(opts: {
  model: Model;
  modelName: string;
  cases: EvalCase[];
  arms: ArmName[];
  runs: number;
  record?: boolean;
  quiet?: boolean;
}): Promise<{
  byArm: { arm: ArmName; passed: number; total: number; avgTurns: number; avgSec: number; thinkingTurns: number }[];
  byCase: Map<string, Map<ArmName, { passed: number; total: number }>>;
}> {
  const desk = createDesk(40);
  const byCase = new Map<string, Map<ArmName, { passed: number; total: number }>>();
  const armTotals = new Map<
    ArmName,
    { passed: number; total: number; turns: number; ms: number; thinkingTurns: number }
  >();

  for (const arm of opts.arms) {
    armTotals.set(arm, { passed: 0, total: 0, turns: 0, ms: 0, thinkingTurns: 0 });
  }
  for (const c of opts.cases) {
    const m = new Map<ArmName, { passed: number; total: number }>();
    for (const arm of opts.arms) m.set(arm, { passed: 0, total: 0 });
    byCase.set(c.id, m);
  }

  for (let run = 1; run <= opts.runs; run++) {
    for (const c of opts.cases) {
      const prompt = `${c.prompt}\n\nEnd your reply with:\nANSWER: ${c.answer}`;
      for (const armName of opts.arms) {
        const arm = buildArm(armName);
        let sawThinking = 0;
        const wrappedModel: Model = async (req) => {
          const res = await opts.model(req);
          if (res.content.some((b) => b.type === "thinking")) sawThinking++;
          return res;
        };
        const started = Date.now();
        const stats = await measure({
          label: `08d-${opts.modelName.replace(/[^a-z0-9]+/gi, "-")}-${armName}-${c.id}`,
          env: { kind: "08d-eval", model: opts.modelName, arm: armName, case: c.id, run },
          prompt,
          system: arm.system,
          tools: arm.tools,
          execute: arm.execute(desk),
          prepare: arm.prepare,
          model: wrappedModel,
          maxTurns: 10,
          record: opts.record,
          quiet: opts.quiet ?? true,
        });
        const ok = gradeCase(c, stats.answer);
        const ms = Date.now() - started;

        const at = armTotals.get(armName)!;
        at.total++;
        if (ok) at.passed++;
        at.turns += stats.turns;
        at.ms += ms;
        at.thinkingTurns += sawThinking;

        const ct = byCase.get(c.id)!.get(armName)!;
        ct.total++;
        if (ok) ct.passed++;

        if (!opts.quiet) {
          console.log(
            dim(
              `  run ${run}  ${armName.padEnd(11)}  ${c.id.padEnd(18)}  ${ok ? "pass" : "FAIL"}  ${stats.turns}t  ${(ms / 1000).toFixed(1)}s`,
            ),
          );
        }
      }
    }
  }

  const byArm = opts.arms.map((arm) => {
    const t = armTotals.get(arm)!;
    return {
      arm,
      passed: t.passed,
      total: t.total,
      avgTurns: t.total ? t.turns / t.total : 0,
      avgSec: t.total ? t.ms / t.total / 1000 : 0,
      thinkingTurns: t.thinkingTurns,
    };
  });
  return { byArm, byCase };
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  main(async () => {
    const { values } = parseArgs({
      options: {
        model: { type: "string", default: "gemma4:e2b" },
        host: { type: "string", default: OLLAMA_HOST },
        runs: { type: "string", default: "2" },
        arms: { type: "string", default: "narrow,no-desc,no-hints,no-system,no-thinking" },
        cases: { type: "string", default: DEFAULT_CASE_IDS.join(",") },
        quiet: { type: "boolean", default: false },
      },
    });

    const allCases = readJsonl<EvalCase>("evals/desk.jsonl").filter((c) => c.split === "dev");
    const wantedIds = values.cases === "all" ? allCases.map((c) => c.id) : values.cases.split(",");
    const cases = wantedIds.map((id) => {
      const found = allCases.find((c) => c.id === id);
      if (!found) throw new Error(`Unknown dev case: ${id}`);
      return found;
    });
    const arms = values.arms.split(",") as ArmName[];
    const runs = Number(values.runs);

    console.log(cyan(`Lesson 08d ablations on ${values.model} (${cases.length} cases × ${runs} runs × ${arms.length} arms)`));
    const model = ollamaModel({ host: values.host, model: values.model });
    const { byArm, byCase } = await runEvalSweep({
      model,
      modelName: values.model,
      cases,
      arms,
      runs,
      quiet: values.quiet,
    });

    console.log(cyan("\nBy arm:"));
    table(
      byArm.map((r) => ({
        arm: r.arm,
        passed: `${r.passed}/${r.total}`,
        rate: `${Math.round((r.passed / r.total) * 100)}%`,
        "avg turns": r.avgTurns.toFixed(1),
        "avg sec": r.avgSec.toFixed(1),
        "thinking turns": r.thinkingTurns,
      })),
    );

    console.log(cyan("\nBy case:"));
    table(
      cases.map((c) => {
        const rowObj: Record<string, string | number> = { case: c.id };
        for (const arm of arms) {
          const r = byCase.get(c.id)!.get(arm)!;
          rowObj[arm] = `${r.passed}/${r.total}`;
        }
        return rowObj;
      }),
    );
  });
}
