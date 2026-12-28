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
    "GIT_SSH_COMMAND=ssh git push origin master",
    "git -C . push origin master",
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
    "npm run walls",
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

test("denies ways around the walls: skipped hooks, labels, rulesets and branch protection", () => {
  for (const cmd of [
    "git push --no-verify origin lesson-09",
    "git commit --no-verify -m wip",
    "git commit -nm wip",
    "git -C . commit -nm wip",
    "git -C . config core.hooksPath /dev/null",
    "npm test && git push --no-verify",
    "git config core.hooksPath /dev/null",
    "git config --local core.hooksPath .githooks",
    "git config --unset core.hooksPath",
    "git -c core.hooksPath=/dev/null push origin lesson-09",
    "gh pr edit 41 --add-label walls-change",
    "gh pr edit 41 --remove-label=kit-reviewed",
    "gh issue edit 3 --add-label big-slice",
    'gh pr create --title "x" --label walls-change',
    "gh pr create -l big-slice --fill",
    "gh label create walls-change",
    "gh label delete big-slice --yes",
    "gh api repos/o/r/issues/41/labels -f 'labels[]=walls-change'",
    "gh api -X POST repos/o/r/rulesets --input .github/rulesets/master.json",
    "gh api --method=PUT repos/o/r/rulesets/12",
    "gh api -XDELETE repos/o/r/rulesets/12",
    "gh api repos/o/r/branches/master/protection -X PUT --input p.json",
    "GH_TOKEN=x gh api -X DELETE /repos/o/r/branches/master/protection",
    "gh api -X PUT repos/o/r/actions/permissions -F enabled=false",
    "gh api repos/o/r/actions/policies --input policy.json",
    `gh api graphql -f query='mutation { addLabelsToLabelable(input: {labelableId: "x", labelIds: ["y"]}) { clientMutationId } }'`,
  ]) {
    const res = evaluateCommand(cmd, { branch: "lesson-09" });
    assert.equal(res.decision, "deny", `expected deny for: ${cmd}`);
  }
});

test("still lets agents read labels, rulesets and hooks settings, and push with hooks on", () => {
  for (const cmd of [
    "git push -u origin lesson-09",
    "git config --get core.hooksPath",
    "gh label list",
    "gh pr view 41 --json labels",
    "gh api repos/o/r/rulesets",
    "gh api repos/o/r/rulesets/12 --jq .rules",
    "gh api repos/o/r/branches/master/protection",
    "gh api repos/o/r/labels --paginate",
    "gh api repos/o/r/actions/permissions",
    "gh api repos/o/r/pulls/41/files -f per_page=100 -X GET",
    `gh api graphql -f query='query { repository(owner: "o", name: "r") { labels(first: 5) { nodes { name } } } }'`,
  ]) {
    const res = evaluateCommand(cmd, { branch: "lesson-09" });
    assert.notEqual(res.decision, "deny", `expected no deny for: ${cmd} (${res.reason})`);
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
