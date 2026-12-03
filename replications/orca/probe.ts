// Lesson 10d's transport probe for orca: two copies of one steering command
// and a queued one, a drain, then a second drain standing in for a restart.
// It also checks the guard against a stale or rogue worker.
//
//   ./run replications/orca/probe.ts
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cyan, table } from "../../kit/term.ts";
import { OrcaDispatchMailbox } from "./mailbox.ts";

/** One row of 10d's transport table. */
export async function runOrcaTransportProbe(): Promise<Record<string, string | number>> {
  const dir = mkdtempSync(join(tmpdir(), "10d-transports-"));
  try {
    // `stablyai/orca`: SQLite `dispatches` + `mailbox` + strict pane-identity completion authority
    const orca = new OrcaDispatchMailbox(join(dir, "orca.sqlite"));
    orca.createDispatch("disp_1", "pane_main");
    orca.sendMail({ dispatchId: "disp_1", msgId: "m_1", mode: "steer", text: "Narrow to Corvid Labs" });
    orca.sendMail({ dispatchId: "disp_1", msgId: "m_1", mode: "steer", text: "Narrow to Corvid Labs" }); // Dup
    orca.sendMail({ dispatchId: "disp_1", msgId: "m_2", mode: "queue", text: "Summarize counts" });
    const mail1 = orca.drainMail("disp_1", "pane_main");
    const mailAfterRestart = orca.drainMail("disp_1", "pane_main");

    let rogueBlocked = false;
    try {
      orca.settleDispatch("disp_1", "pane_stale_retry", "wrong pane completion");
    } catch {
      rogueBlocked = true;
    }
    orca.settleDispatch("disp_1", "pane_main", "completed cleanly");
    orca.close();

    return {
      transport: "orca (SQLite Dispatch/Mailbox + pane ID)",
      "unique delivered": mail1.length,
      "replayed after restart": mailAfterRestart.length,
      "rogue/stale guard": rogueBlocked ? "blocked wrong paneId settlement" : "MISSED",
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  console.log(cyan("\n══ orca: SQLite Dispatch / Mailbox + pane authority ══"));
  table([await runOrcaTransportProbe()]);
}
