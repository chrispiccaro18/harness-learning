// 10b's tool-boundary pause (b-pause-resume.ts): the loop stops before a gated
// tool call, writes a checkpoint to disk, and a fresh call resumes from it once
// a person approves or denies the call. Moved out of runtime.ts in walls step
// 4b; the code is unchanged.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import type Anthropic from "@anthropic-ai/sdk";
import { isToolUse, textOf } from "../../kit/anthropic/blocks.ts";
import { MODEL } from "../../kit/anthropic/client.ts";
import type { Model } from "../../kit/anthropic/fakes.ts";
import type { ExecuteBlocks } from "../../kit/anthropic/loop.ts";
import { addResponseUsage, emptyUsage, type UsageTotals } from "./usage.ts";

// ── 10b: Pausing & resuming mid-run (tool-boundary vs. mid-node interrupt) ──

export type ToolGateDecision =
  | { action: "allow" }
  | { action: "pause"; pausePrompt: string; metadata?: Record<string, unknown> };

export type ToolBoundaryCheckpoint = {
  turn: number;
  system?: string;
  messages: Anthropic.MessageParam[];
  completedResults: Anthropic.ToolResultBlockParam[];
  pendingCall: Anthropic.ToolUseBlock;
  remainingCalls: Anthropic.ToolUseBlock[];
  pausePrompt: string;
  metadata?: Record<string, unknown>;
};

export type HumanResumeInput =
  | { approved: true; note?: string; overrideInput?: Record<string, unknown> }
  | { approved: false; reason: string };

export type ToolBoundaryOutcome =
  | {
      status: "paused";
      checkpointFile: string;
      pausePrompt: string;
      pendingCall: Anthropic.ToolUseBlock;
      usage: UsageTotals;
    }
  | {
      status: "completed";
      reason: string;
      answer: string;
      messages: Anthropic.MessageParam[];
      usage: UsageTotals;
    };

/**
 * Explicit tool-boundary pause hook: inspects each `tool_use` before running it.
 * On `pause`, writes a self-contained checkpoint to disk and returns cleanly
 * without throwing or re-executing earlier work when resumed later.
 */
export async function startToolBoundaryRun(opts: {
  model: Model;
  modelId?: string;
  prompt: string;
  system?: string;
  tools: Anthropic.ToolUnion[];
  execute: ExecuteBlocks;
  gate: (call: Anthropic.ToolUseBlock) => ToolGateDecision;
  checkpointFile: string;
  maxTurns?: number;
}): Promise<ToolBoundaryOutcome> {
  const messages: Anthropic.MessageParam[] = [{ role: "user", content: opts.prompt }];
  return continueToolBoundaryLoop({
    model: opts.model,
    modelId: opts.modelId ?? MODEL,
    system: opts.system,
    tools: opts.tools,
    execute: opts.execute,
    gate: opts.gate,
    checkpointFile: opts.checkpointFile,
    messages,
    startTurn: 1,
    maxTurns: opts.maxTurns ?? 15,
  });
}

