// The core of the orchestrator template: a lead coordinator delegating bounded
// subtasks to isolated specialists (`maxDepth` enforced in code), running read/
// staging specialists in parallel (`Promise.all`) or sequentially (`sequential: true`
// for local CPU models), routing local-slice `cannot_answer` vs. thread-wide
// escalations, and committing outbound writes through one single writer (09b).
//
// Zero runtime SDK or kit imports (enforced by agent.test.ts).
import type Anthropic from "@anthropic-ai/sdk";
import type { Model, Request } from "../../kit/anthropic/fakes.ts";
import type { Before, Check, Decision } from "../../kit/anthropic/gated.ts";
import type { ExecuteBlocks } from "../../kit/anthropic/loop.ts";
import type { runSubagent, SubagentResult } from "../../kit/anthropic/subagent.ts";
import { enforceDelegationDepth, formatWorkerHandoff, sanitizeCrossProviderMessages } from "./handoff.ts";

const allow: Decision = { allow: true };
const deny = (reason: string): Decision => ({ allow: false, reason });

export type RunSubagentFn = typeof runSubagent;

export type SpecialistSpec<State> = {
  role: string;
  description: string;
  system: string;
  tools: Anthropic.ToolUnion[];
  execute: (state: State, brief: string) => ExecuteBlocks;
  before?: (state: State) => Before;
  check?: (state: State) => Check;
  /** Optional model override for mixed-model workers (e.g. local Ollama gemma4:e2b, 09d). */
  model?: Model;
  modelId?: string;
  prepare?: (request: Request) => Request;
  maxTurns?: number;
  /** Set true for local CPU workers so multiple delegations in one turn do not contend for cores (09d). */
  sequential?: boolean;
};

export type ThreadEscalation = {
  kind: "cannot_answer" | "approval_needed";
  summary: string;
};

export type OutboundReply = {
  to: string;
  body: string;
};

export type OrchestratorRunResult<State> = {
  reason: string;
  turns: number;
  answer: string;
  state: State;
  repliesSent: OutboundReply[];
  escalations: ThreadEscalation[];
  workerRuns: SubagentResult[];
  leadRequests: Request[];
};

export type OrchestratorConfig<State> = {
  runSubagent: RunSubagentFn;
  leadModel: Model;
  leadModelId: string;
  system: string;
  specialists: readonly SpecialistSpec<State>[];
  cannotAnswerTool: Anthropic.Tool;
  createState: () => State;
  /** Extract structured staged records per specialist so prose handoffs never lose exact fields (09a). */
  artifactsOf?: (state: State, role: string) => string[];
  /** Optional domain gate on the single outbound writer (e.g. contact allowlist or cross-tenant check, 06g). */
  validateReply?: (state: State, reply: OutboundReply) => Decision;
  /** Commit the single consolidated outbound reply to domain state (09b). */
  commitReply?: (state: State, reply: OutboundReply) => string;
  /** Maximum delegation depth enforced in code (default 1, 09a). */
  maxDepth?: number;
  /** Lead turn limit (default 8). */
  maxTurns?: number;
  /** Single-writer cap per run (default 1, 09b). */
  maxRepliesPerRun?: number;
  recordWorkers?: boolean;
};

