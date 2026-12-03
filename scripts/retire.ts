// Throw an experiment away, keeping only the lesson.
//
//   npm run retire -- 03          (or the full folder name)
//
// Asks what you learned, appends it to JOURNAL.md with the commit that still
// holds the code, then deletes the folder. Lessons in lessons/ can't be retired,
// and neither can an experiment that a file outside the logs still names without
// a link pinned to a commit (scripts/retire-guard.ts).
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { unloggedReceiptBlocker } from "./queue.ts";
import { findBlockers } from "./retire-guard.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const EXPERIMENTS = join(ROOT, "experiments");

const query = process.argv[2];
const name = query && existsSync(EXPERIMENTS)
  ? readdirSync(EXPERIMENTS).find((d) => d === query || d.startsWith(`${query}-`))
  : undefined;
if (!name) {
  console.error(query ? `no experiment matches "${query}"` : "usage: npm run retire -- <number or name>");
  process.exit(1);
}
const rel = `experiments/${name}`;

const git = (...args: string[]) => {
  try {
    return execFileSync("git", args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
};

// A citation by plain path would be left pointing at nothing. A link pinned to
// a commit that holds the folder keeps working after the delete.
const blocked = findBlockers(ROOT, rel);
if (blocked.length > 0) {
  const last = git("log", "-1", "--format=%H", "--", rel) || "<sha>";
  const repo = git("remote", "get-url", "origin").replace(/^git@github\.com:/, "https://github.com/").replace(/\.git$/, "")
    || "https://github.com/<owner>/<repo>";
  console.error(`${rel} is still cited, and these citations would break:`);
  for (const line of blocked) console.error(`  ${line}`);
  console.error("Link each one pinned to a commit that holds the folder, with link text that");
  console.error("doesn't repeat the path, for example:");
  console.error(`  [experiment ${name.slice(0, 2)}](${repo}/tree/${last}/${rel})`);
  console.error("Or move what's cited somewhere durable. Then retire it.");
  process.exit(1);
}

const receiptBlocker = unloggedReceiptBlocker(ROOT, rel);
if (receiptBlocker) {
  console.error(`Cannot retire ${rel}: ${receiptBlocker}`);
  process.exit(1);
}

const commit = git("rev-parse", "--short", "HEAD");
const uncommitted = git("status", "--porcelain", "--", rel) !== "";

// Read lines through the iterator (not rl.question) so piped input and Ctrl+D work too.
const rl = createInterface({ input: process.stdin, output: process.stdout });
const input = rl[Symbol.asyncIterator]();
async function ask(prompt: string): Promise<string> {
  process.stdout.write(prompt);
  const next = await input.next();
  return next.done ? "" : next.value;
}

if (uncommitted || !commit) {
  console.log(`${rel} has changes that aren't committed. Once deleted, they're gone for good.`);
  const answer = await ask("Delete anyway? (type yes, or anything else to stop and commit first) ");
  if (answer.trim() !== "yes") {
    rl.close();
    process.exit(0);
  }
}

console.log(`What did ${name} teach you? (finish with an empty line)`);
const lines: string[] = [];
for (;;) {
  const line = await ask("> ");
  if (!line.trim()) break;
  lines.push(line);
}
rl.close();

const recover = uncommitted || !commit
  ? "_never committed; the code is gone_"
  : `_code: \`git checkout ${commit} -- ${rel}\`_`;
const today = new Date().toISOString().slice(0, 10);
appendFileSync(
  join(ROOT, "JOURNAL.md"),
  `\n## ${today} · ${name} (retired)\n\n${lines.join("\n") || "_no notes_"}\n\n${recover}\n`,
);
rmSync(join(ROOT, rel), { recursive: true, force: true });
console.log(`retired ${rel}. The lesson is in JOURNAL.md.`);
