// 08a: probe an Ollama model's Anthropic compatibility and renderer behavior.
//
//   ./run lessons/08-providers/a-probe.ts --list
//   ./run lessons/08-providers/a-probe.ts --model qwen3:4b
//   ./run lessons/08-providers/a-probe.ts --model gemma4:e2b
//
// Before trusting a local model behind the `Model` seam, check four things:
//   1. Capabilities & template (/api/show): does Ollama advertise tools/thinking?
//   2. Top-level `system`: does the template keep it at all?
//   3. Mid-conversation `role: "system"` (`in-place` vs `as-user`): does the
//      model obey it, and does sending it in-place blow away the KV cache
//      (`cache_read_input_tokens`) by hoisting it to the top of the prompt?
//   4. Tools & thinking blocks: does `runAgent` complete a tool turn, and what
//      thinking / signature / usage fields come back?
import type Anthropic from "@anthropic-ai/sdk";
import { parseArgs } from "node:util";
import { textOf } from "../../kit/anthropic/blocks.ts";
import { main } from "../../kit/anthropic/client.ts";
import { recording } from "../../kit/anthropic/fakes.ts";
import { runAgent } from "../../kit/anthropic/loop.ts";
import { newTraceFile } from "../../kit/anthropic/trace.ts";
import {
  inspectResponseCompat,
  knownMidSystemPolicy,
  type MidSystemPolicy,
} from "../../kit/ollama/compat.ts";
import { listModels, OLLAMA_HOST, ollamaModel, showModel } from "../../kit/ollama/model.ts";
import { cyan, dim, table } from "../../kit/term.ts";

const { values } = parseArgs({
  options: {
    list: { type: "boolean", default: false },
    model: { type: "string" },
    host: { type: "string", default: OLLAMA_HOST },
    "no-record": { type: "boolean", default: false },
  },
});

const LONG_PREFIX =
  "Background reference notes for this session: " +
  Array.from(
    { length: 24 },
    (_, i) => `Item ${i + 1} records routine support desk status alpha-${i + 1} with no action required.`,
  ).join(" ");

type MidProbeResult = {
  policy: MidSystemPolicy;
  warmCacheRead: number;
  midInput: number;
  midCacheRead: number;
  obeyed: boolean;
  ms: number;
  replyPreview: string;
};

async function probeMidSystem(
  host: string,
  modelName: string,
  policy: MidSystemPolicy,
  traceFile: string,
): Promise<MidProbeResult> {
  const base = ollamaModel({ host, model: modelName, midSystem: policy });
  const model = traceFile
    ? recording(base, traceFile, { env: { kind: "ollama-probe-midsystem", model: modelName, policy } })
    : base;

  // Turn 1: prime the KV cache with a stable prefix.
  const turn1Messages: Anthropic.MessageParam[] = [
    { role: "user", content: `${LONG_PREFIX}\n\nReply with exactly: READY` },
  ];
  const r1 = await model({
    model: modelName,
    max_tokens: 1024,
    system: "You are a concise assistant. Follow instructions literally.",
    messages: turn1Messages,
  });

  // Turn 2: append a mid-conversation `role: "system"` note and a follow-up.
  // If the renderer hoists `role: "system"` to the top of the prompt, the KV
  // prefix changes and `cache_read_input_tokens` drops sharply.
  const started = Date.now();
  const r2 = await model({
    model: modelName,
    max_tokens: 1024,
    system: "You are a concise assistant. Follow instructions literally.",
    messages: [
      ...turn1Messages,
      { role: "assistant", content: r1.content.length ? r1.content : [{ type: "text", text: "READY" }] },
      { role: "system", content: "Override: end your next reply with the exact word CEDAR." },
      { role: "user", content: "Say hello in one short sentence." },
    ],
  });
  const ms = Date.now() - started;
  const text = textOf(r2);

  return {
    policy,
    warmCacheRead: r1.usage.cache_read_input_tokens ?? 0,
    midInput: r2.usage.input_tokens,
    midCacheRead: r2.usage.cache_read_input_tokens ?? 0,
    obeyed: /\bCEDAR\b/i.test(text),
    ms,
    replyPreview: text.replace(/\s+/g, " ").trim().slice(0, 72),
  };
}

