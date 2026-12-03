import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureWorktreeNodeModules } from "./ensure-worktree.mjs";

const SCRIPT = fileURLToPath(new URL("./ensure-worktree.mjs", import.meta.url));
const POST_CHECKOUT = fileURLToPath(new URL("../../.githooks/post-checkout", import.meta.url));

function makeRepoWithWorktree() {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "harness-wt-"));
  const main = path.join(tmp, "main");
  const wt = path.join(tmp, "wt");
  mkdirSync(main);
  execFileSync("git", ["init", "-b", "master"], { cwd: main, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: main, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: main, stdio: "ignore" });
  writeFileSync(path.join(main, ".gitignore"), "node_modules\n");
  mkdirSync(path.join(main, ".agents", "scripts"), { recursive: true });
  execFileSync("git", ["add", ".gitignore"], { cwd: main, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: main, stdio: "ignore" });
  mkdirSync(path.join(main, "node_modules", "fake-pkg"), { recursive: true });
  execFileSync("git", ["worktree", "add", "-b", "topic", wt], { cwd: main, stdio: "ignore" });
  mkdirSync(path.join(wt, ".agents"), { recursive: true });
  return { tmp, main, wt };
}

test("links main node_modules into a linked worktree (including from subdirectories) and keeps git status clean", () => {
  const { tmp, main, wt } = makeRepoWithWorktree();
  try {
    // No-op in the main checkout itself.
    assert.equal(ensureWorktreeNodeModules(main).linked, false);

    // Invoked from a subfolder (.agents/) inside the linked worktree.
    const first = ensureWorktreeNodeModules(path.join(wt, ".agents"));
    assert.equal(first.linked, true);
    assert.equal(lstatSync(path.join(wt, "node_modules")).isSymbolicLink(), true);
    assert.equal(readlinkSync(path.join(wt, "node_modules")), path.join(main, "node_modules"));

    // Idempotent on subsequent runs.
    assert.equal(ensureWorktreeNodeModules(wt).linked, false);

    // Symlink is ignored by `node_modules` in .gitignore.
    const status = execFileSync("git", ["status", "--porcelain"], { cwd: wt, encoding: "utf8" });
    assert.equal(status, "");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("CLI modes: --antigravity-hook emits {} and --dir stays silent; post-checkout ignores file checkouts ($3=0)", () => {
  const { tmp, wt } = makeRepoWithWorktree();
  try {
    // post-checkout with branch_flag=0 (file checkout) is a no-op.
    mkdirSync(path.join(wt, ".agents", "scripts"), { recursive: true });
    copyFileSync(SCRIPT, path.join(wt, ".agents", "scripts", "ensure-worktree.mjs"));
    const out0 = execFileSync("sh", [POST_CHECKOUT, "0000", "0000", "0"], { cwd: wt, encoding: "utf8" });
    assert.equal(out0, "");
    assert.equal(lstatSync(path.join(wt, "node_modules"), { throwIfNoEntry: false }), undefined);

    // post-checkout with branch_flag=1 (worktree/branch checkout) links silently.
    const out1 = execFileSync("sh", [POST_CHECKOUT, "0000", "0000", "1"], {
      cwd: wt,
      encoding: "utf8",
      env: { ...process.env, PATH: `${path.dirname(process.execPath)}:${process.env.PATH ?? ""}` },
    });
    assert.equal(out1, "");
    assert.equal(lstatSync(path.join(wt, "node_modules")).isSymbolicLink(), true);
    unlinkSync(path.join(wt, "node_modules"));

    // Antigravity SessionStart contract: JSON on stdin, "{}" on stdout.
    const agyOut = execFileSync(process.execPath, [SCRIPT, "--antigravity-hook"], {
      input: JSON.stringify({ cwd: wt }),
      encoding: "utf8",
    });
    assert.equal(agyOut, "{}");
    assert.equal(lstatSync(path.join(wt, "node_modules")).isSymbolicLink(), true);

    // Malformed stdin still emits valid "{}" JSON without crashing.
    const badOut = execFileSync(process.execPath, [SCRIPT, "--antigravity-hook"], {
      input: "not-json",
      encoding: "utf8",
    });
    assert.equal(badOut, "{}");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
