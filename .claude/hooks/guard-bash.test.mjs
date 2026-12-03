import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { hookOutput } from "./guard-bash.mjs";

const bash = (command) => ({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command } });

test("passes on the guard's denials in Claude Code's format", () => {
  const out = JSON.parse(hookOutput(bash("gh pr edit 41 --add-label walls-change"), { branch: "walls-0c" }));
  assert.equal(out.hookSpecificOutput.hookEventName, "PreToolUse");
  assert.equal(out.hookSpecificOutput.permissionDecision, "deny");
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /repo owner/);
});

test("stays silent on everything else, so normal permissions decide", () => {
  for (const command of ["git status", "npm test", "rm -rf /tmp/x", "curl https://example.com"]) {
    assert.equal(hookOutput(bash(command), { branch: "walls-0c" }), "", command);
  }
});

test("runs as a hook: JSON on stdin, decision on stdout, and no output for an unreadable payload", () => {
  const script = fileURLToPath(new URL("./guard-bash.mjs", import.meta.url));
  const run = (input) => execFileSync(process.execPath, [script], { input, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"] });
  assert.match(run(JSON.stringify(bash("git push --no-verify origin x"))), /"permissionDecision":"deny"/);
  assert.equal(run(JSON.stringify(bash("ls"))), "");
  assert.equal(run("not json"), "");
});
