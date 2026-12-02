// Throw an experiment away, keeping only the lesson.
//
//   npm run retire -- 03          (or the full folder name)
//
// Asks what you learned, appends it to JOURNAL.md with the commit that still
// holds the code, then deletes the folder. Lessons in lessons/ can't be retired,
// and neither can an experiment a guide, source or candidate still cites.
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { findCiting } from "./retire-guard.ts";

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

// A guide, source or candidate that cites this folder would be left pointing
// at nothing. Move the evidence or drop the citation first.
const cited = findCiting(ROOT, rel);
if (cited.length > 0) {
  console.error(`${rel} is still cited as evidence by:`);
  for (const path of cited) console.error(`  ${path}`);
  console.error("Move what they cite somewhere durable, or update them, then retire it.");
  process.exit(1);
}

const git = (...args: string[]) => {
  try {
    return execFileSync("git", args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
};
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
