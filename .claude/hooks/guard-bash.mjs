// Claude Code's PreToolUse hook on Bash (.claude/settings.json). It runs the
// same guard as Antigravity, .agents/scripts/guard-command.mjs, and passes on
// only its denials (docs/walls.md, "Where the walls run"). The guard's "allow"
// and "ask" are left out on purpose: Claude Code's own permission settings
// decide everything the guard doesn't forbid.
import { evaluateCommand } from "../../.agents/scripts/guard-command.mjs";

/**
 * The hook's stdout for one PreToolUse payload: a deny decision, or "" to
 * leave the call to the normal permission flow.
 * @param {{ tool_input?: { command?: string }, cwd?: string }} payload
 * @param {{ branch?: string | null }} [opts] for tests: skips asking git for the branch
 * @returns {string}
 */
export function hookOutput(payload, opts = {}) {
  const cmd = payload?.tool_input?.command ?? "";
  const { decision, reason } = evaluateCommand(cmd, { cwd: payload?.cwd, ...opts });
  if (decision !== "deny") return "";
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason },
  });
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  let payload;
  try {
    payload = JSON.parse(raw || "{}");
  } catch {
    // A payload we can't read is Claude Code's to report. Failing closed here
    // would block every Bash call.
    process.stderr.write("guard-bash: unreadable hook input; not checked\n");
    process.exit(0);
  }
  process.stdout.write(hookOutput(payload));
}