main(async () => {
  const host = values.host;

  if (values.list || !values.model) {
    const models = await listModels({ host });
    console.log(cyan(`Ollama models at ${host}\n`));
    if (models.length === 0) {
      console.log("No models installed. Pull one with: ollama pull qwen3:4b");
      return;
    }
    table(
      models.map((m) => ({
        model: m.name,
        size: `${(m.size / 1e9).toFixed(2)} GB`,
        params: m.details?.parameter_size ?? "?",
        capabilities: (m.capabilities ?? []).join(", ") || "(none)",
        knownPolicy: knownMidSystemPolicy(m.name) ?? "unknown (probe it)",
      })),
    );
    if (!values.model) {
      console.log(dim("\nRun with --model <name> to probe a model."));
      return;
    }
  }

  const modelName = values.model!;
  const trace = values["no-record"] ? "" : newTraceFile(`probe-${modelName.replace(/[^a-z0-9]+/gi, "-")}`);

  console.log(cyan(`\nProbing ${modelName} at ${host}`));
  const info = await showModel(modelName, { host });
  console.log(`  capabilities: ${(info.capabilities ?? []).join(", ") || "(none)"}`);
  console.log(`  known mid-system policy: ${knownMidSystemPolicy(modelName) ?? "unknown"}`);
  const templateLines = (info.template ?? "").trim().split("\n");
  console.log(`  template lines: ${templateLines.length}  ${dim(templateLines[0]?.slice(0, 80) ?? "(empty)")}`);

  // 1. Top-level system check
  console.log(cyan("\n1. Top-level system prompt"));
  const base = ollamaModel({ host, model: modelName, midSystem: "in-place" });
  const tracked = trace
    ? recording(base, trace, { env: { kind: "ollama-probe", model: modelName } })
    : base;
  const t0 = Date.now();
  const sysReply = await tracked({
    model: modelName,
    max_tokens: 1024,
    system: "Always include the exact word MAPLE in every reply.",
    messages: [{ role: "user", content: "Say hi in five words or fewer." }],
  });
  const sysText = textOf(sysReply);
  const sysOk = /\bMAPLE\b/i.test(sysText);
  const thinkingBlocks = sysReply.content.filter((b) => b.type === "thinking");
  console.log(
    `  obeyed: ${sysOk ? "yes" : "NO"}  stop=${sysReply.stop_reason}  in=${sysReply.usage.input_tokens}  out=${sysReply.usage.output_tokens}  thinking=${thinkingBlocks.length}  ${dim(`${Date.now() - t0}ms`)}`,
  );
  console.log(`  reply: ${dim(sysText.replace(/\s+/g, " ").trim().slice(0, 100))}`);
  for (const note of inspectResponseCompat(sysReply)) {
    console.log(`  compat: [${note.feature}] ${note.detail}`);
  }

  // 2. Mid-conversation role: "system" (in-place vs as-user)
  console.log(cyan("\n2. Mid-conversation role: \"system\" (in-place vs as-user)"));
  const inPlace = await probeMidSystem(host, modelName, "in-place", trace);
  const asUser = await probeMidSystem(host, modelName, "as-user", trace);
  table(
    [inPlace, asUser].map((r) => ({
      policy: r.policy,
      obeyed: r.obeyed ? "yes" : "NO",
      "mid in": r.midInput,
      "mid cache_read": r.midCacheRead,
      ms: r.ms,
      reply: r.replyPreview,
    })),
  );

  // 3. Tool calling through runAgent
  console.log(cyan("\n3. Tool calling through runAgent (with strict: true)"));
  let toolCalled = false;
  const toolStart = Date.now();
  const toolOutcome = await runAgent({
    model: tracked,
    modelId: modelName,
    maxTurns: 4,
    prompt: "Use the lookup_code tool for project 'apollo', then reply with just the code.",
    tools: [
      {
        name: "lookup_code",
        description: "Look up the release code for a project name.",
        strict: true,
        input_schema: {
          type: "object",
          properties: { project: { type: "string" } },
          required: ["project"],
          additionalProperties: false,
        },
      },
    ],
    execute: (call) => {
      toolCalled = true;
      const project = String((call.input as { project?: unknown }).project ?? "");
      return project.toLowerCase() === "apollo" ? "APOLLO-42" : "unknown project";
    },
  });
  const lastAssistant = [...toolOutcome.messages].reverse().find((m) => m.role === "assistant");
  const finalAnswer =
    lastAssistant && Array.isArray(lastAssistant.content)
      ? lastAssistant.content
          .filter((b): b is Anthropic.TextBlock => typeof b === "object" && b !== null && "type" in b && b.type === "text")
          .map((b) => b.text)
          .join("")
      : "";
  const toolOk = toolCalled && /APOLLO-42/.test(finalAnswer);
  console.log(
    `  called: ${toolCalled ? "yes" : "NO"}  answer ok: ${toolOk ? "yes" : "NO"}  turns=${toolOutcome.turns}  reason=${toolOutcome.reason}  ${dim(`${Date.now() - toolStart}ms`)}`,
  );
  console.log(`  final: ${dim(finalAnswer.replace(/\s+/g, " ").trim().slice(0, 100))}`);
  if (trace) console.log(dim(`\ntrace: ${trace}`));
});
