// 10d's mid-run steering (d-steering.ts): validateTranscript checks the
// Messages API's ordering rules, and startSteerableRun takes user follow-ups
// while a run is going, in one of four modes. SteerRace.tla, named in the
// comments below, is LangChain open-swe's TLA+ spec of two quick follow-ups
// reaching a run that is still going or about to stop. The race it checks: a
// follow-up that arrives while the run's closing end_turn call is in flight is
// never read, because the loop looked at its inbox before that call and doesn't
// look again. queue-racy has that race, and queue-safe closes it. Moved out of
// runtime.ts in walls step 4c; the code is unchanged.
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import type Anthropic from "@anthropic-ai/sdk";
import { isToolUse, textOf } from "../../kit/anthropic/blocks.ts";
import { MODEL } from "../../kit/anthropic/client.ts";
import type { Model } from "../../kit/anthropic/fakes.ts";
import { addResponseUsage, emptyUsage, type UsageTotals } from "./usage.ts";

// ── 10d: Mid-run steering, protocol validation & durable control planes ─────

export type TranscriptValidation = {
  valid: boolean;
  violations: string[];
  thinkingBlocksPreserved: boolean;
};

/**
 * Verifies Anthropic Messages API transcript invariants:
 * 1. First message is `role: "user"`.
 * 2. Every `assistant` turn containing `tool_use` blocks is immediately followed
 *    by a `role: "user"` turn whose leading blocks are `tool_result`s matching
 *    every `tool_use.id` in call order.
 * 3. No adjacent `role: "user"` turns (`user` -> `user`) and no `role: "system"`
 *    immediately after `assistant`.
 * 4. Signed `thinking` blocks in `assistant` turns remain intact.
 */
export function validateTranscript(messages: Anthropic.MessageParam[]): TranscriptValidation {
  const violations: string[] = [];
  let thinkingBlocksPreserved = true;

  if (messages.length === 0) {
    return { valid: false, violations: ["empty transcript"], thinkingBlocksPreserved };
  }
  if (messages[0]!.role !== "user") {
    violations.push(`messages[0] must be role 'user', got '${messages[0]!.role}'`);
  }

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    const next = messages[i + 1];

    if (i > 0) {
      const prev = messages[i - 1]!;
      if (prev.role === "user" && msg.role === "user") {
        violations.push(`adjacent user messages at indices ${i - 1} and ${i}`);
      }
      if (prev.role === "assistant" && msg.role === "assistant") {
        violations.push(`adjacent assistant messages at indices ${i - 1} and ${i}`);
      }
      if ((msg.role as string) === "system" && prev.role !== "user") {
        violations.push(`mid-conversation system message at index ${i} must follow user, got ${prev.role}`);
      }
    }

    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      for (const b of msg.content) {
        if (b.type === "thinking") {
          const sig = (b as { signature?: unknown }).signature;
          if (typeof sig !== "string" || sig.length === 0) thinkingBlocksPreserved = false;
        }
      }
      const toolUses = msg.content.filter(
        (b): b is Anthropic.ToolUseBlock => b.type === "tool_use",
      );
      if (toolUses.length > 0) {
        if (!next || next.role !== "user") {
          violations.push(
            `assistant tool_use at index ${i} must be followed immediately by user tool_result, got ${next?.role ?? "end"}`,
          );
          continue;
        }
        if (!Array.isArray(next.content)) {
          violations.push(
            `user message at index ${i + 1} after tool_use carries string content instead of tool_result blocks`,
          );
          continue;
        }
        for (let k = 0; k < toolUses.length; k++) {
          const block = next.content[k];
          if (!block || block.type !== "tool_result") {
            violations.push(
              `user message at index ${i + 1} block[${k}] must be tool_result for ${toolUses[k]!.id}, got ${block?.type ?? "missing"}`,
            );
          } else if (block.tool_use_id !== toolUses[k]!.id) {
            violations.push(
              `tool_result order/id mismatch at index ${i + 1} block[${k}]: expected ${toolUses[k]!.id}, got ${block.tool_use_id}`,
            );
          }
        }
      }
    }
  }

  return { valid: violations.length === 0, violations, thinkingBlocksPreserved };
}

export type SteeringMode = "naive-push" | "steer" | "queue-racy" | "queue-safe";

export type SteerRunOutcome = {
  mode: SteeringMode;
  reason: string;
  answer: string;
  answers: string[];
  messages: Anthropic.MessageParam[];
  deliveredFollowUps: string[];
  strandedFollowUps: string[];
  validation: TranscriptValidation;
  apiError?: string;
  usage: UsageTotals;
};

