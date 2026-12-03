// Lesson 10d's transport probe for noodle: two copies of one steering command
// and a queued one, a drain, then a second drain standing in for a restart.
// It also checks the guard against a stale or rogue worker.
//
//   ./run replications/noodle/probe.ts
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cyan, table } from "../../kit/term.ts";
import { NoodleFileControlPlane } from "./control-plane.ts";

/** One row of 10d's transport table. */
export async function runNoodleTransportProbe(): Promise<Record<string, string | number>> {
  const dir = mkdtempSync(join(tmpdir(), "10d-transports-"));
  try {
    // `poteto/noodle`: `control.ndjson` + `O_EXCL` lock + SHA-256 ID dedupe + PID adoption
    const noodle = new NoodleFileControlPlane(join(dir, "noodle"));
    noodle.appendCommand({ id: "cmd_1", mode: "steer", text: "Narrow to Corvid Labs" });
    noodle.appendCommand({ id: "cmd_1", mode: "steer", text: "Narrow to Corvid Labs" }); // Duplicate retry
    noodle.appendCommand({ mode: "queue", text: "Summarize counts" });
    const batch1 = noodle.drainUnprocessed();
    // Simulate restart: a second drain reads `control-ack.ndjson` cursor and re-applies 0 already-acked commands
    const batchAfterRestart = noodle.drainUnprocessed();
    noodle.writeProcessRecord(process.pid, true);
    const adopted = noodle.reconcileProcess();

    return {
      transport: "noodle (control.ndjson + lock + PID)",
      "unique delivered": batch1.length,
      "replayed after restart": batchAfterRestart.length,
      "rogue/stale guard": adopted.alive
        ? `PID ${adopted.pid} adopted (stdin=${adopted.adoptedStdinSteerable})`
        : "dead",
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  console.log(cyan("\n══ noodle: control.ndjson + lock + ack cursor + PID adoption ══"));
  table([await runNoodleTransportProbe()]);
}
