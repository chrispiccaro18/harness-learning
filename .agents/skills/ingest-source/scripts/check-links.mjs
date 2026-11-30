#!/usr/bin/env node
// Verify relative markdown links and GitHub-style #heading anchors.
// Usage: node .agents/skills/ingest-source/scripts/check-links.mjs <file1.md> [file2.md ...]
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const files = process.argv.slice(2);
if (files.length === 0) {
  console.error("Usage: node check-links.mjs <file1.md> [file2.md ...]");
  process.exit(2);
}

// Matches GitHub's heading slugification: lowercase, strip non-word/space/hyphen,
// and convert each space to '-' without collapsing consecutive hyphens (so '07 · Evals' -> '07--evals').
const slug = (s) =>
  s
    .toLowerCase()
    .replace(/[`*_~]/g, "")
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .trim()
    .replace(/ /g, "-");

const headingCache = new Map();
function getHeadings(absPath) {
  if (headingCache.has(absPath)) return headingCache.get(absPath);
  const text = readFileSync(absPath, "utf8");
  const seen = new Map();
  const set = new Set();
  for (const line of text.split("\n")) {
    const m = line.match(/^#{1,6}\s+(.*)$/);
    if (!m) continue;
    const base = slug(m[1]);
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    set.add(count === 0 ? base : `${base}-${count}`);
  }
  headingCache.set(absPath, set);
  return set;
}

let errors = 0;
for (const file of files) {
  const absFile = resolve(file);
  if (!existsSync(absFile)) {
    console.error(`MISSING INPUT: ${file}`);
    errors++;
    continue;
  }
  const text = readFileSync(absFile, "utf8").replace(/```[\s\S]*?```/g, "");
  for (const m of text.matchAll(/!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    const href = m[1];
    if (/^(https?:|mailto:|file:)/i.test(href)) continue;
    const [rel, anchor] = href.split("#");
    const target = rel ? resolve(dirname(absFile), rel) : absFile;
    if (!existsSync(target)) {
      console.error(`MISSING FILE: ${file} -> ${href}`);
      errors++;
      continue;
    }
    if (anchor && target.endsWith(".md") && !getHeadings(target).has(anchor)) {
      console.error(`MISSING ANCHOR: ${file} -> ${href}`);
      errors++;
    }
  }
}

console.log(`Checked ${files.length} file(s). Errors: ${errors}`);
process.exit(errors ? 1 : 0);
