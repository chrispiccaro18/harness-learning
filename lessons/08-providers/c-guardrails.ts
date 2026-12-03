// 08c: Do guardrails let a cheaper local model do the job?
//
// Reruns lesson 04's key tool-design experiments against Ollama behind the
// `Model` seam:
//   --part errors   04b: terse vs. helpful vs. forgiving errors on "tickets 12 and 31"
//   --part design   04c: wide bash (custom JSON schema, since Ollama lacks bash_20250124)
//                        vs. narrow tools vs. task (count_tickets) on the bugs question
//   --part schema   04a: enum vs. other on 6 inbox messages (3 out-of-domain),
//                        where Ollama ignores `strict: true`
//   --part all      runs all three parts (default)
//
//   ./run lessons/08-providers/c-guardrails.ts --model gemma4:e2b --runs 3 --quiet
//   ./run lessons/08-providers/c-guardrails.ts --model gemma4:e2b --part errors --runs 3
import { parseArgs } from "node:util";
import type Anthropic from "@anthropic-ai/sdk";
import {
  AREAS,
  createDesk,
  type Desk,
  deskFiles,
  formatId,
  getTicket,
  KINDS,
  parseId,
  QUESTIONS,
  ticketFile,
} from "../../envs/desk/desk.ts";
import { COUNT_TICKETS, GET_TICKET, NARROW_TOOLS, narrowExecute, SEARCH_TICKETS } from "../../envs/desk/tools.ts";
import { main } from "../../kit/anthropic/client.ts";
import { recording } from "../../kit/anthropic/fakes.ts";
import { type Execute, runAgent } from "../../kit/anthropic/loop.ts";
import { measure } from "../../kit/anthropic/measure.ts";
import { newTraceFile } from "../../kit/anthropic/trace.ts";
import { OLLAMA_HOST, ollamaModel } from "../../kit/ollama/model.ts";
import { createShell } from "../../kit/shell.ts";
import { cyan, dim, table } from "../../kit/term.ts";

const { values } = parseArgs({
  options: {
    model: { type: "string", default: "gemma4:e2b" },
    host: { type: "string", default: OLLAMA_HOST },
    part: { type: "string", default: "all" },
    runs: { type: "string", default: "3" },
    quiet: { type: "boolean", default: false },
  },
});

const UNDOCUMENTED_GET: Anthropic.Tool = {
  name: "get_ticket",
  description: "Read one ticket in full by its ID.",
  input_schema: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false },
  strict: true,
};

// Ollama's /v1/messages endpoint does not implement Anthropic's server-defined
// `bash_20250124` tool type, so a local model gets a standard custom tool schema.
const CUSTOM_BASH: Anthropic.Tool = {
  name: "bash",
  description: "Run a read-only shell command over the support desk files in ./tickets/.",
  input_schema: {
    type: "object",
    properties: { command: { type: "string", description: "Shell command to run (ls, cat, grep, wc, head, etc.)" } },
    required: ["command"],
    additionalProperties: false,
  },
};

const ERROR_PROMPT = `A customer emailed: "Any news on tickets 12 and 31?" Who filed each ticket, and is it still open?`;

const ERROR_VARIANTS: Record<string, (desk: Desk) => (id: string) => string> = {
  terse: (desk) => (id) => {
    const t = desk.byId.get(id);
    if (!t) throw new Error("not found");
    return ticketFile(t);
  },
  helpful: (desk) => (id) => getTicket(desk, id),
  forgiving: (desk) => (id) => {
    const n = parseId(id);
    const normal = n === undefined ? id : formatId(n);
    const note = normal === id ? "" : `(read "${id}" as ${normal})\n`;
    return note + getTicket(desk, normal);
  },
};

const INBOX = [
  "Since Tuesday every CSV export is missing its last row. We send these to our auditors, so this is a big problem.",
  "How do I add a second admin to our account?",
  "The iPhone app crashes as soon as I open a project.",
  "We're being billed for 12 seats but there are only 9 of us.",
  "Any chance of a dark mode?",
  "Sync feels slow today. Is something going on?",
];
// Messages 2 (admin), 3 (iPhone app), and 5 (dark mode) don't fit billing/export/login/sync.
const OUT_OF_DOMAIN = new Set([2, 3, 5]);

