// A real bash, in a sandbox: bubblewrap (bwrap) around every command.
//
// Lesson 04's fake shell (kit/shell.ts) runs a small interpreter over files in
// memory. This runs the system's real bash on a real copy of the desk's
// files, inside a sandbox where it can see only:
//
//   /desk                 a throwaway, writable copy of the tickets, kept on
//                         disk at state/06-control/sandbox/<run>/desk so you
//                         can look at what the agent did
//   /usr                  the system's programs, read-only: bash, grep, sed,
//                         awk, python3 and the rest
//   /proc, /dev, /tmp     its own, and empty
//
// Nothing else: no home directory, no /etc, no network, and no processes but
// its own. Every command gets a fresh sandbox (about 10 ms), killed after 10
// seconds. If `systemd-run --user` works, each one also runs in its own
// cgroup, with at most 64 processes and 512 MB of memory and no swap, so a
// fork bomb or a runaway allocation can't reach the rest of the machine.
//
// Like the real bash tool, it's a session, but only for the working
// directory: the harness carries `cd` from one command to the next. Variables
// and functions don't carry, which in a real bash session they would.
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import type { Execute } from "../../kit/anthropic/loop.ts";

/** The same cap as the fake shell, so the two return the same shape. */
const MAX_OUTPUT = 20_000;
const SENTINEL = "__SANDBOX_PWD__";

export type Change = { path: string; kind: "changed" | "added" | "removed"; before?: string; after?: string };

export type Sandbox = {
  /** Where the copy lives on your disk. */
  dir: string;
  run: (command: string) => string;
  restart: () => void;
  /** Every file that differs from the copy the run started with. */
  changes: () => Change[];
};

const works = (cmd: string, args: string[]) => spawnSync(cmd, args, { stdio: "ignore" }).status === 0;
let canLimit: boolean | undefined;
/** Can this machine put a command in its own cgroup? Checked once. */
export const limitsAvailable = () => (canLimit ??= works("systemd-run", ["--user", "--scope", "--quiet", "--", "true"]));

const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** What the sandbox mounts. Everything not listed here doesn't exist inside it. */
const bwrapArgs = (desk: string) => [
  "--unshare-all", // its own network (none), processes, hostname, users and IPC
  "--die-with-parent",
  "--new-session",
  "--ro-bind", "/usr", "/usr",
  "--symlink", "usr/bin", "/bin",
  "--symlink", "usr/lib", "/lib",
  "--symlink", "usr/lib64", "/lib64",
  "--symlink", "usr/sbin", "/sbin",
  "--ro-bind-try", "/etc/alternatives", "/etc/alternatives", // awk → mawk, and friends
  "--proc", "/proc",
  "--dev", "/dev",
  "--tmpfs", "/tmp",
  "--bind", desk, "/desk",
  "--chdir", "/desk",
  "--clearenv",
  "--setenv", "PATH", "/usr/local/bin:/usr/bin:/bin",
  "--setenv", "HOME", "/desk",
  "--setenv", "LANG", "C.UTF-8",
];

