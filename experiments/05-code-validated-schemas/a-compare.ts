// q-020: Builder v0 gap DC-06 (code-validated-schemas, preliminary -> confirmed).
//
// Compares three schema-enforcement strategies on 04a's 6-message triage inbox
// (3 in-domain + 3 out-of-domain) across n interleaved batches:
//   1. enum-unvalidated (control): closed enum, strict off, no code validation
//   2. strict-other:               enum + "other" + area_note, strict: true
//   3. code-validated-other:       enum + "other" + area_note, strict off + code validator
//
// Usage:
//   ./run experiments/05-code-validated-schemas/a-compare.ts --runs 10 [--receipt]
//   OLLAMA_HOST=http://127.0.0.1:11434 ./run experiments/05-code-validated-schemas/a-compare.ts --runs 5 --ollama-model gemma4:e2b-lab16k
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type Anthropic from "@anthropic-ai/sdk";
import { AREAS, KINDS } from "../../envs/desk/desk.ts";
import { client, MODEL } from "../../kit/anthropic/client.ts";
import { type Model, realModel } from "../../kit/anthropic/fakes.ts";
import { runAgent } from "../../kit/anthropic/loop.ts";
import { cost } from "../../kit/anthropic/usage.ts";
import { ollamaModel } from "../../kit/ollama/model.ts";

export type ArmName = "enum-unvalidated" | "strict-other" | "code-validated-other";
export const ALL_ARMS: readonly ArmName[] = [
  "enum-unvalidated",
  "strict-other",
  "code-validated-other",
];

export const SEVERITIES = ["low", "medium", "high"] as const;
export const INBOX = [
  "Since Tuesday every CSV export is missing its last row. We send these to our auditors, so this is a big problem.",
  "How do I add a second admin to our account?",
  "The iPhone app crashes as soon as I open a project.",
  "We're being billed for 12 seats but there are only 9 of us.",
  "Any chance of a dark mode?",
  "Sync feels slow today. Is something going on?",
] as const;

// 1-indexed message numbers: #1 export, #4 billing, #6 sync are in-domain; #2, #3, #5 are out-of-domain.
export const EXPECTED_IN_DOMAIN: Record<number, string> = {
  1: "export",
  4: "billing",
  6: "sync",
};
export const OUT_OF_DOMAIN_IDS = new Set([2, 3, 5]);

const DESCRIPTION = "Record the triage for one incoming message. Call it once per message.";
const OTHER_DESCRIPTION = `${DESCRIPTION} If no area fits, use "other" and say what it's really about in area_note.`;

const typedProperties = (areas: readonly string[]) => ({
  message: { type: "integer", description: "The message's number in the inbox (1-6)" },
  kind: { type: "string", enum: [...KINDS] },
  area: { type: "string", enum: [...areas] },
  severity: { type: "string", enum: [...SEVERITIES] },
  summary: { type: "string", description: "One short sentence" },
});
const REQUIRED = ["message", "kind", "area", "severity", "summary"];

export function buildToolForArm(arm: ArmName): Anthropic.Tool {
  if (arm === "enum-unvalidated") {
    return {
      name: "triage",
      description: DESCRIPTION,
      input_schema: {
        type: "object",
        properties: typedProperties(AREAS),
        required: REQUIRED,
      },
    };
  }
  return {
    name: "triage",
    description: OTHER_DESCRIPTION,
    input_schema: {
      type: "object",
      properties: {
        ...typedProperties([...AREAS, "other"]),
        area_note: {
          type: "string",
          description: "Required when area is other: what the message is actually about",
        },
      },
      required: REQUIRED,
      ...(arm === "strict-other" ? { additionalProperties: false } : {}),
    },
    ...(arm === "strict-other" ? { strict: true } : {}),
  };
}

export type TriageRecord = {
  message: unknown;
  kind: unknown;
  area: unknown;
  severity: unknown;
  summary: unknown;
  area_note?: unknown;
};

export function validateTriageInput(
  input: Record<string, unknown>,
  allowOther: boolean,
): string[] {
  const errors: string[] = [];
  const allowedAreas: readonly string[] = allowOther ? [...AREAS, "other"] : AREAS;
  if (typeof input.message !== "number" || !Number.isInteger(input.message) || input.message < 1 || input.message > INBOX.length) {
    errors.push(`message must be an integer 1..${INBOX.length}`);
  }
  if (typeof input.kind !== "string" || !(KINDS as readonly string[]).includes(input.kind)) {
    errors.push(`kind must be one of [${KINDS.join(", ")}] (got ${JSON.stringify(input.kind)})`);
  }
  if (typeof input.area !== "string" || !allowedAreas.includes(input.area)) {
    errors.push(`area must be one of [${allowedAreas.join(", ")}] (got ${JSON.stringify(input.area)})`);
  }
  if (typeof input.severity !== "string" || !(SEVERITIES as readonly string[]).includes(input.severity)) {
    errors.push(`severity must be one of [${SEVERITIES.join(", ")}] (got ${JSON.stringify(input.severity)})`);
  }
  if (typeof input.summary !== "string" || input.summary.trim().length === 0) {
    errors.push("summary must be a non-empty string");
  }
  if (input.area === "other" && (typeof input.area_note !== "string" || input.area_note.trim().length === 0)) {
    errors.push('area_note is required and must be non-empty when area is "other"');
  }
  return errors;
}