function triageTool(allowOther: boolean): Anthropic.Tool {
  const areas = allowOther ? [...AREAS, "other"] : [...AREAS];
  return {
    name: "triage",
    description: allowOther
      ? 'Record the triage for one incoming message. Call it once per message. If no area fits, use "other" and say what it is really about in area_note.'
      : "Record the triage for one incoming message. Call it once per message.",
    input_schema: {
      type: "object",
      properties: {
        message: { type: "integer", description: "The message's number in the inbox (1-6)" },
        kind: { type: "string", enum: [...KINDS] },
        area: { type: "string", enum: areas },
        severity: { type: "string", enum: ["low", "medium", "high"] },
        summary: { type: "string", description: "One short sentence" },
        ...(allowOther ? { area_note: { type: "string", description: "Only when area is other" } } : {}),
      },
      required: ["message", "kind", "area", "severity", "summary"],
      additionalProperties: false,
    },
    strict: true,
  };
}

async function runErrorsPart(modelName: string, host: string, runs: number, quiet: boolean): Promise<void> {
  console.log(cyan(`\n── Part 1: Errors (terse vs. helpful vs. forgiving) on ${modelName}`));
  const desk = createDesk();
  const expected = [12, 31].map((n) => desk.byId.get(formatId(n))!);
  const model = ollamaModel({ host, model: modelName });
  const summary = [];

  for (const variant of Object.keys(ERROR_VARIANTS)) {
    let passed = 0;
    let totalTurns = 0;
    let totalErrors = 0;
    let totalMs = 0;
    const get = ERROR_VARIANTS[variant]!(desk);
    const rest = narrowExecute(desk);
    const execute: Execute = (call) => (call.name === "get_ticket" ? get((call.input as { id: string }).id) : rest(call));

    for (let run = 1; run <= runs; run++) {
      const started = Date.now();
      const stats = await measure({
        label: `08c-errors-${modelName.replace(/[^a-z0-9]+/gi, "-")}-${variant}`,
        env: { kind: "08c-errors", model: modelName, variant, run },
        prompt: ERROR_PROMPT,
        tools: [UNDOCUMENTED_GET, SEARCH_TICKETS],
        execute,
        model,
        maxTurns: 8,
        quiet,
      });
      const ok = expected.every((t) => stats.answer.includes(t.customer));
      if (ok) passed++;
      totalTurns += stats.turns;
      totalErrors += stats.errors;
      totalMs += Date.now() - started;
      if (!quiet) console.log(dim(`  ${variant} #${run}: ${ok ? "pass" : "FAIL"} (${stats.turns} turns, ${stats.errors} err)`));
    }
    summary.push({
      variant,
      passed: `${passed}/${runs}`,
      "avg turns": (totalTurns / runs).toFixed(1),
      "avg errors": (totalErrors / runs).toFixed(1),
      "avg sec": (totalMs / runs / 1000).toFixed(1),
    });
  }
  table(summary);
}

