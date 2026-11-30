import { execFileSync } from "node:child_process";

const PROTECTED_BRANCHES = new Set(["master", "main"]);

/**
 * Resolve current git branch for `cwd`, or null if unavailable.
 * @param {string | undefined} cwd
 * @returns {string | null}
 */
export function currentBranch(cwd) {
  if (!cwd) return null;
  try {
    return execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

/**
 * Split a simple shell command into tokens (respecting single/double quotes)
 * for inspection. Does not execute anything.
 * @param {string} cmd
 * @returns {string[]}
 */
function tokenize(cmd) {
  const tokens = [];
  const re = /'([^']*)'|"([^"]*)"|(\S+)/g;
  let m;
  while ((m = re.exec(cmd)) !== null) {
    tokens.push(m[1] ?? m[2] ?? m[3]);
  }
  return tokens;
}

/** True if the command contains shell chaining, piping, or subshell expansion. */
function hasShellMeta(cmd) {
  return /[;&|`<>]|\$\(/.test(cmd);
}

/**
 * Inspect any `git push` segment in a command string and return a deny reason
 * if it targets master/main or uses bare --force/-f.
 * @param {string} cmd
 * @param {{ branch?: string | null }} [ctx]
 * @returns {string | null}
 */
function checkGitPush(cmd, ctx = {}) {
  // Check every segment split on shell operators so chained commands can't hide a push.
  const segments = cmd.split(/&&|\|\||;|\||\n/);
  for (const rawSeg of segments) {
    const tokens = tokenize(rawSeg.trim());
    if (tokens[0] !== "git" || tokens[1] !== "push") continue;

    const args = tokens.slice(2);
    const hasBareForce = args.some(
      (a) => a === "--force" || a === "-f" || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(a),
    );
    if (hasBareForce) {
      return "Bare `git push --force`/`-f` is blocked. Use `--force-with-lease` on a feature branch.";
    }

    // Collect non-flag positional args (remote, refspecs...)
    const positionals = [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === "-o" || a === "--push-option" || a === "--repo") {
        i++;
        continue;
      }
      if (a.startsWith("-")) continue;
      positionals.push(a);
    }

    // positionals[0] is remote (if present), positionals[1..] are refspecs
    const refspecs = positionals.slice(1);
    if (refspecs.length === 0) {
      // Implicit push (e.g. `git push` or `git push origin`) pushes current branch.
      if (ctx.branch && PROTECTED_BRANCHES.has(ctx.branch)) {
        return `Direct push from protected branch \`${ctx.branch}\` is blocked. Push a feature branch and open a PR.`;
      }
    } else {
      for (const ref of refspecs) {
        const clean = ref.replace(/^\+/, "");
        const dst = clean.includes(":") ? clean.split(":").pop() : clean;
        const branchName = (dst ?? "").replace(/^refs\/heads\//, "");
        if (PROTECTED_BRANCHES.has(branchName)) {
          return `Direct push to protected branch \`${branchName}\` is blocked. Push a feature branch and open a PR.`;
        }
      }
    }
  }
  return null;
}

/**
 * Evaluate a `run_command` CommandLine and return a PreToolUse decision.
 * @param {string} cmd
 * @param {{ cwd?: string, branch?: string | null }} [opts]
 * @returns {{ decision: "allow" | "deny" | "ask", reason?: string }}
 */
export function evaluateCommand(cmd, opts = {}) {
  const trimmed = (cmd ?? "").trim();
  if (!trimmed) return { decision: "ask" };

  // 1. Hard-deny checks (evaluated even inside chained commands)
  const branch = opts.branch !== undefined ? opts.branch : currentBranch(opts.cwd);
  const pushDeny = checkGitPush(trimmed, { branch });
  if (pushDeny) return { decision: "deny", reason: pushDeny };

  if (/\bgit\s+reset\s+--hard\b/.test(trimmed)) {
    return { decision: "deny", reason: "`git reset --hard` is blocked by workspace safety hook." };
  }
  if (/\bgit\s+branch\s+-[dD]\s+(master|main)\b/.test(trimmed)) {
    return { decision: "deny", reason: "Deleting `master`/`main` is blocked by workspace safety hook." };
  }
  if (/\bgit\s+clean\s+-[a-zA-Z]*f/.test(trimmed)) {
    return { decision: "deny", reason: "`git clean -f` is blocked by workspace safety hook." };
  }
  if (/\bgh\s+pr\s+merge\b/.test(trimmed)) {
    return { decision: "deny", reason: "`gh pr merge` is blocked—leave PR merging to the user." };
  }

  // 2. Auto-allow only clean, unchained repo workflow commands
  if (hasShellMeta(trimmed)) {
    return { decision: "ask" };
  }

  const tokens = tokenize(trimmed);
  const [bin, sub, arg2] = tokens;

  // Lesson runner scripts
  if (bin === "./run" && sub && /^lessons\/[0-9]{2}-/.test(sub)) {
    return { decision: "allow", reason: "Allowed lesson runner script." };
  }
  // Offline typecheck & tests
  if (bin === "npm" && (sub === "test" || (sub === "run" && arg2 === "check"))) {
    return { decision: "allow", reason: "Allowed offline test/typecheck command." };
  }
  // Markdown link checker
  if (bin === "node" && sub === ".agents/skills/ingest-source/scripts/check-links.mjs") {
    return { decision: "allow", reason: "Allowed markdown link checker." };
  }
  // Local Ollama inspection/pulls
  if (bin === "ollama" && ["list", "ps", "show", "pull"].includes(sub)) {
    return { decision: "allow", reason: "Allowed local Ollama command." };
  }
  // Safe git workflow commands (push already passed protected-branch & --force checks above)
  if (
    bin === "git" &&
    [
      "status",
      "diff",
      "log",
      "show",
      "branch",
      "worktree",
      "fetch",
      "add",
      "commit",
      "checkout",
      "switch",
      "rebase",
      "push",
      "pull",
    ].includes(sub)
  ) {
    return { decision: "allow", reason: `Allowed git ${sub} on non-protected branch.` };
  }
  // Opening PRs (never merging)
  if (bin === "gh" && sub === "pr" && ["create", "view", "list", "status"].includes(arg2)) {
    return { decision: "allow", reason: `Allowed gh pr ${arg2}.` };
  }

  return { decision: "ask" };
}

// CLI entrypoint when invoked by Antigravity PreToolUse hook
const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  let payload = {};
  try {
    payload = JSON.parse(raw || "{}");
  } catch {
    process.stdout.write(JSON.stringify({ decision: "ask" }));
    process.exit(0);
  }
  const cmd = payload?.toolCall?.args?.CommandLine ?? "";
  const cwd = payload?.cwd ?? payload?.workspacePaths?.[0];
  const result = evaluateCommand(cmd, { cwd });
  process.stdout.write(JSON.stringify(result));
}