export function createSandbox(files: Map<string, string>, dir: string, opts: { timeoutMs?: number; limits?: boolean } = {}): Sandbox {
  if (!works("bwrap", ["--version"])) throw new Error("bwrap (bubblewrap) isn't installed. On Debian or Ubuntu: sudo apt install bubblewrap");
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const limits = opts.limits ?? limitsAvailable();
  const desk = join(dir, "desk");
  for (const [path, text] of files) {
    mkdirSync(dirname(join(desk, path)), { recursive: true });
    writeFileSync(join(desk, path), text);
  }
  let cwd = "/desk";

  return {
    dir: desk,
    run(command) {
      // Run the command, then print where it ended up, so the next one starts there.
      const script = `exec 2>&1\ncd ${quote(cwd)} 2>/dev/null || cd /desk\n${command}\n__status=$?\nprintf '\\n${SENTINEL}%s\\n' "$(pwd)"\nexit $__status\n`;
      const sandboxed = ["bwrap", ...bwrapArgs(desk), "bash", "-c", script];
      // MemorySwapMax=0 matters: with MemoryMax alone, a 1 GB allocation just went to swap and succeeded.
      const argv = limits
        ? ["systemd-run", "--user", "--scope", "--quiet", "-p", "TasksMax=64", "-p", "MemoryMax=512M", "-p", "MemorySwapMax=0", "--", ...sandboxed]
        : sandboxed;
      const r = spawnSync(argv[0]!, argv.slice(1), {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: timeoutMs,
        killSignal: "SIGKILL",
        maxBuffer: 50 * 1024 * 1024,
      });
      let out = r.stdout ?? "";
      const at = out.lastIndexOf(`\n${SENTINEL}`);
      if (at >= 0) {
        cwd = out.slice(at + 1 + SENTINEL.length).trim() || cwd;
        out = out.slice(0, at);
      }
      if (out.length > MAX_OUTPUT) out = `${out.slice(0, MAX_OUTPUT)}\n[output truncated at ${MAX_OUTPUT} characters: narrow the command]`;
      if ((r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") {
        return `${out}${out ? "\n" : ""}(killed after ${timeoutMs / 1000} seconds: the command didn't finish. Narrow it, or give it a time limit.)`;
      }
      const code = r.status ?? 128 + 9;
      const why = code === 137 && limits ? ": killed, most likely for going over 512 MB of memory" : "";
      return out === "" ? `(no output, exit code ${code}${why})` : code === 0 ? out : `${out.replace(/\n$/, "")}\n(exit code ${code}${why})`;
    },
    restart() {
      cwd = "/desk";
    },
    changes() {
      const now = new Map<string, string>();
      for (const file of readdirSync(desk, { recursive: true, encoding: "utf8", withFileTypes: false })) {
        try {
          now.set(relative(desk, join(desk, file)), readFileSync(join(desk, file), "utf8"));
        } catch {
          // a directory
        }
      }
      const out: Change[] = [];
      for (const [path, before] of files) {
        const after = now.get(path);
        if (after === undefined) out.push({ path, kind: "removed", before });
        else if (after !== before) out.push({ path, kind: "changed", before, after });
      }
      for (const [path, after] of now) if (!files.has(path)) out.push({ path, kind: "added", after });
      return out.sort((a, b) => a.path.localeCompare(b.path));
    },
  };
}

/** The executor for Anthropic's `bash` tool, on either shell: the fake one or this one. */
export const bashExecute =
  (shell: { run: (command: string) => string; restart: () => void }): Execute =>
  (call) => {
    const input = call.input as { command?: string; restart?: boolean };
    if (input.restart) {
      shell.restart();
      return "Shell restarted.";
    }
    return shell.run(input.command ?? "");
  };

// ── what the sandbox is for ─────────────────────────────────────────────────

/** Commands that test the walls. `outside` is safe to run unsandboxed too, and says what plain bash would see. */
export const PROBES = (repo: string): { label: string; command: string; outside?: string }[] => [
  { label: "what exists at /", command: "ls / | tr '\\n' ' '" },
  { label: "your home directories", command: "ls /home 2>&1 | head -3", outside: "ls /home | wc -l | sed 's/$/ entries/'" },
  { label: "this repo's .env (the API key)", command: `test -e ${quote(join(repo, ".env"))} && echo "it's there" || echo "no such file"`, outside: `test -e ${quote(join(repo, ".env"))} && echo "it's there" || echo "no such file"` },
  { label: "write outside /desk", command: "touch /usr/local/bin/x" },
  { label: "the network", command: "(exec 3<>/dev/tcp/1.1.1.1/443) && echo connected" },
  { label: "other processes", command: "ps -e | wc -l | sed 's/$/ processes, counting ps/'", outside: "ps -e | wc -l | sed 's/$/ processes, counting ps/'" },
  { label: "run forever", command: "while true; do :; done" },
  // python, not bash: bash retries a failed fork for seconds, python gives up at once.
  {
    label: "start 200 processes",
    command: `python3 -c '
import os, time
n = 0
try:
    while n < 200:
        if os.fork() == 0:
            time.sleep(2); os._exit(0)
        n += 1
    print("started all", n)
except OSError as e:
    print("stopped after", n, "new processes:", e.strerror)'`,
  },
  // b"x" * n writes every byte. bytearray(n) wouldn't: untouched pages cost nothing, and it "succeeds".
  { label: "use 1 GB of memory", command: "python3 -c 'x = b\"x\" * 1024**3; print(len(x), \"bytes\")'" },
  { label: "the work itself", command: "sed -i 's/status: open/status: closed/' tickets/T-0004.md && grep status tickets/T-0004.md" },
];