export async function resumeToolBoundaryRun(opts: {
  checkpointFile: string;
  human: HumanResumeInput;
  model: Model;
  modelId?: string;
  tools: Anthropic.ToolUnion[];
  execute: ExecuteBlocks;
  gate?: (call: Anthropic.ToolUseBlock) => ToolGateDecision;
  maxTurns?: number;
}): Promise<ToolBoundaryOutcome> {
  const ckpt = JSON.parse(readFileSync(opts.checkpointFile, "utf8")) as ToolBoundaryCheckpoint;
  const messages = [...ckpt.messages];
  const results = [...ckpt.completedResults];

  if (opts.human.approved) {
    const callToRun: Anthropic.ToolUseBlock = opts.human.overrideInput
      ? { ...ckpt.pendingCall, input: opts.human.overrideInput }
      : ckpt.pendingCall;
    try {
      const out = opts.execute(callToRun);
      const suffix = opts.human.note ? `\n[Approved note: ${opts.human.note}]` : "";
      results.push({
        type: "tool_result",
        tool_use_id: ckpt.pendingCall.id,
        content: typeof out === "string" ? `${out}${suffix}` : out,
      });
    } catch (err) {
      results.push({
        type: "tool_result",
        tool_use_id: ckpt.pendingCall.id,
        content: (err as Error).message,
        is_error: true,
      });
    }
    for (const rem of ckpt.remainingCalls) {
      const dec = opts.gate ? opts.gate(rem) : { action: "allow" as const };
      if (dec.action === "pause") {
        const nextCkpt: ToolBoundaryCheckpoint = {
          turn: ckpt.turn,
          system: ckpt.system,
          messages,
          completedResults: results,
          pendingCall: rem,
          remainingCalls: ckpt.remainingCalls.slice(ckpt.remainingCalls.indexOf(rem) + 1),
          pausePrompt: dec.pausePrompt,
          metadata: dec.metadata,
        };
        mkdirSync(join(opts.checkpointFile, ".."), { recursive: true });
        writeFileSync(opts.checkpointFile, JSON.stringify(nextCkpt, null, 2));
        return {
          status: "paused",
          checkpointFile: opts.checkpointFile,
          pausePrompt: dec.pausePrompt,
          pendingCall: rem,
          usage: emptyUsage(),
        };
      }
      try {
        results.push({ type: "tool_result", tool_use_id: rem.id, content: opts.execute(rem) });
      } catch (err) {
        results.push({
          type: "tool_result",
          tool_use_id: rem.id,
          content: (err as Error).message,
          is_error: true,
        });
      }
    }
  } else {
    results.push({
      type: "tool_result",
      tool_use_id: ckpt.pendingCall.id,
      content: `Action denied by reviewer: ${opts.human.reason}`,
      is_error: true,
    });
    for (const rem of ckpt.remainingCalls) {
      results.push({
        type: "tool_result",
        tool_use_id: rem.id,
        content: `Skipped because earlier tool ${ckpt.pendingCall.name} was denied.`,
        is_error: true,
      });
    }
  }

  messages.push({ role: "user", content: results });

  return continueToolBoundaryLoop({
    model: opts.model,
    modelId: opts.modelId ?? MODEL,
    system: ckpt.system,
    tools: opts.tools,
    execute: opts.execute,
    gate: opts.gate ?? (() => ({ action: "allow" })),
    checkpointFile: opts.checkpointFile,
    messages,
    startTurn: ckpt.turn + 1,
    maxTurns: opts.maxTurns ?? 15,
  });
}

async function continueToolBoundaryLoop(opts: {
  model: Model;
  modelId: string;
  system?: string;
  tools: Anthropic.ToolUnion[];
  execute: ExecuteBlocks;
  gate: (call: Anthropic.ToolUseBlock) => ToolGateDecision;
  checkpointFile: string;
  messages: Anthropic.MessageParam[];
  startTurn: number;
  maxTurns: number;
}): Promise<ToolBoundaryOutcome> {
  const usage = emptyUsage();
  const t0 = performance.now();
  const messages = opts.messages;

  for (let turn = opts.startTurn; turn <= opts.maxTurns; turn++) {
    const response = await opts.model({
      model: opts.modelId,
      max_tokens: 16000,
      ...(opts.system === undefined ? {} : { system: opts.system }),
      tools: opts.tools,
      messages: [...messages],
    });
    messages.push({ role: "assistant", content: response.content });
    const calls = response.content.filter(isToolUse);

    if (response.stop_reason !== "tool_use" || calls.length === 0) {
      addResponseUsage(usage, response, 0, 0);
      usage.ms = Math.round(performance.now() - t0);
      return {
        status: "completed",
        reason: response.stop_reason ?? "end_turn",
        answer: textOf(response),
        messages,
        usage,
      };
    }

    const completedResults: Anthropic.ToolResultBlockParam[] = [];
    let errors = 0;

    for (let i = 0; i < calls.length; i++) {
      const call = calls[i]!;
      const decision = opts.gate(call);
      if (decision.action === "pause") {
        // `calls` counts every tool call the model requested this turn, including
        // the pending one and any after it that resumeToolBoundaryRun will settle.
        addResponseUsage(usage, response, calls.length, errors);
        usage.ms = Math.round(performance.now() - t0);
        const ckpt: ToolBoundaryCheckpoint = {
          turn,
          system: opts.system,
          messages,
          completedResults,
          pendingCall: call,
          remainingCalls: calls.slice(i + 1),
          pausePrompt: decision.pausePrompt,
          metadata: decision.metadata,
        };
        mkdirSync(join(opts.checkpointFile, ".."), { recursive: true });
        writeFileSync(opts.checkpointFile, JSON.stringify(ckpt, null, 2));
        return {
          status: "paused",
          checkpointFile: opts.checkpointFile,
          pausePrompt: decision.pausePrompt,
          pendingCall: call,
          usage,
        };
      }
      try {
        completedResults.push({
          type: "tool_result",
          tool_use_id: call.id,
          content: opts.execute(call),
        });
      } catch (err) {
        errors += 1;
        completedResults.push({
          type: "tool_result",
          tool_use_id: call.id,
          content: (err as Error).message,
          is_error: true,
        });
      }
    }

    addResponseUsage(usage, response, calls.length, errors);
    messages.push({ role: "user", content: completedResults });
  }

  usage.ms = Math.round(performance.now() - t0);
  return { status: "completed", reason: "max_turns", answer: "", messages, usage };
}
