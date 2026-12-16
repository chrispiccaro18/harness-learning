// Deterministic async race & rapid follow-up probes for 10d.
import type Anthropic from "@anthropic-ai/sdk";
import { type Model, reply } from "../../kit/anthropic/fakes.ts";
import { startSteerableRun, type SteeringMode, validateTranscript } from "./steering.ts";
import { sleep } from "./usage.ts";

function withSignedThinking(msg: Anthropic.Message, thinking: string, signature: string): Anthropic.Message {
  return {
    ...msg,
    content: [
      { type: "thinking", thinking, signature } as Anthropic.ThinkingBlock,
      ...msg.content,
    ],
  };
}

export type OfflineSteeringRow = {
  mode: SteeringMode;
  transcriptValid: boolean;
  thinkingIntact: boolean;
  deliveredCount: number;
  strandedCount: number;
  turnsUsed: number;
  note: string;
};

export async function runOfflineSteeringProbes(): Promise<{ loopRows: OfflineSteeringRow[] }> {
  const modes: SteeringMode[] = ["naive-push", "steer", "queue-racy", "queue-safe"];
  const loopRows: OfflineSteeringRow[] = [];

  for (const mode of modes) {
    let callNum = 0;
    const asyncFakeModel: Model = async (req) => {
      callNum += 1;
      const check = validateTranscript(req.messages);
      if (!check.valid) {
        throw new Error(`400 invalid_request_error: ${check.violations[0]}`);
      }
      await sleep(18);

      const rawText = JSON.stringify(req.messages);
      const hasCorvidRedirect = rawText.includes("Switch to Corvid Labs");
      const hasLateBonus = rawText.includes("Also include count");

      if (callNum === 1) {
        return withSignedThinking(
          reply({
            text: "Starting Acme Corp lookup.",
            calls: [{ name: "list_tickets", input: { customer: "Acme Corp" } }],
          }),
          "Let me inspect Acme Corp first.",
          "sig_turn_1_valid",
        );
      }

      if (!hasCorvidRedirect) {
        if (callNum === 2) {
          return withSignedThinking(
            reply({ text: "ANSWER: Acme Corp finished." }),
            "Finishing initial Acme request.",
            "sig_turn_2_valid",
          );
        }
      }

      if (hasCorvidRedirect && !hasLateBonus) {
        pushFn("Also include count.");
        await sleep(6);
        return withSignedThinking(
          reply({ text: "ANSWER: Corvid Labs pivoted." }),
          "Pivoting immediately to Corvid Labs.",
          "sig_turn_2_pivot",
        );
      }

      return withSignedThinking(
        reply({ text: "ANSWER: Corvid Labs + bonus count answered." }),
        "Answering final queued/late follow-up.",
        "sig_turn_final",
      );
    };

    let pushFn!: (text: string) => void;
    const runner = startSteerableRun({
      mode,
      model: asyncFakeModel,
      modelId: "fake",
      prompt: "List Acme Corp open bugs.",
      tools: [],
      execute: async () => {
        await sleep(20);
        return "2 tickets: T-0004, T-0019";
      },
      onToolStart: () => {
        pushFn("Switch to Corvid Labs immediately.");
        setTimeout(() => pushFn("Only include open bugs."), 5);
      },
    });
    pushFn = runner.pushUserFollowUp;

    const out = await runner.done;
    loopRows.push({
      mode,
      transcriptValid: out.validation.valid,
      thinkingIntact: out.validation.thinkingBlocksPreserved,
      deliveredCount: out.deliveredFollowUps.length,
      strandedCount: out.strandedFollowUps.length,
      turnsUsed: out.usage.turns,
      note: out.apiError
        ? "400 broken tool_use->tool_result adjacency"
        : out.strandedFollowUps.length > 0
          ? `stranded ${out.strandedFollowUps.length} late msg on loop exit`
          : mode === "steer"
            ? "pivoted after turn 1 + drained late arrival"
            : "finished task 1, then drained all queued msgs",
    });
  }

  return { loopRows };
}