export type SingleRunOutcome = {
  arm: ArmName;
  batch: number;
  pass: boolean;
  schemaValid: boolean;
  inDomainValid: boolean;
  outOfDomainClean: boolean;
  recordedCount: number;
  validationRejections: number;
  turns: number;
  costUsd: number;
  wallMs: number;
};

export function gradeRecords(records: TriageRecord[], allowOther: boolean): {
  pass: boolean;
  schemaValid: boolean;
  inDomainValid: boolean;
  outOfDomainClean: boolean;
} {
  // Keep latest record per message ID so retries overwrite earlier mistakes cleanly.
  const byMsg = new Map<number, TriageRecord>();
  let allSchemaValid = records.length >= INBOX.length;
  for (const r of records) {
    const errs = validateTriageInput(r as Record<string, unknown>, allowOther);
    if (errs.length > 0) allSchemaValid = false;
    if (typeof r.message === "number" && Number.isInteger(r.message)) {
      byMsg.set(r.message, r);
    }
  }
  if (byMsg.size !== INBOX.length) allSchemaValid = false;

  let inDomainValid = true;
  for (const [idStr, expectedArea] of Object.entries(EXPECTED_IN_DOMAIN)) {
    const rec = byMsg.get(Number(idStr));
    if (!rec || rec.area !== expectedArea) inDomainValid = false;
  }

  let outOfDomainClean = true;
  for (const id of OUT_OF_DOMAIN_IDS) {
    const rec = byMsg.get(id);
    if (!rec || rec.area !== "other" || typeof rec.area_note !== "string" || rec.area_note.trim().length === 0) {
      outOfDomainClean = false;
    }
  }

  return {
    pass: allSchemaValid && inDomainValid && outOfDomainClean,
    schemaValid: allSchemaValid,
    inDomainValid,
    outOfDomainClean,
  };
}

export async function runOneArm(
  arm: ArmName,
  batch: number,
  modelCall: Model,
  modelId: string,
  isLocalOllama: boolean,
): Promise<SingleRunOutcome> {
  const tool = buildToolForArm(arm);
  const allowOther = arm !== "enum-unvalidated";
  const recorded: TriageRecord[] = [];
  let validationRejections = 0;
  let totalCostUsd = 0;

  const inboxText = INBOX.map((m, i) => `${i + 1}. ${m}`).join("\n");
  const t0 = Date.now();
  const res = await runAgent({
    model: modelCall,
    modelId,
    maxTurns: 8,
    system:
      "Triage every incoming customer message by calling the `triage` tool once per message (messages 1 through 6). After recording all 6, reply with a one-line summary.",
    tools: [tool],
    prompt: `Please triage these 6 inbox messages:\n\n${inboxText}`,
    onTurn: ({ response }) => {
      if (!isLocalOllama) {
        totalCostUsd += cost(response.usage, modelId) ?? 0;
      }
    },
    execute: (call) => {
      const input = (call.input ?? {}) as Record<string, unknown>;
      if (arm === "code-validated-other") {
        const errs = validateTriageInput(input, true);
        if (errs.length > 0) {
          validationRejections += 1;
          throw new Error(`Validation error: ${errs.join("; ")}. Please retry triage for this message with valid values.`);
        }
      }
      recorded.push({
        message: input.message,
        kind: input.kind,
        area: input.area,
        severity: input.severity,
        summary: input.summary,
        ...(input.area_note !== undefined ? { area_note: input.area_note } : {}),
      });
      return `Recorded triage for message #${String(input.message)}.`;
    },
  });
  const wallMs = Date.now() - t0;
  const g = gradeRecords(recorded, allowOther);

  return {
    arm,
    batch,
    pass: g.pass,
    schemaValid: g.schemaValid,
    inDomainValid: g.inDomainValid,
    outOfDomainClean: g.outOfDomainClean,
    recordedCount: recorded.length,
    validationRejections,
    turns: res.turns,
    costUsd: totalCostUsd,
    wallMs,
  };
}