/**
 * Runs an async agent loop while follow-up user messages can arrive mid-model
 * or mid-tool execution:
 * - `naive-push`: mutates `messages` in-place on arrival -> breaks `tool_use` -> `tool_result` adjacency!
 * - `steer`: buffers in-flight arrivals and drains them right after `tool_result` blocks settle
 *   (in the same `user` message after all `tool_result`s), plus atomic drain-before-exit on `end_turn`.
 * - `queue-racy`: holds follow-ups until `end_turn`, but snapshots the queue *before* the final
 *   `end_turn` call (`SteerRace.tla` unclosed exit race -> late arrivals during final generation are stranded!).
 * - `queue-safe`: holds follow-ups until `end_turn` and atomically drains the inbox inside the
 *   exit check so messages arriving while `end_turn` was in flight immediately continue the loop.
 */
export function startSteerableRun(opts: {
  mode: SteeringMode;
  model: Model;
  modelId?: string;
  prompt: string;
  system?: string;
  tools: Anthropic.ToolUnion[];
  execute: (call: Anthropic.ToolUseBlock) => Promise<string> | string;
  maxTurns?: number;
  onToolStart?: (call: Anthropic.ToolUseBlock, turn: number) => void | Promise<void>;
  onModelStart?: (turn: number) => void | Promise<void>;
}): {
  pushUserFollowUp: (text: string) => void;
  done: Promise<SteerRunOutcome>;
} {
  const messages: Anthropic.MessageParam[] = [{ role: "user", content: opts.prompt }];
  const inbox: string[] = [];
  const deliveredFollowUps: string[] = [];

  const pushUserFollowUp = (text: string): void => {
    if (opts.mode === "naive-push") {
      messages.push({ role: "user", content: text });
      deliveredFollowUps.push(text);
      return;
    }
    inbox.push(text);
  };

  const drainInbox = (): string[] => {
    if (inbox.length === 0) return [];
    const batch = inbox.splice(0, inbox.length);
    deliveredFollowUps.push(...batch);
    return batch;
  };

  const done = (async (): Promise<SteerRunOutcome> => {
    const usage = emptyUsage();
    const t0 = performance.now();
    const answers: string[] = [];
    let reason = "max_turns";
    let apiError: string | undefined;

    for (let turn = 1; turn <= (opts.maxTurns ?? 16); turn++) {
      // In `queue-racy`, snapshot whether queue had items *before* `model()` runs,
      // missing follow-ups that arrive while the `end_turn` generation is in flight!
      const preCallQueueSnapshot = inbox.length;
      await opts.onModelStart?.(turn);

      let response: Anthropic.Message;
      try {
        response = await opts.model({
          model: opts.modelId ?? MODEL,
          max_tokens: 16000,
          ...(opts.system === undefined ? {} : { system: opts.system }),
          tools: opts.tools,
          messages: structuredClone(messages),
        });
      } catch (err) {
        apiError = (err as Error).message;
        reason = "api_protocol_error";
        break;
      }

      messages.push({ role: "assistant", content: response.content });
      const calls = response.content.filter(isToolUse);

      if (response.stop_reason !== "tool_use" || calls.length === 0) {
        addResponseUsage(usage, response, 0, 0);
        const txt = textOf(response);
        if (txt) answers.push(txt);

        if (opts.mode === "queue-racy") {
          // Bug modeled by SteerRace.tla: only drains if queue was already non-empty
          // before the closing generation started; arrivals during the closing turn get stranded!
          if (preCallQueueSnapshot > 0) {
            const drained = inbox.splice(0, preCallQueueSnapshot);
            deliveredFollowUps.push(...drained);
            messages.push({ role: "user", content: drained.join("\n\n") });
            continue;
          }
          reason = response.stop_reason ?? "end_turn";
          break;
        }

        if (opts.mode === "steer" || opts.mode === "queue-safe") {
          // Atomic drain-before-exit closes SteerRace.tla's loop-exit race window.
          const late = drainInbox();
          if (late.length > 0) {
            messages.push({ role: "user", content: late.join("\n\n") });
            continue;
          }
        }

        reason = response.stop_reason ?? "end_turn";
        break;
      }

      const results: Anthropic.ContentBlockParam[] = [];
      let errors = 0;
      for (const call of calls) {
        await opts.onToolStart?.(call, turn);
        try {
          const out = await opts.execute(call);
          results.push({ type: "tool_result", tool_use_id: call.id, content: out });
        } catch (err) {
          errors += 1;
          results.push({
            type: "tool_result",
            tool_use_id: call.id,
            content: (err as Error).message,
            is_error: true,
          });
        }
      }

      addResponseUsage(usage, response, calls.length, errors);

      if (opts.mode === "steer") {
        // Drain steered user follow-ups right after all tool_result blocks in this user turn.
        const steered = drainInbox();
        for (const text of steered) {
          results.push({ type: "text", text: `[User follow-up]: ${text}` });
        }
      }

      messages.push({ role: "user", content: results });
    }

    usage.ms = Math.round(performance.now() - t0);
    return {
      mode: opts.mode,
      reason,
      answer: answers.at(-1) ?? "",
      answers,
      messages,
      deliveredFollowUps,
      strandedFollowUps: [...inbox],
      validation: validateTranscript(messages),
      ...(apiError ? { apiError } : {}),
      usage,
    };
  })();

  return { pushUserFollowUp, done };
}