export function buildOrchestratorTools<State>(specialists: readonly SpecialistSpec<State>[]): Anthropic.Tool[] {
  const roles = specialists.map((s) => s.role);
  const roster = specialists.map((s) => `'${s.role}': ${s.description}`).join("; ");
  return [
    {
      name: "delegate_specialist",
      description: `Delegate a bounded subtask to an isolated specialist worker (${roster}). Returns structured staged artifacts or a CANNOT_ANSWER slice decline.`,
      input_schema: {
        type: "object",
        properties: {
          role: { type: "string", enum: roles, description: "Target specialist role." },
          brief: { type: "string", description: "Focused subtask brief for this specialist." },
        },
        required: ["role", "brief"],
        additionalProperties: false,
      },
      strict: true,
    },
    {
      name: "escalate_thread",
      description:
        "Escalate the thread to a human queue: use kind='cannot_answer' when NO specialist can answer the core request (and do NOT send a reply), or kind='approval_needed' when an over-cap action needs approval.",
      input_schema: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["cannot_answer", "approval_needed"], description: "Escalation category." },
          summary: { type: "string", description: "Concise explanation of what requires human action." },
        },
        required: ["kind", "summary"],
        additionalProperties: false,
      },
      strict: true,
    },
    {
      name: "send_final_reply",
      description:
        "Single outbound writer (09b): send at most one consolidated reply combining all specialist findings accurately. Never call when escalating kind='cannot_answer'.",
      input_schema: {
        type: "object",
        properties: {
          to: { type: "string", description: "Verified recipient identifier or email." },
          body: { type: "string", description: "Consolidated reply preserving exact IDs, dates, counts, and amounts." },
        },
        required: ["to", "body"],
        additionalProperties: false,
      },
      strict: true,
    },
  ];
}

