// The Anthropic wiring for `templates/orchestrator/`: connects `client`,
// JSONL trace recording, prompt caching, `kit/anthropic/subagent.ts`
// (`runSubagent`, `cannotAnswerTool`, `assertCanDelegate`), and `kit/anthropic/gated.ts`.
import { client, MODEL } from "../../kit/anthropic/client.ts";
import { realModel, recording } from "../../kit/anthropic/fakes.ts";
import { allow, deny, runGated } from "../../kit/anthropic/gated.ts";
import {
  assertCanDelegate,
   type CannotAnswerText,
  cannotAnswerTool,
  runSubagent,
} from "../../kit/anthropic/subagent.ts";
import { newTraceFile, type TraceEnv } from "../../kit/anthropic/trace.ts";
import { createOrchestrator, type OrchestratorConfig, type OrchestratorRunResult } from "./agent.ts";
import { withCaching } from "./caching.ts";

export { allow, assertCanDelegate, cannotAnswerTool, deny, runGated, runSubagent };

export function claudeOrchestrator<State>(
  config: Omit<OrchestratorConfig<State>, "runSubagent" | "leadModel" | "leadModelId" | "cannotAnswerTool"> & {
    label: string;
    env: TraceEnv;
    leadModelId?: string;
    cannotAnswerText?: CannotAnswerText;
  },
): { run: (prompt: string) => Promise<OrchestratorRunResult<State>>; trace: string } {
  const { label, env, leadModelId = MODEL, cannotAnswerText, ...rest } = config;
  const trace = newTraceFile(label);
  const leadModel = withCaching(recording(realModel(client), trace, { env }));
  const run = createOrchestrator<State>({
    ...rest,
    runSubagent,
    leadModel,
    leadModelId,
    cannotAnswerTool: cannotAnswerTool(cannotAnswerText),
    recordWorkers: rest.recordWorkers ?? true,
  });
  return { run, trace };
}
