import test from "node:test";
import assert from "node:assert/strict";
import { evaluateCommand } from "./guard-command.mjs";

test("denies direct pushes to master or main", () => {
  for (const cmd of [
    "git push origin master",
    "git push -u origin main",
    "git push origin HEAD:master",
    "git push origin +HEAD:refs/heads/master",
    "git push origin :master",
    "npm test && git push origin master",
  ]) {
    const res = evaluateCommand(cmd, { branch: "lesson-09" });
    assert.equal(res.decision, "deny", `expected deny for: ${cmd}`);
  }
});

test("denies implicit git push when HEAD is on master/main", () => {
  for (const cmd of ["git push", "git push origin", "git push -u origin"]) {
    assert.equal(evaluateCommand(cmd, { branch: "master" }).decision, "deny", cmd);
    assert.equal(evaluateCommand(cmd, { branch: "main" }).decision, "deny", cmd);
    assert.equal(evaluateCommand(cmd, { branch: "lesson-09" }).decision, "allow", cmd);
  }
});

test("denies bare --force/-f and destructive git/gh commands", () => {
  for (const cmd of [
    "git push --force origin lesson-09",
    "git push -f origin lesson-09",
    "git reset --hard HEAD~1",
    "git branch -D master",
    "git clean -fd",
    "gh pr merge 17",
  ]) {
    const res = evaluateCommand(cmd, { branch: "lesson-09" });
    assert.equal(res.decision, "deny", `expected deny for: ${cmd}`);
  }
});

test("allows standard lesson, test, git feature-branch, and gh pr create commands", () => {
  for (const cmd of [
    "./run lessons/09-composition/a-subagent.ts",
    "npm test",
    "npm run check",
    "ollama list",
    "git add docs/sources.md",
    'git commit -m "lesson 09: initial scaffold"',
    "git push -u origin lesson-09",
    "git push --force-with-lease origin lesson-09",
    'gh pr create --base master --head lesson-09 --title "lesson 09" --body-file /tmp/pr.md',
    "node .agents/skills/ingest-source/scripts/check-links.mjs docs/sources.md",
  ]) {
    const res = evaluateCommand(cmd, { branch: "lesson-09" });
    assert.equal(res.decision, "allow", `expected allow for: ${cmd}`);
  }
});

test("falls back to ask for arbitrary or chained commands", () => {
  for (const cmd of [
    "rm -rf /tmp/foo",
    "curl https://example.com",
    "./run lessons/09-composition/a.ts && rm -rf /tmp/foo",
    "git status; curl https://example.com",
  ]) {
    const res = evaluateCommand(cmd, { branch: "lesson-09" });
    assert.equal(res.decision, "ask", `expected ask for: ${cmd}`);
  }
});
