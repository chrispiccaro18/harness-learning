// Part 2 bounded live code-mode error-recovery and slow_eval_seconds runner for 11b.
import type Anthropic from "@anthropic-ai/sdk";
import { isToolUse } from "../../kit/anthropic/blocks.ts";
import { client, MODEL } from "../../kit/anthropic/client.ts";
import { type Model, realModel, recording } from "../../kit/anthropic/fakes.ts";
import { newTraceFile } from "../../kit/anthropic/trace.ts";
import { cost } from "../../kit/anthropic/usage.ts";
import { createCatalog, searchCatalog } from "./catalog.ts";
import { createOpsWorld, lastAnswerLine, type OpsWorld } from "./ops-world.ts";
import { EXECUTE_CODE_SCHEMA, SEARCH_TOOLS_SCHEMA } from "./scale-schemas.ts";
import { createHardenedSandbox } from "./vm-sandbox.ts";

export type LiveCodeScenario = "strict-pagination-trap" | "json-as-text-trap" | "slow-upstream-eval";

export const LIVE_CODE_SCENARIOS: LiveCodeScenario[] = [
  "strict-pagination-trap",
  "json-as-text-trap",
  "slow-upstream-eval",
];

export function expectedTierOpenBugs(world: OpsWorld): { Enterprise: number; Team: number; Starter: number } {
  const counts = { Enterprise: 0, Team: 0, Starter: 0 };
  for (const t of world.desk.tickets) {
    if (t.status === "open" && t.kind === "bug") {
      const acct = world.byCustomer.get(t.customer.toLowerCase());
      if (acct) counts[acct.tier]++;
    }
  }
  return counts;
}

export type LiveCodeRunResult = {
  scenario: LiveCodeScenario;
  run: number;
  ok: boolean;
  detail: string;
  turns: number;
  execCalls: number;
  sandboxErrors: number;
  recoveredFromError: boolean;
  slowEvalSeconds: number;
  usedParallelBatch: boolean;
  costUsd: number;
  wallMs: number;
  traceFile: string;
};