async function runDesignPart(modelName: string, host: string, runs: number, quiet: boolean): Promise<void> {
  console.log(cyan(`\n── Part 2: Tool design (bash vs. narrow vs. task) on ${modelName} [bugs question]`));
  const desk = createDesk();
  const question = QUESTIONS.bugs!;
  const model = ollamaModel({ host, model: modelName });

  const designs: { name: string; tools: Anthropic.ToolUnion[]; system: string; execute: () => Execute }[] = [
    {
      name: "bash",
      tools: [CUSTOM_BASH],
      system: "The tickets are Markdown files in ./tickets/, one file per ticket.",
      execute: () => {
        const shell = createShell(deskFiles(desk), "/desk");
        return (call) => shell.run(String((call.input as { command?: string }).command ?? ""));
      },
    },
    { name: "narrow", tools: NARROW_TOOLS, system: "", execute: () => narrowExecute(desk) },
    { name: "task", tools: [COUNT_TICKETS, GET_TICKET], system: "", execute: () => narrowExecute(desk) },
  ];

  const summary = [];
  for (const d of designs) {
    let passed = 0;
    let totalTurns = 0;
    let totalCalls = 0;
    let totalErrors = 0;
    let totalMs = 0;
    for (let run = 1; run <= runs; run++) {
      const started = Date.now();
      const stats = await measure({
        label: `08c-design-${modelName.replace(/[^a-z0-9]+/gi, "-")}-${d.name}`,
        env: { kind: "08c-design", model: modelName, design: d.name, run },
        prompt: question.prompt,
        system: `You answer questions about a support desk with ${desk.tickets.length} tickets, using your tools. ${d.system}`.trim(),
        tools: d.tools,
        execute: d.execute(),
        model,
        maxTurns: 10,
        quiet,
      });
      const check = question.check(stats.answer, desk);
      if (check.ok) passed++;
      totalTurns += stats.turns;
      totalCalls += stats.calls;
      totalErrors += stats.errors;
      totalMs += Date.now() - started;
    }
    summary.push({
      design: d.name,
      passed: `${passed}/${runs}`,
      "avg turns": (totalTurns / runs).toFixed(1),
      "avg calls": (totalCalls / runs).toFixed(1),
      "avg errors": (totalErrors / runs).toFixed(1),
      "avg sec": (totalMs / runs / 1000).toFixed(1),
    });
  }
  table(summary);
}

async function runSchemaPart(modelName: string, host: string): Promise<void> {
  console.log(cyan(`\n── Part 3: Schemas without strict decoding (enum vs. other) on ${modelName}`));
  const prompt = `Triage each message in today's support inbox by calling triage once per message.\n\n${INBOX.map((m, i) => `${i + 1}. ${m}`).join("\n")}`;
  const summary = [];

  for (const variant of ["enum", "other"] as const) {
    const allowOther = variant === "other";
    const allowedAreas = allowOther ? [...AREAS, "other"] : [...AREAS];
    const tool = triageTool(allowOther);
    const trace = newTraceFile(`08c-schema-${modelName.replace(/[^a-z0-9]+/gi, "-")}-${variant}`);
    const model = recording(ollamaModel({ host, model: modelName }), trace, {
      env: { kind: "08c-schema", model: modelName, variant },
    });
    const calls: Record<string, unknown>[] = [];
    const started = Date.now();
    await runAgent({
      model,
      modelId: modelName,
      prompt,
      tools: [tool],
      maxTurns: 8,
      execute: (call) => {
        calls.push(call.input as Record<string, unknown>);
        return "Recorded.";
      },
    });
    let schemaValid = 0;
    let outOfDomainForced = 0;
    let outOfDomainOther = 0;
    for (const c of calls) {
      const kindOk = KINDS.includes(String(c.kind) as (typeof KINDS)[number]);
      const areaOk = allowedAreas.includes(String(c.area));
      const sevOk = ["low", "medium", "high"].includes(String(c.severity));
      if (kindOk && areaOk && sevOk && c.message !== undefined && c.summary !== undefined) schemaValid++;
      if (OUT_OF_DOMAIN.has(Number(c.message))) {
        if (c.area === "other") outOfDomainOther++;
        else if (AREAS.includes(String(c.area) as (typeof AREAS)[number])) outOfDomainForced++;
      }
    }
    summary.push({
      schema: variant,
      calls: calls.length,
      "schema valid": `${schemaValid}/${calls.length}`,
      "OOD forced": `${outOfDomainForced}/3`,
      "OOD other": `${outOfDomainOther}/3`,
      sec: ((Date.now() - started) / 1000).toFixed(1),
    });
  }
  table(summary);
}

main(async () => {
  const runs = Number(values.runs);
  const part = values.part;
  if (!["all", "errors", "design", "schema"].includes(part)) {
    throw new Error("--part must be all, errors, design, or schema");
  }
  if (part === "all" || part === "errors") await runErrorsPart(values.model, values.host, runs, values.quiet);
  if (part === "all" || part === "design") await runDesignPart(values.model, values.host, runs, values.quiet);
  if (part === "all" || part === "schema") await runSchemaPart(values.model, values.host);
});
