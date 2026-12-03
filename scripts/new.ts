// Start a disposable experiment.
//
//   npm run new -- my-idea                 blank experiments/NN-my-idea/
//   npm run new -- louder-chat --from 01   fork lessons/01-*/ (or experiments/01-*/) to hack on
//   npm run new -- my-agent --from tool-loop   fork templates/tool-loop/ to build on
//
// Forking means you can wreck the copy while the original stays intact. A
// fork of a template also records which template and commit it came from, plus
// the SHA-256 hashes of the kit/ files it transitively imports, since forks
// drift and fixes to the template or kit won't reach them by themselves.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const DEFAULT_ROOT = fileURLToPath(new URL("..", import.meta.url));
const RELATIVE_IMPORT = /(?:^|\n)\s*(?:import|export)\b[^"';]*?["'](\.{1,2}\/[^"']+\.ts)["']/g;

export type KitHash = {
  path: string;
  sha256: string;
};

/** 12-character SHA-256 content hash, matching field/customer-ops/version.ts. */
export function shortSha256(content: string): string {
  return createHash("sha256").update(content).digest("hex").slice(0, 12);
}

/**
 * Every `kit/*.ts` file transitively reached from a template's non-test,
 * non-`examples/` `.ts` files, sorted by repo-relative POSIX path with its
 * 12-char SHA-256 content hash.
 */
export function templateKitHashes(templateDirRel: string, root = DEFAULT_ROOT): KitHash[] {
  const normDir = templateDirRel.replaceAll("\\", "/").replace(/\/+$/, "");
  const absDir = join(root, normDir);
  if (!existsSync(absDir)) return [];

  const entries: string[] = [];
  for (const rel of readdirSync(absDir, { recursive: true, encoding: "utf8" })) {
    const posixRel = rel.replaceAll("\\", "/");
    if (!posixRel.endsWith(".ts") || posixRel.endsWith(".test.ts")) continue;
    if (posixRel.startsWith("examples/")) continue;
    entries.push(`${normDir}/${posixRel}`);
  }

  const seen = new Set<string>();
  const kitPaths = new Set<string>();
  const stack = [...entries];

  while (stack.length > 0) {
    const file = stack.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);

    const absFile = join(root, file);
    if (!existsSync(absFile)) continue;
    if (file.startsWith("kit/")) kitPaths.add(file);

    const src = readFileSync(absFile, "utf8");
    for (const m of src.matchAll(RELATIVE_IMPORT)) {
      const target = posix.normalize(posix.join(posix.dirname(file), m[1]!));
      if (!seen.has(target)) stack.push(target);
    }
  }

  return [...kitPaths].sort().map((path) => ({
    path,
    sha256: shortSha256(readFileSync(join(root, path), "utf8")),
  }));
}

export function formatOriginNote(opts: {
  template: string;
  forkRel: string;
  commit: string;
  dirty?: string;
  date: string;
  kitHashes: readonly KitHash[];
}): string {
  const { template, forkRel, commit, dirty = "", date, kitHashes } = opts;
  const kitLine =
    kitHashes.length > 0
      ? `> Kit dependencies (\`sha256[:12]\`): ${kitHashes.map((k) => `\`${k.path}@${k.sha256}\``).join(", ")}\n`
      : "";
  return (
    `> Forked from \`${template}\` at commit \`${commit}\`${dirty}, on ${date}.\n` +
    kitLine +
    `> What's changed in the template since: \`git log ${commit}..HEAD -- ${template}\`\n` +
    `> Compare with it now: \`diff -r ${template} ${forkRel}\`\n\n`
  );
}

export function forkOrCreate(opts: {
  slug: string;
  from?: string;
  root?: string;
  date?: string;
}): { rel: string; number: string } {
  const root = opts.root ?? DEFAULT_ROOT;
  const experiments = join(root, "experiments");
  mkdirSync(experiments, { recursive: true });
  const taken = readdirSync(experiments)
    .map((d) => Number.parseInt(d, 10))
    .filter((n) => !Number.isNaN(n));
  const next = String(Math.max(0, ...taken) + 1).padStart(2, "0");
  const dir = join(experiments, `${next}-${opts.slug}`);
  const rel = relative(root, dir).replaceAll("\\", "/");

  if (opts.from) {
    const source = findSource(opts.from, root);
    cpSync(source, dir, { recursive: true });
    // Point the "./run <path>" comments at the copy.
    const sourceRel = relative(root, source).replaceAll("\\", "/") + "/";
    for (const file of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
      if (!/\.(ts|md)$/.test(file)) continue;
      const path = join(dir, file);
      writeFileSync(path, readFileSync(path, "utf8").replaceAll(sourceRel, rel + "/"));
    }
    if (sourceRel.startsWith("templates/")) {
      recordOrigin(sourceRel.slice(0, -1), dir, rel, root, opts.date);
    }
  } else {
    mkdirSync(dir);
    writeFileSync(join(dir, "README.md"), readmeTemplate(opts.slug));
    writeFileSync(join(dir, "main.ts"), mainTemplate(rel));
  }

  return { rel, number: next };
}

/** Put the template, commit, and kit file hashes at the top of the fork's README. */
function recordOrigin(template: string, dir: string, forkRel: string, root: string, dateOverride?: string): void {
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  let commit = "an unknown commit";
  let dirty = "";
  try {
    commit = git("rev-parse", "--short", "HEAD");
    if (git("status", "--porcelain", "--", template)) dirty = ", with uncommitted changes to the template";
  } catch {
    // Not a git checkout: say so rather than guess.
  }
  const readme = join(dir, "README.md");
  const note = formatOriginNote({
    template,
    forkRel,
    commit,
    dirty,
    date: dateOverride ?? new Date().toISOString().slice(0, 10),
    kitHashes: templateKitHashes(template, root),
  });
  writeFileSync(readme, note + (existsSync(readme) ? readFileSync(readme, "utf8") : ""));
}

function findSource(query: string, root: string): string {
  for (const parent of ["lessons", "templates", "experiments"]) {
    const base = join(root, parent);
    if (!existsSync(base)) continue;
    const match = readdirSync(base, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .find((d) => d === query || d.startsWith(`${query}-`) || d.endsWith(`-${query}`));
    if (match) return join(base, match);
  }
  throw new Error(`no lesson, template or experiment matches "${query}"`);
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

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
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
    console.error("usage: npm run new -- <name> [--from <lesson, template or experiment number/name>]");
    process.exit(1);
  }

  try {
    const { rel, number } = forkOrCreate({ slug, from: values.from });
    if (values.from) {
      console.log(`forked ${values.from} -> ${rel}`);
    } else {
      console.log(`created ${rel}`);
    }
    console.log(`run it:     ./run ${rel}/${values.from ? "<file>.ts" : "main.ts"}`);
    console.log(`throw away: npm run retire -- ${number}`);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
