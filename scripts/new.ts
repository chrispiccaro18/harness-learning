// Start a disposable experiment.
//
//   npm run new -- my-idea                 blank experiments/NN-my-idea/
//   npm run new -- louder-chat --from 01   fork lessons/01-*/ (or experiments/01-*/) to hack on
//
// Forking means you can wreck the copy while the lesson stays intact.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const EXPERIMENTS = join(ROOT, "experiments");

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { from: { type: "string" } },
});

const slug = positionals
  .join("-")
  .toLowerCase()
  .replace(/[^a-z0-9-]+/g, "-")
  .replace(/^-+|-+$/g, "");
if (!slug) {
  console.error("usage: npm run new -- <name> [--from <lesson or experiment number/name>]");
  process.exit(1);
}

mkdirSync(EXPERIMENTS, { recursive: true });
const taken = readdirSync(EXPERIMENTS).map((d) => Number.parseInt(d, 10)).filter((n) => !Number.isNaN(n));
const next = String(Math.max(0, ...taken) + 1).padStart(2, "0");
const dir = join(EXPERIMENTS, `${next}-${slug}`);
const rel = relative(ROOT, dir);

if (values.from) {
  const source = findSource(values.from);
  cpSync(source, dir, { recursive: true });
  // Point the "./run <path>" comments at the copy.
  const sourceRel = relative(ROOT, source) + "/";
  for (const file of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
    if (!/\.(ts|md)$/.test(file)) continue;
    const path = join(dir, file);
    writeFileSync(path, readFileSync(path, "utf8").replaceAll(sourceRel, rel + "/"));
  }
  console.log(`forked ${relative(ROOT, source)} -> ${rel}`);
} else {
  mkdirSync(dir);
  writeFileSync(join(dir, "README.md"), readmeTemplate(slug));
  writeFileSync(join(dir, "main.ts"), mainTemplate(rel));
  console.log(`created ${rel}`);
}
console.log(`run it:     ./run ${rel}/${values.from ? "<file>.ts" : "main.ts"}`);
console.log(`throw away: npm run retire -- ${next}`);

function findSource(query: string): string {
  for (const parent of ["lessons", "experiments"]) {
    const base = join(ROOT, parent);
    if (!existsSync(base)) continue;
    const match = readdirSync(base).find((d) => d === query || d.startsWith(`${query}-`) || d.endsWith(`-${query}`));
    if (match) return join(base, match);
  }
  console.error(`no lesson or experiment matches "${query}"`);
  process.exit(1);
}

function readmeTemplate(name: string): string {
  return `# ${name}

**Question:** what am I trying to find out?

**Guess:** what do I expect to happen?

**Result:** what actually happened? (fill in before you retire this)
`;
}

function mainTemplate(path: string): string {
  return `// ./run ${path}/main.ts
import Anthropic from "@anthropic-ai/sdk";

const MODEL = process.env.MODEL ?? "claude-haiku-5-5";
const client = new Anthropic();

const response = await client.messages.create({
  model: MODEL,
  max_tokens: 16000,
  messages: [{ role: "user", content: "Hello!" }],
});

for (const block of response.content) {
  if (block.type === "text") console.log(block.text);
}
`;
}
