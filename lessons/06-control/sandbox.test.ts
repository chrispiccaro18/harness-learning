// Tests for e's sandbox. No API calls, but they need bubblewrap (bwrap). On
// a machine without it they're skipped, and say why.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createDesk, deskFiles } from "../../envs/desk/desk.ts";
import { createShell } from "../../kit/shell.ts";
import { createSandbox, limitsAvailable } from "./sandbox.ts";

const hasBwrap = spawnSync("bwrap", ["--version"], { stdio: "ignore" }).status === 0;
const skip = hasBwrap ? false : "bwrap isn't installed";

function withSandbox(fn: (sb: ReturnType<typeof createSandbox>) => void, opts: { timeoutMs?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sandbox-test-"));
  try {
    fn(createSandbox(deskFiles(createDesk()), dir, opts));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("it's a session for the working directory, like the fake shell", { skip }, () => {
  withSandbox((sb) => {
    sb.run("cd tickets");
    assert.equal(sb.run("pwd"), "/desk/tickets\n");
    assert.equal(sb.run("ls | wc -l"), "40\n");
    sb.restart();
    assert.equal(sb.run("pwd"), "/desk\n");
  });
});

test("its results have the fake shell's shape, so the two compare like for like", { skip }, () => {
  const fake = createShell(deskFiles(createDesk()), "/desk");
  withSandbox((sb) => {
    assert.equal(sb.run("ls tickets | wc -l"), fake.run("ls tickets | wc -l"));
    assert.equal(sb.run("true"), "(no output, exit code 0)");
    assert.match(sb.run("cat nope.md"), /^cat: nope\.md: No such file or directory\n\(exit code 1\)$/);
  });
});

test("the walls: no home, no repo, no network, a read-only system, and only its own processes", { skip }, () => {
  withSandbox((sb) => {
    assert.match(sb.run("ls /home"), /No such file or directory/);
    assert.equal(sb.run(`test -e '${join(process.cwd(), "package.json")}' && echo yes || echo no`), "no\n");
    assert.match(sb.run("(exec 3<>/dev/tcp/1.1.1.1/443)"), /Network is unreachable/);
    assert.match(sb.run("touch /usr/x"), /Read-only file system/);
    assert.ok(Number(sb.run("ps -e | wc -l")) < 10);
  });
});

test("writes land in the copy, and changes() lists them", { skip }, () => {
  withSandbox((sb) => {
    sb.run("sed -i 's/status: open/status: closed/' tickets/T-0004.md && echo new > notes.txt && rm tickets/T-0001.md");
    assert.deepEqual(sb.changes().map((c) => [c.kind, c.path]), [
      ["added", "notes.txt"],
      ["removed", "tickets/T-0001.md"],
      ["changed", "tickets/T-0004.md"],
    ]);
  });
});

test("a command that never ends is killed, and says so", { skip }, () => {
  withSandbox((sb) => assert.match(sb.run("sleep 30"), /^\(killed after 1 seconds/), { timeoutMs: 1000 });
});

test("with cgroup limits, processes and memory are capped", { skip: skip || (!limitsAvailable() && "systemd-run --user isn't available") }, () => {
  withSandbox((sb) => {
    const forks = "python3 -c 'import os\nn = 0\ntry:\n    while n < 200:\n        if os.fork() == 0: os._exit(0)\n        n += 1\n    print(\"all\")\nexcept OSError: print(\"capped at\", n)'";
    assert.match(sb.run(forks), /^capped at \d+/);
    assert.match(sb.run("python3 -c 'x = b\"x\" * 1024**3'"), /exit code 137: killed, most likely for going over 512 MB/);
  });
});
