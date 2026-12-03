// Links the main checkout's node_modules into a linked git worktree so
// ./run, npm test, and .githooks/pre-push work immediately without `npm ci`.
// Called by .githooks/post-checkout on `git worktree add` and, as a
// belt-and-suspenders fallback for --no-checkout or older worktrees, by
// SessionStart in .agents/hooks.json and .claude/settings.json.
import { execFileSync } from "node:child_process";
import { lstatSync, statSync, symlinkSync } from "node:fs";
import path from "node:path";

/**
 * Ensure `node_modules` exists at the top level of the worktree containing
 * `dir` by symlinking the main checkout's `node_modules` when available.
 * Never throws: hook failures should never block git checkout or session start.
 * @param {string | undefined} dir
 * @returns {{ linked: boolean, linkPath?: string, target?: string }}
 */
export function ensureWorktreeNodeModules(dir) {
  if (!dir) return { linked: false };
  try {
    const top = execFileSync("git", ["-C", dir, "rev-parse", "--path-format=absolute", "--show-toplevel"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const commonGit = execFileSync("git", ["-C", top, "rev-parse", "--path-format=absolute", "--git-common-dir"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (!top || !commonGit || path.basename(commonGit) !== ".git") return { linked: false };

    const mainRoot = path.dirname(commonGit);
    if (path.resolve(mainRoot) === path.resolve(top)) return { linked: false };

    const linkPath = path.join(top, "node_modules");
    try {
      lstatSync(linkPath);
      return { linked: false };
    } catch {
      // Missing: proceed to link if main checkout has node_modules.
    }

    const target = path.join(mainRoot, "node_modules");
    if (!statSync(target, { throwIfNoEntry: false })?.isDirectory()) return { linked: false };

    symlinkSync(target, linkPath, "dir");
    return { linked: true, linkPath, target };
  } catch {
    return { linked: false };
  }
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  const args = process.argv.slice(2);
  if (args.includes("--antigravity-hook")) {
    let raw = "";
    for await (const chunk of process.stdin) raw += chunk;
    let payload = {};
    try {
      payload = JSON.parse(raw || "{}");
    } catch {
      // Ignore malformed stdin; still return valid empty hook output.
    }
    const dir = payload?.cwd ?? payload?.workspacePaths?.[0] ?? process.cwd();
    ensureWorktreeNodeModules(dir);
    process.stdout.write("{}");
  } else {
    const idx = args.indexOf("--dir");
    const dir = idx >= 0 && args[idx + 1] ? args[idx + 1] : process.cwd();
    ensureWorktreeNodeModules(dir);
  }
}