export async function runLiveCodeScenario(opts: {
  scenario: LiveCodeScenario;
  run: number;
  world?: OpsWorld;
  model?: Model;
  record?: boolean;
}): Promise<LiveCodeRunResult> {
  const { scenario, run, world = createOpsWorld(60, 4), model: base = realModel(client), record = true } = opts;
  const strictTrap = scenario === "strict-pagination-trap";
  const catalog = createCatalog({ strictTrap });
  const byName = new Map(catalog.map((c) => [c.tool.name, c]));

  const traceFile = record ? newTraceFile(`11b-${scenario}-r${run}`) : "";
  const model = traceFile
    ? recording(base, traceFile, { env: { kind: "11b-vm-isolation", scenario, run, model: MODEL } })
    : base;

  const expectedTiers = expectedTierOpenBugs(world);
  const expectedTimeouts = world.desk.tickets
    .filter((t) => t.status === "open" && t.kind === "bug" && /time(?:d|s)?\s*out/i.test(`${t.title}\n${t.body}`))
    .map((t) => t.id)
    .sort();

  const prompt =
    scenario === "strict-pagination-trap" || scenario === "json-as-text-trap"
      ? "Using `search_tools` and `execute_code`, count all `open` `bug` tickets across the entire 60-ticket desk grouped by the customer's SLA tier (`Enterprise`, `Team`, `Starter`).\n" +
        "Note: inspect what `tickets_list_page` requires and fix any runtime error if an argument or return payload shape surprises you.\n" +
        "End with one exact line: ANSWER: Enterprise=<int>; Team=<int>; Starter=<int>"
      : "Using `search_tools` and `execute_code`, inspect all `open` `bug` tickets across the 60-ticket desk by reading their full ticket bodies via `tickets_get` and find every open bug ticket whose body mentions a timeout (`timeout`, `timed out`, or `times out`).\n" +
        "End with one exact line: ANSWER: ids=<space-separated sorted IDs>; count=<int>";

  const sandbox = createHardenedSandbox();
  const started = performance.now();
  const messages: Anthropic.MessageParam[] = [{ role: "user", content: prompt }];
  let turns = 0;
  let execCalls = 0;
  let sandboxErrors = 0;
  let slowEvalSeconds = 0;
  let usedParallelBatch = false;
  let costUsd = 0;
  let answer = "";

  try {
    for (let turn = 1; turn <= 10; turn++) {
      turns = turn;
      const response = await model({
        model: MODEL,
        max_tokens: 4096,
        system:
          "You have `search_tools` and `execute_code` over an isolated JavaScript sandbox. " +
          "Call `search_tools` first so you know exact `tools.<name>` names and parameter rules, then run JS in `execute_code`.",
        tools: [SEARCH_TOOLS_SCHEMA, EXECUTE_CODE_SCHEMA],
        messages: [...messages],
      });
      messages.push({ role: "assistant", content: response.content });
      costUsd += cost(response.usage, response.model) ?? 0;

      if (response.stop_reason !== "tool_use") {
        answer = response.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
        break;
      }

      const calls = response.content.filter(isToolUse);
      const results: Anthropic.ToolResultBlockParam[] = [];
      for (const call of calls) {
        const input = (call.input ?? {}) as Record<string, unknown>;
        if (call.name === "search_tools") {
          const hits = searchCatalog(catalog, String(input.query ?? ""), 8);
          results.push({
            type: "tool_result",
            tool_use_id: call.id,
            content: hits.map((h) => `// ${h.tool.description}\n${h.signature}`).join("\n\n") || "No matches.",
          });
        } else if (call.name === "execute_code") {
          execCalls++;
          const code = String(input.code ?? "");
          if (/Promise\.all/.test(code)) usedParallelBatch = true;
          const res = await sandbox.run(
            code,
            async (name, args) => {
              const target = byName.get(name);
              if (!target) throw new Error(`Unknown tool tools.${name}`);
              if (scenario === "slow-upstream-eval" && name === "tickets_get") {
                await new Promise((r) => setTimeout(r, 85));
              }
              const val = target.run(args, world);
              // MCP text-block trap (`open-swe` "JSON-as-text"): tool returns serialized JSON string
              // instead of pre-parsed object while signature looks structured!
              return scenario === "json-as-text-trap" ? JSON.stringify(val) : val;
            },
            { timeoutMs: 8_000, maxCalls: 120, slowThresholdMs: 600 },
          );
          slowEvalSeconds += res.slowEvalSeconds;
          if (!res.ok) sandboxErrors++;
          results.push({
            type: "tool_result",
            tool_use_id: call.id,
            content: res.output,
            ...(res.ok ? {} : { is_error: true }),
          });
        } else {
          results.push({ type: "tool_result", tool_use_id: call.id, content: `Unknown tool ${call.name}`, is_error: true });
        }
      }
      messages.push({ role: "user", content: results });
    }
  } finally {
    await sandbox.close();
  }

  const wallMs = Math.round(performance.now() - started);
  const line = lastAnswerLine(answer) ?? "";
  let ok = false;
  let detail = line || "(no ANSWER line)";
  if (scenario === "strict-pagination-trap" || scenario === "json-as-text-trap") {
    ok =
      new RegExp(`Enterprise\\s*=\\s*${expectedTiers.Enterprise}\\b`, "i").test(line) &&
      new RegExp(`Team\\s*=\\s*${expectedTiers.Team}\\b`, "i").test(line) &&
      new RegExp(`Starter\\s*=\\s*${expectedTiers.Starter}\\b`, "i").test(line);
    if (!ok) {
      detail = `got "${line}", expected "Enterprise=${expectedTiers.Enterprise}; Team=${expectedTiers.Team}; Starter=${expectedTiers.Starter}"`;
    }
  } else {
    const idsField = line.match(/ids\s*=\s*([^;]+)/i)?.[1] ?? line;
    const rawIds = idsField.match(/T-\d{4}/g) ?? [];
    const sortedInReply = rawIds.every((id, i) => i === 0 || rawIds[i - 1]!.localeCompare(id) <= 0);
    const uniq = [...new Set(rawIds)].sort();
    ok =
      sortedInReply &&
      uniq.length === expectedTimeouts.length &&
      expectedTimeouts.every((id, i) => uniq[i] === id) &&
      new RegExp(`count\\s*=\\s*${expectedTimeouts.length}\\b`, "i").test(line);
    if (!ok) {
      detail = `got "${line}", expected "ids=${expectedTimeouts.join(" ")}; count=${expectedTimeouts.length}"`;
    }
  }

  return {
    scenario,
    run,
    ok,
    detail,
    turns,
    execCalls,
    sandboxErrors,
    recoveredFromError: sandboxErrors > 0 && ok,
    slowEvalSeconds: Number(slowEvalSeconds.toFixed(2)),
    usedParallelBatch,
    costUsd,
    wallMs,
    traceFile,
  };
}
