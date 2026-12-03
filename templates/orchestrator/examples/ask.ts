// Example entry point for `templates/orchestrator/`:
//   ./run templates/orchestrator/examples/ask.ts "Check INV-204 and INC-19 for ops@corvid.example"
import { main } from "../../../kit/anthropic/client.ts";
import { cyan, dim } from "../../../kit/term.ts";
import { claudeOrchestrator } from "../anthropic.ts";
import { artifactsOf, commitReply, createTriageState, LEAD_SYSTEM, SPECIALISTS, validateReply } from "./triage.ts";

main(async () => {
  const prompt =
    process.argv.slice(2).join(" ") ||
    "From ops@corvid.example: Please verify whether INV-204 had any overcharge and give us the status and opened date of INC-19.";

  const { run, trace } = claudeOrchestrator({
    label: "orchestrator-triage",
    env: { kind: "triage-example" },
    system: LEAD_SYSTEM,
    specialists: SPECIALISTS,
    createState: createTriageState,
    artifactsOf,
    validateReply,
    commitReply,
  });

  const res = await run(prompt);
  for (const w of res.workerRuns) {
    console.log(dim(`worker [${w.role}] ${w.stats.turns} turns -> ${w.answer}`));
  }
  if (res.repliesSent[0]) {
    console.log(cyan(`To ${res.repliesSent[0].to}: ${res.repliesSent[0].body}`));
  }
  console.log(
    dim(
      `lead=${res.turns} turns, workers=${res.workerRuns.length}, replies=${res.repliesSent.length}, escalations=${res.escalations.length}, trace=${trace}`,
    ),
  );
});
