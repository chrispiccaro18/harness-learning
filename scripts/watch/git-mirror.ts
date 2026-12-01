// Local blobless bare-mirror helper for Tier-2 dossiers.
// Eliminates GitHub Compare API's 300-file / 250-commit cap and maps each commit
// directly to the watched harness files it touched, without downloading full blobs.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { classifySubsystem, isWatchedPath } from "./filter.ts";
import type { GitCommitWithFiles, WatchedRepo } from "./types.ts";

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
      if (parts.length < 3) continue;
      const addStr = parts[0]!;
      const delStr = parts[1]!;
      const rawPath = parts.slice(2).join("\t");
      const filename = normalizeRenamePath(rawPath);
      if (!isWatchedPath(filename, repo)) continue;
      files.push({
        filename,
        subsystem: classifySubsystem(filename, repo),
        additions: addStr === "-" ? 0 : Number.parseInt(addStr, 10) || 0,
        deletions: delStr === "-" ? 0 : Number.parseInt(delStr, 10) || 0,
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

      if (!existsSync(mirrorPath)) {
        execFileSync(
          "git",
          ["clone", "--bare", "--filter=blob:none", "--no-tags", "--single-branch", "--branch", repo.branch, remoteUrl, mirrorPath],
          { stdio: ["ignore", "ignore", "pipe"] },
        );
      } else {
        execFileSync("git", ["--git-dir", mirrorPath, "fetch", "--no-tags", "origin", `${repo.branch}:${repo.branch}`], {
          stdio: ["ignore", "ignore", "pipe"],
        });
      }

      // Ensure baseSha exists locally (in case it was on a different ref or older).
      if (!hasCommit(mirrorPath, baseSha)) {
        execFileSync("git", ["--git-dir", mirrorPath, "fetch", "--no-tags", "origin", baseSha], {
          stdio: ["ignore", "ignore", "pipe"],
        });
      }

      const raw = execFileSync(
        "git",
        [
          "--git-dir",
          mirrorPath,
          "log",
          "--no-merges",
          "--numstat",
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
