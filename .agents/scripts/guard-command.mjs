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

const SEGMENTS = /&&|\|\||;|\||\n/;
const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const GIT_VALUE_FLAGS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env"]);

/** Strip leading ENV=val assignments and, for `git`, global flags before the subcommand. */
function parseSegment(rawSeg) {
  const all = tokenize(rawSeg.trim());
  const start = all.findIndex((t) => !ENV_ASSIGN.test(t));
  const tokens = start < 0 ? [] : all.slice(start);
  const bin = tokens[0] ?? "";
  if (bin !== "git") {
    return { bin, sub: tokens[1] ?? "", rest: tokens.slice(2), allArgs: tokens.slice(1) };
  }
  const allArgs = tokens.slice(1);
  let i = 0;
  while (i < allArgs.length) {
    const a = allArgs[i];
    if (GIT_VALUE_FLAGS.has(a)) {
      i += 2;
      continue;
    }
    if (a.startsWith("-")) {
      i += 1;
      continue;
    }
    break;
  }
  return { bin, sub: allArgs[i] ?? "", rest: allArgs.slice(i + 1), allArgs };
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
  const segments = cmd.split(SEGMENTS);
  for (const rawSeg of segments) {
    const { bin, sub, rest } = parseSegment(rawSeg);
    if (bin !== "git" || sub !== "push") continue;

    const args = rest;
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

/** The method a `gh api` call uses: -X/--method if given, else POST when it sends fields or input. */
function ghApiCall(args) {
  const withValue = new Set(["-X", "--method", "-f", "--raw-field", "-F", "--field", "-H", "--header", "--input", "-q", "--jq", "-t", "--template", "--hostname", "-p", "--preview", "--cache"]);
  let method = null;
  let sendsBody = false;
  let endpoint = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const [flag, inline] = a.startsWith("--") && a.includes("=") ? [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)] : [a, undefined];
    if (/^-X./.test(a)) method = a.slice(2);
    else if (flag === "-X" || flag === "--method") method = inline ?? args[++i];
    else if (["-f", "--raw-field", "-F", "--field", "--input"].includes(flag)) {
      sendsBody = true;
      if (inline === undefined) i++;
    } else if (withValue.has(flag)) {
      if (inline === undefined) i++;
    } else if (!a.startsWith("-") && endpoint === null) endpoint = a;
  }
  return { endpoint: endpoint ?? "", method: (method ?? (sendsBody ? "POST" : "GET")).toUpperCase() };
}

/**
 * Ways around the walls (docs/walls.md, "Where the walls run"): skipping git
 * hooks, adding labels (the repo owner's exceptions), and writing rulesets or
 * branch protection. Checked per segment, so chaining can't hide one.
 * @param {string} cmd
 * @returns {string | null}
 */
function checkWallBypass(cmd) {
  for (const raw of cmd.split(SEGMENTS)) {
    const { bin, sub, rest, allArgs } = parseSegment(raw);
    if (bin === "git") {
      const args = allArgs;
      if (args.includes("--no-verify") || (sub === "commit" && rest.some((a) => /^-[a-zA-Z]*n[a-zA-Z]*$/.test(a)))) {
        return "`--no-verify` is blocked: it skips the pre-push walls. Fix what they report instead (docs/walls.md).";
      }
      const hooksPathOverride = args.some((a, i) => args[i - 1] === "-c" && /^core\.hookspath=/i.test(a)) || args.some((a) => /^-ccore\.hookspath=/i.test(a));
      const key = sub === "config" ? rest.findIndex((a) => /^core\.hookspath$/i.test(a)) : -1;
      const writesHooksPath = key >= 0 && (rest.some((a) => /^--(unset|unset-all|replace-all|add)$/.test(a)) || (rest[key + 1] !== undefined && !rest[key + 1].startsWith("-")));
      if (hooksPathOverride || writesHooksPath) {
        return "Changing `core.hooksPath` is blocked: it would turn off the pre-push walls. The repo owner sets it once (docs/walls.md).";
      }
    }
    if (bin === "gh") {
      const ghLabel = sub === "label" && ["create", "edit", "delete", "clone"].includes(rest[0]);
      const edits = (sub === "pr" || sub === "issue") && rest.some((a) => /^--(add|remove)-label(=|$)/.test(a));
      const createsWith = (sub === "pr" || sub === "issue") && rest[0] === "create" && rest.some((a) => a === "-l" || /^--label(=|$)/.test(a));
      if (ghLabel || edits || createsWith) {
        return "Changing labels is blocked: `big-slice`, `kit-reviewed` and `walls-change` are the repo owner's decisions. Ask them to add the label (docs/walls.md).";
      }
      if (sub === "api") {
        const { endpoint, method } = ghApiCall(rest);
        const guarded = /\/rulesets\b|\/branches\/[^/]+\/protection\b|\/labels\b|\/actions\/(policies|permissions)\b/.test(`/${endpoint}`);
        const mutation = endpoint === "graphql" && /mutation/i.test(raw) && /label|ruleset|branchprotection/i.test(raw);
        if ((guarded && method !== "GET" && method !== "HEAD") || mutation) {
          return "Writing rulesets, branch protection, labels or Actions policies through `gh api` is blocked: those settings are the repo owner's. Reading them is fine.";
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
  const bypass = checkWallBypass(trimmed);
  if (bypass) return { decision: "deny", reason: bypass };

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
  // Offline typecheck, walls & tests
  if (bin === "npm" && (sub === "test" || (sub === "run" && (arg2 === "check" || arg2 === "walls")))) {
    return { decision: "allow", reason: "Allowed offline test/typecheck/walls command." };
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

// CLI entrypoint when invoked by Antigravity PreToolUse hook. Claude Code runs
// evaluateCommand through its own adapter, .claude/hooks/guard-bash.mjs.
if (import.meta.main) {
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