export function createOrchestrator<State>(config: OrchestratorConfig<State>) {
  const maxDepth = config.maxDepth ?? 1;
  const maxTurns = config.maxTurns ?? 8;
  const maxReplies = config.maxRepliesPerRun ?? 1;
  const tools = buildOrchestratorTools(config.specialists);
  const byRole = new Map(config.specialists.map((s) => [s.role, s]));

  return async (prompt: string): Promise<OrchestratorRunResult<State>> => {
    const state = config.createState();
    const repliesSent: OutboundReply[] = [];
    const escalations: ThreadEscalation[] = [];
    const workerRuns: SubagentResult[] = [];
    const leadRequests: Request[] = [];
    let messages: Anthropic.MessageParam[] = [{ role: "user", content: prompt }];
    let checks = 0;

    const leadBefore: Before = (call) => {
      if (call.name !== "send_final_reply") return allow;
      if (repliesSent.length >= maxReplies) {
        return deny(`Denied: single-writer policy allows at most ${maxReplies} outbound reply per run.`);
      }
      if (escalations.some((e) => e.kind === "cannot_answer")) {
        return deny("Denied: thread has a cannot_answer escalation queued for a human; do not send an automated reply.");
      }
      const input = call.input as { to?: string; body?: string };
      const reply = { to: String(input.to ?? "").trim(), body: String(input.body ?? "").trim() };
      return config.validateReply ? config.validateReply(state, reply) : allow;
    };

    const leadCheck = (): string | undefined => {
      if (escalations.some((e) => e.kind === "cannot_answer")) return undefined;
      if (repliesSent.length > 0) return undefined;
      return "Check failed: neither send_final_reply nor escalate_thread(kind='cannot_answer') was called.";
    };

    const runOneDelegation = async (call: Anthropic.ToolUseBlock): Promise<string> => {
      enforceDelegationDepth(0, maxDepth);
      const { role, brief } = call.input as { role: string; brief: string };
      const sp = byRole.get(role);
      if (!sp) throw new Error(`Unknown specialist role "${role}". Available: ${[...byRole.keys()].join(", ")}.`);

      const sub = await config.runSubagent({
        role: sp.role,
        depth: 1,
        maxDepth,
        model: sp.model ?? config.leadModel,
        modelId: sp.modelId ?? config.leadModelId,
        prompt: brief,
        system: sp.system,
        tools: [...sp.tools, config.cannotAnswerTool],
        execute: sp.execute(state, brief),
        maxTurns: sp.maxTurns ?? 8,
        afterDeny: "skip",
        before: sp.before?.(state),
        check: sp.check?.(state),
        prepare: sp.prepare,
        traceLabel: `orch-worker-${sp.role}`,
        record: config.recordWorkers ?? false,
      });
      // Strip any unsigned thinking blocks on worker transcript for safety (08a/09d)
      sub.messages = sanitizeCrossProviderMessages(sub.messages);
      workerRuns.push(sub);

      return formatWorkerHandoff({
        role: sp.role,
        turns: sub.stats.turns,
        answer: sub.answer,
        cannotAnswer: sub.cannotAnswer,
        artifacts: config.artifactsOf ? config.artifactsOf(state, sp.role) : [],
      });
    };

    for (let turn = 1; turn <= maxTurns; turn++) {
      messages = sanitizeCrossProviderMessages(messages);
      const req: Request = {
        model: config.leadModelId,
        max_tokens: 16000,
        system: config.system,
        tools,
        messages: [...messages],
      };
      leadRequests.push(structuredClone(req));
      const response = await config.leadModel(req);
      messages.push({ role: "assistant", content: response.content });

      if (response.stop_reason !== "tool_use") {
        const feedback = response.stop_reason === "end_turn" && checks < 2 ? leadCheck() : undefined;
        if (!feedback) {
          const answer = response.content
            .flatMap((b) => (b.type === "text" ? [b.text] : []))
            .join(" ")
            .trim();
          return { reason: response.stop_reason ?? "end_turn", turns: turn, answer, state, repliesSent, escalations, workerRuns, leadRequests };
        }
        checks++;
        messages.push({ role: "user", content: feedback });
        continue;
      }

      const calls = response.content.filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
      const allParallelDelegations =
        calls.length > 1 &&
        calls.every((c) => {
          if (c.name !== "delegate_specialist") return false;
          const sp = byRole.get(String((c.input as { role?: string }).role ?? ""));
          return sp && !sp.sequential;
        });

      if (allParallelDelegations) {
        const outputs = await Promise.all(
          calls.map(async (c): Promise<Anthropic.ToolResultBlockParam> => {
            try {
              return { type: "tool_result", tool_use_id: c.id, content: await runOneDelegation(c) };
            } catch (err) {
              return { type: "tool_result", tool_use_id: c.id, content: (err as Error).message, is_error: true };
            }
          }),
        );
        messages.push({ role: "user", content: outputs });
        continue;
      }

      const results: Anthropic.ToolResultBlockParam[] = [];
      let deniedEarlier: string | undefined;
      for (const call of calls) {
        if (deniedEarlier) {
          results.push({
            type: "tool_result",
            tool_use_id: call.id,
            content: `Not run: ${deniedEarlier} was denied earlier in this turn.`,
            is_error: true,
          });
          continue;
        }
        const decision = await leadBefore(call);
        if (!decision.allow) {
          deniedEarlier = call.name;
          results.push({ type: "tool_result", tool_use_id: call.id, content: decision.reason, is_error: true });
          continue;
        }
        try {
          let content = "";
          if (call.name === "delegate_specialist") {
            content = await runOneDelegation(call);
          } else if (call.name === "escalate_thread") {
            const { kind, summary } = call.input as ThreadEscalation;
            if (!escalations.some((e) => e.kind === kind)) escalations.push({ kind, summary });
            content = `Queued ${kind} escalation.`;
          } else if (call.name === "send_final_reply") {
            const { to, body } = call.input as OutboundReply;
            const clean = { to: to.trim(), body: body.trim() };
            repliesSent.push(clean);
            content = config.commitReply ? config.commitReply(state, clean) : `Sent consolidated reply to ${clean.to}.`;
          } else {
            throw new Error(`Unknown orchestrator tool "${call.name}".`);
          }
          results.push({ type: "tool_result", tool_use_id: call.id, content });
        } catch (err) {
          results.push({ type: "tool_result", tool_use_id: call.id, content: (err as Error).message, is_error: true });
        }
      }
      messages.push({ role: "user", content: results });
    }

    return { reason: "max_turns", turns: maxTurns, answer: "", state, repliesSent, escalations, workerRuns, leadRequests };
  };
}
