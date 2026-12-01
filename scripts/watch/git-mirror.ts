// Local blobless bare-mirror helper for Tier-2 dossiers.
// Eliminates GitHub Compare API's 300-file / 250-commit cap and maps each commit
// directly to the watched harness files it touched, without downloading full blobs.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { classifySubsystem, isWatchedPath } from "./filter.ts";
import type { GitCommitWithFiles, WatchedRepo } from "./types.ts";

// Auto-rebuild any mirror that exceeds 50 MiB (e.g. if a manual `git show` pulled blobs).
const MAX_MIRROR_BYTES = 50 * 1024 * 1024;
const INITIAL_SHALLOW_DEPTH = 500;

export interface GitMirrorClient {
  getWatchedCommitLog(repo: WatchedRepo, baseSha: string, headSha: string): {
    mirrorPath: string;
    commits: GitCommitWithFiles[];
  };
  getCommitPatch(repo: WatchedRepo, sha: string, files: readonly string[], maxChars?: number): string;
}

const COMMIT_MARKER = "---WATCH-COMMIT---";

export function parseGitNumstatLog(raw: string, repo: WatchedRepo): GitCommitWithFiles[] {
  const blocks = raw.split(COMMIT_MARKER).map((b) => b.trim()).filter(Boolean);
  const commits: GitCommitWithFiles[] = [];

  for (const block of blocks) {
    const lines = block.split(/\r?\n/);
    const header = lines[0] ?? "";
    const [sha = "", date = "", ...subjectParts] = header.split("\t");
    const subject = subjectParts.join("\t").trim();
    const files: GitCommitWithFiles["files"] = [];

    for (const line of lines.slice(1)) {
      if (!line.trim()) continue;
      const parts = line.split("\t");
      if (parts.length < 2) continue;

      let filename: string;
      let additions = 0;
      let deletions = 0;

      // Support both `--name-status` (fast, zero blob fetches on --filter=blob:none)
      // and `--numstat` (`add\tdel\tpath`).
      if (/^[ACDMRTUXB][0-9]*$/.test(parts[0]!)) {
        // Rename/copy lines have 3 columns: `R100\told\tnew`; others have 2: `M\tpath`.
        filename = (parts.length >= 3 ? parts[2]! : parts[1]!).trim();
      } else if (parts.length >= 3) {
        const addStr = parts[0]!;
        const delStr = parts[1]!;
        filename = normalizeRenamePath(parts.slice(2).join("\t"));
        additions = addStr === "-" ? 0 : Number.parseInt(addStr, 10) || 0;
        deletions = delStr === "-" ? 0 : Number.parseInt(delStr, 10) || 0;
      } else {
        continue;
      }

      if (!isWatchedPath(filename, repo)) continue;
      files.push({
        filename,
        subsystem: classifySubsystem(filename, repo),
        additions,
        deletions,
      });
    }

    if (files.length > 0) {
      commits.push({ sha: sha.slice(0, 7), date, subject, files });
    }
  }

  return commits;
}

/** Handle git's `{old => new}` or `old => new` rename syntax in `--numstat`. */
function normalizeRenamePath(rawPath: string): string {
  const braceMatch = /^(.*)\{[^{}]* => ([^{}]*)\}(.*)$/.exec(rawPath);
  if (braceMatch) {
    return `${braceMatch[1]}${braceMatch[2]}${braceMatch[3]}`.replace(/\/+/g, "/");
  }
  const arrowIdx = rawPath.indexOf(" => ");
  if (arrowIdx !== -1) {
    return rawPath.slice(arrowIdx + 4).trim();
  }
  return rawPath.trim();
}