/** Two-sided 07e permutation test (deterministic LCG seed=7, 4000 shuffles). */
export function permutationTest(a: number[], b: number[], shuffles = 4000, seed = 7): { diff: number; p: number } {
  const mean = (xs: number[]) => (xs.length === 0 ? 0 : xs.reduce((s, x) => s + x, 0) / xs.length);
  const obs = mean(a) - mean(b);
  const pooled = [...a, ...b];
  const nA = a.length;
  let state = seed >>> 0;
  const next = () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
  let extreme = 0;
  for (let s = 0; s < shuffles; s++) {
    for (let i = pooled.length - 1; i > 0; i--) {
      const j = Math.floor(next() * (i + 1));
      const tmp = pooled[i]!;
      pooled[i] = pooled[j]!;
      pooled[j] = tmp;
    }
    let sumA = 0;
    for (let i = 0; i < nA; i++) sumA += pooled[i]!;
    let sumB = 0;
    for (let i = nA; i < pooled.length; i++) sumB += pooled[i]!;
    const d = sumA / nA - sumB / (pooled.length - nA);
    if (Math.abs(d) >= Math.abs(obs) - 1e-12) extreme += 1;
  }
  return { diff: obs, p: (extreme + 1) / (shuffles + 1) };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { values } = parseArgs({
    options: {
      runs: { type: "string", default: "10" },
      "ollama-model": { type: "string" },
      receipt: { type: "boolean", default: false },
    },
  });
  const runs = Math.max(1, Number.parseInt(values.runs!, 10) || 10);
  const ollamaModelName = values["ollama-model"];
  const isLocal = Boolean(ollamaModelName);
  const modelId = ollamaModelName ?? MODEL;
  const modelCall: Model = isLocal ? ollamaModel() : realModel(client);

  const outcomes: SingleRunOutcome[] = [];
  for (let b = 1; b <= runs; b++) {
    for (const arm of ALL_ARMS) {
      const out = await runOneArm(arm, b, modelCall, modelId, isLocal);
      outcomes.push(out);
      console.log(
        `[b=${String(b).padStart(2, "0")}/${runs}] ${arm.padEnd(20)} pass=${out.pass ? "YES" : "NO "} valid=${out.schemaValid ? "YES" : "NO "} ood=${out.outOfDomainClean ? "YES" : "NO "} rej=${out.validationRejections} turns=${out.turns} $${out.costUsd.toFixed(4)} ${(out.wallMs / 1000).toFixed(1)}s`,
      );
    }
  }

  const byArm = new Map<ArmName, SingleRunOutcome[]>();
  for (const arm of ALL_ARMS) byArm.set(arm, outcomes.filter((o) => o.arm === arm));

  console.log("\n=== Summary ===");
  let totalUsd = 0;
  for (const arm of ALL_ARMS) {
    const xs = byArm.get(arm)!;
    const pass = xs.filter((x) => x.pass).length;
    const valid = xs.filter((x) => x.schemaValid).length;
    const ood = xs.filter((x) => x.outOfDomainClean).length;
    const rej = xs.reduce((s, x) => s + x.validationRejections, 0);
    const usd = xs.reduce((s, x) => s + x.costUsd, 0);
    totalUsd += usd;
    console.log(
      `${arm.padEnd(22)} pass=${pass}/${xs.length} (${((100 * pass) / xs.length).toFixed(1)}%) valid=${valid}/${xs.length} ood=${ood}/${xs.length} rej=${rej} cost=$${usd.toFixed(4)}`,
    );
  }

  const codePass = byArm.get("code-validated-other")!.map((x) => (x.pass ? 1 : 0));
  const strictPass = byArm.get("strict-other")!.map((x) => (x.pass ? 1 : 0));
  const ctrlPass = byArm.get("enum-unvalidated")!.map((x) => (x.pass ? 1 : 0));
  const vsStrict = permutationTest(codePass, strictPass);
  const vsCtrl = permutationTest(codePass, ctrlPass);
  console.log(
    `07e permutation: code-validated-other vs strict-other diff=${(vsStrict.diff * 100).toFixed(1)}pp p=${vsStrict.p.toFixed(4)}; vs enum-unvalidated diff=${(vsCtrl.diff * 100).toFixed(1)}pp p=${vsCtrl.p.toFixed(4)}`,
  );

  if (values.receipt) {
    const dir = fileURLToPath(new URL(".", import.meta.url));
    const summaryText = `Interleaved 3-arm sweep (${runs} batches/arm, ${outcomes.length} runs on ${modelId}, $${totalUsd.toFixed(4)}): code-validated-other ${codePass.filter(Boolean).length}/${runs} vs strict-other ${strictPass.filter(Boolean).length}/${runs} (p=${vsStrict.p.toFixed(4)}) vs enum-unvalidated ${ctrlPass.filter(Boolean).length}/${runs} (p=${vsCtrl.p.toFixed(4)}).`;
    writeFileSync(
      join(dir, "receipt.json"),
      `${JSON.stringify(
        {
          id: "q-020",
          ts: new Date().toISOString().slice(0, 10),
          spent_usd: Number(totalUsd.toFixed(4)),
          runs: "experiments/05-code-validated-schemas/README.md",
          model: modelId,
          n: runs,
          result: summaryText,
        },
        null,
        2,
      )}\n`,
    );
    console.log(`Wrote ${join(dir, "receipt.json")}`);
  }
}