export function createGitMirrorClient(mirrorsRoot: string): GitMirrorClient {
  return {
    getWatchedCommitLog(repo, baseSha, headSha) {
      mkdirSync(mirrorsRoot, { recursive: true });
      const mirrorPath = join(mirrorsRoot, `${repo.name}.git`);
      const remoteUrl = `https://github.com/${repo.repo}.git`;

      if (existsSync(mirrorPath) && dirSizeBytes(mirrorPath) > MAX_MIRROR_BYTES) {
        rmSync(mirrorPath, { recursive: true, force: true });
      }

      if (!existsSync(mirrorPath)) {
        // Use a shallow blobless clone (--depth=500) so mega-repos with 100k+ commits
        // stay ~1-5 MiB and clone in seconds without downloading multi-year tree history.
        execFileSync(
          "git",
          [
            "clone",
            "--bare",
            "--filter=blob:none",
            "--no-tags",
            "--single-branch",
            `--depth=${INITIAL_SHALLOW_DEPTH}`,
            "--branch",
            repo.branch,
            remoteUrl,
            mirrorPath,
          ],
          { stdio: ["ignore", "ignore", "pipe"] },
        );
      } else {
        execFileSync(
          "git",
          [
            "--git-dir",
            mirrorPath,
            "fetch",
            "--filter=blob:none",
            "--no-tags",
            "origin",
            `${repo.branch}:${repo.branch}`,
          ],
          { stdio: ["ignore", "ignore", "pipe"] },
        );
      }

      // Ensure baseSha exists locally (deepen progressively if it's older than depth=300).
      for (let attempt = 0; attempt < 3 && !hasCommit(mirrorPath, baseSha); attempt++) {
        execFileSync(
          "git",
          ["--git-dir", mirrorPath, "fetch", "--filter=blob:none", "--no-tags", "--deepen=500", "origin", repo.branch],
          { stdio: ["ignore", "ignore", "pipe"] },
        );
      }
      if (!hasCommit(mirrorPath, baseSha)) {
        execFileSync(
          "git",
          ["--git-dir", mirrorPath, "fetch", "--filter=blob:none", "--no-tags", "--depth=1", "origin", baseSha],
          { stdio: ["ignore", "ignore", "pipe"] },
        );
      }

      // Use `--name-status` (tree-only, zero lazy blob downloads on --filter=blob:none);
      // actual patches are fetched on-demand only for the 3-6 triaged findings in handoff.ts.
      const raw = execFileSync(
        "git",
        [
          "--git-dir",
          mirrorPath,
          "log",
          "--no-merges",
          "--name-status",
          `--format=${COMMIT_MARKER}%n%H%x09%aI%x09%s`,
          `${baseSha}..${headSha}`,
        ],
        { encoding: "utf8", maxBuffer: 50 * 1024 * 1024 },
      );

      return {
        mirrorPath,
        commits: parseGitNumstatLog(raw, repo),
      };
    },
    getCommitPatch(repo, sha, files, maxChars = 8000) {
      const mirrorPath = join(mirrorsRoot, `${repo.name}.git`);
      if (!existsSync(mirrorPath)) return "";
      const targetFiles = files.length > 0 ? files : [];
      if (targetFiles.length === 0) {
        const args = ["--git-dir", mirrorPath, "show", "--no-color", "--format=%H%n%s", "--patch", sha];
        try {
          return truncateOnLineBoundary(
            execFileSync("git", args, { encoding: "utf8", maxBuffer: 10 * 1024 * 1024 }).trim(),
            maxChars,
          );
        } catch {
          return "";
        }
      }

      // Distribute budget across files so one large or alphabetically-first file
      // never starves later core files (e.g. loop.ts, session/*, resilience.ts).
      const perFileBudget = Math.max(1200, Math.floor(maxChars / Math.min(targetFiles.length, 4)));
      const chunks: string[] = [];
      let remaining = maxChars;

      for (const file of targetFiles) {
        if (remaining < 400) {
          chunks.push(`# … omitted remaining file(s); inspect via: git --git-dir ${mirrorPath} show ${sha} -- <file>`);
          break;
        }
        const budget = Math.min(perFileBudget, remaining);
        try {
          const out = execFileSync(
            "git",
            ["--git-dir", mirrorPath, "show", "--no-color", "--format=", "--patch", sha, "--", file],
            { encoding: "utf8", maxBuffer: 10 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] },
          ).trim();
          if (!out) continue;
          const clipped = truncateOnLineBoundary(out, budget);
          chunks.push(clipped);
          remaining -= clipped.length + 2;
        } catch {
          // ignore unreadable path
        }
      }
      return chunks.join("\n\n");
    },
  };
}

function truncateOnLineBoundary(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const slice = text.slice(0, maxChars);
  const lastNewline = slice.lastIndexOf("\n");
  const clean = lastNewline > maxChars * 0.5 ? slice.slice(0, lastNewline) : slice;
  return clean.trimEnd() + "\n… [patch truncated on line boundary]";
}

function hasCommit(mirrorPath: string, sha: string): boolean {
  try {
    execFileSync("git", ["--git-dir", mirrorPath, "cat-file", "-e", `${sha}^{commit}`], {
      stdio: ["ignore", "ignore", "ignore"],
    });
    return true;
  } catch {
    return false;
  }
}

export function dirSizeBytes(dir: string): number {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      total += dirSizeBytes(full);
    } else if (entry.isFile()) {
      total += statSync(full).size;
    }
  }
  return total;
}
