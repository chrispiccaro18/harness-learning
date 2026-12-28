// The walls: checks that turn CLAUDE.md's rules into failures (docs/walls.md).
//
// Each check reads the repo through `Repo`, so tests can hand it a few files in
// memory, and returns violations. A violation's `key` is stable across edits, so
// scripts/walls/allow.json can list today's violations and the test fails only
// on new ones. `size` marks a ratchet: a listed violation may shrink, not grow.
// Warnings come from tripwires, checks that report without failing until a
// person confirms a real incident (docs/walls.md, "Fewer rules over time").
//
// W2 (the PR budget) and W8's label need the PR's diff and labels, so they run
// in CI (step 0b), not here.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, normalize } from "node:path/posix";
import { checkQueueText } from "../queue.ts";
import { findBlockers } from "../retire-guard.ts";

export type Violation = { wall: string; key: string; message: string; size?: number };
export type Warning = { wall: string; message: string };

export interface Repo {
  /** Tracked and new (not ignored) files, as repo-relative paths. */
  files: readonly string[];
  read(path: string): string;
  /** Whether `path` existed at commit `sha`. */
  commitHas(sha: string, path: string): boolean;
}

export function gitRepo(root: string): Repo {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  const files = git("ls-files", "--cached", "--others", "--exclude-standard")
    .split("\n")
    .filter((f) => f && existsSync(join(root, f)));
  const cache = new Map<string, string>();
  return {
    files,
    read(path) {
      if (!cache.has(path)) cache.set(path, readFileSync(join(root, path), "utf8"));
      return cache.get(path) ?? "";
    },
    commitHas(sha, path) {
      try {
        execFileSync("git", ["cat-file", "-e", `${sha}:${path}`], { cwd: root, stdio: "ignore" });
        return true;
      } catch {
        return false;
      }
    },
  };
}

// ── helpers ──────────────────────────────────────────────────────────────────

const isTs = (f: string) => f.endsWith(".ts") && !f.endsWith(".test.ts");
const lineCount = (text: string) => text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Imports and re-exports in `src`: the specifier, and whether the whole statement is type-only. */
export function importsOf(src: string): { spec: string; typeOnly: boolean }[] {
  const out: { spec: string; typeOnly: boolean }[] = [];
  for (const m of src.matchAll(/\bimport\s+(type\s+)?[^;'"]*?\bfrom\s*["']([^"']+)["']/g)) {
    out.push({ spec: m[2] ?? "", typeOnly: Boolean(m[1]) });
  }
  for (const m of src.matchAll(/\bexport\s+(type\s+)?(?:\*|\{[^}]*\})\s*from\s*["']([^"']+)["']/g)) {
    out.push({ spec: m[2] ?? "", typeOnly: Boolean(m[1]) });
  }
  for (const m of src.matchAll(/\bimport\s*["']([^"']+)["']/g)) out.push({ spec: m[1] ?? "", typeOnly: false });
  for (const m of src.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)) out.push({ spec: m[1] ?? "", typeOnly: false });
  return out;
}

/** The repo path a relative import in `from` points at, or the bare specifier. */
export function resolveSpec(from: string, spec: string): string {
  return spec.startsWith(".") ? normalize(join(dirname(from), spec)) : spec;
}

/** String literals in TypeScript source, skipping comments and regex literals. */
export function stringLiterals(src: string): { text: string; line: number }[] {
  const out: { text: string; line: number }[] = [];
  let line = 1;
  let prev = ""; // last non-space character outside strings and comments
  for (let i = 0; i < src.length; i++) {
    const c = src[i] ?? "";
    if (c === "\n") {
      line++;
      continue;
    }
    if (c === "/" && src[i + 1] === "/") {
      while (i < src.length && src[i] !== "\n") i++;
      i--;
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      const stop = end < 0 ? src.length : end + 2;
      line += (src.slice(i, stop).match(/\n/g) ?? []).length;
      i = stop - 1;
      continue;
    }
    if (c === "/" && (prev === "" || "(,=:[!&|?{};".includes(prev))) {
      // A regex literal: skip it, minding escapes and character classes.
      let inClass = false;
      for (i++; i < src.length && src[i] !== "\n"; i++) {
        if (src[i] === "\\") i++;
        else if (src[i] === "[") inClass = true;
        else if (src[i] === "]") inClass = false;
        else if (src[i] === "/" && !inClass) break;
      }
      prev = "/";
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      const start = line;
      let text = "";
      for (i++; i < src.length && src[i] !== c; i++) {
        if (src[i] === "\\") {
          text += src[i + 1] ?? "";
          i++;
          continue;
        }
        if (src[i] === "\n") line++;
        text += src[i];
      }
      out.push({ text, line: start });
      prev = c;
      continue;
    }
    if (!/\s/.test(c)) prev = c;
  }
  return out;
}

/**
 * Every wall that runs here. allow.json has a key for each, empty when it has
 * nothing to list, because walls-gate treats a key the base branch lacks as a
 * new wall. A tripwire that becomes blocking gets its own ID (say "W8-exports").
 */
export const WALLS = ["W1", "W3", "W4", "W5", "W6", "W7", "W8", "W9", "W10"];

// ── W1 · lesson scripts are at most 300 lines (ratchet) ──────────────────────

export const SCRIPT_CAP = 300;

export function w1ScriptSize(repo: Repo): Violation[] {
  return repo.files
    .filter((f) => f.startsWith("lessons/") && isTs(f))
    .map((f) => ({ f, n: lineCount(repo.read(f)) }))
    .filter(({ n }) => n > SCRIPT_CAP)
    .map(({ f, n }) => ({
      wall: "W1",
      key: f,
      size: n,
      message:
        `${f} is ${n} lines (cap ${SCRIPT_CAP}). Lessons are the lab's evidence, and a person checks ` +
        `them by reading them; the median script in lessons 01-07 is 116 lines. Split by script ` +
        `(one helper per script, as lessons/06-control does), and lead each script with the ` +
        `hand-written mechanism. Re-creations of other projects go in replications/<name>/ (W10).`,
    }));
}

// ── W3 · lesson README shape ─────────────────────────────────────────────────

export const README_SECTIONS = ["Try", "Break it", "Persist vs. iterate", "Journal prompts", "Graduate it"];

export function w3ReadmeShape(repo: Repo): Violation[] {
  const out: Violation[] = [];
  const sources = repo.files.includes("docs/sources.md") ? repo.read("docs/sources.md") : "";
  const lessons = [...new Set(repo.files.filter((f) => /^lessons\/\d\d-[^/]+\//.test(f)).map((f) => f.split("/").slice(0, 2).join("/")))];
  for (const dir of lessons) {
    const readme = `${dir}/README.md`;
    if (!repo.files.includes(readme)) {
      out.push({ wall: "W3", key: `${readme}: missing`, message: `${dir} has no README.md. Every lesson explains itself in one.` });
      continue;
    }
    const text = repo.read(readme);
    for (const section of README_SECTIONS) {
      if (!new RegExp(`^#{2,3} ${escape(section)}\\b`, "m").test(text)) {
        out.push({
          wall: "W3",
          key: `${readme}: no ${section} section`,
          message: `${readme} has no "${section}" section. Every lesson README has ${README_SECTIONS.join(", ")}.`,
        });
      }
    }
    for (const script of repo.files.filter((f) => f.startsWith(`${dir}/`) && isTs(f))) {
      if (!text.includes(basename(script))) {
        out.push({
          wall: "W3",
          key: `${readme}: doesn't name ${basename(script)}`,
          message: `${readme} never names ${basename(script)}. A lesson's README names every script in its folder, so nothing runs unexplained.`,
        });
      }
    }
    if (sources.includes(`${dir}/`) && !text.includes("sources.md")) {
      out.push({
        wall: "W3",
        key: `${readme}: doesn't link docs/sources.md`,
        message: `docs/sources.md cites ${dir}, but ${readme} doesn't link docs/sources.md. A lesson names the outside claims it tests.`,
      });
    }
  }
  return out;
}

// ── W4 · line-number tours of outside code go in notes/ ──────────────────────

const LINE_REF = /[A-Za-z0-9_./-]+\.[A-Za-z]{1,5}:[0-9]+/g;

export function w4SourcesLineRefs(repo: Repo): Violation[] {
  if (!repo.files.includes("docs/sources.md")) return [];
  const refs = repo.read("docs/sources.md").match(LINE_REF) ?? [];
  if (refs.length === 0) return [];
  return [{
    wall: "W4",
    key: "docs/sources.md",
    size: refs.length,
    message:
      `docs/sources.md has ${refs.length} file:line references (first: ${refs[0]}). Sources hold claims ` +
      `to test; code walkthroughs go in the linked notes/ file or replication.`,
  }];
}

/** Tripwire: a guide's file:line reference should point at a file in this repo. */
export function w4GuideRefs(repo: Repo): Warning[] {
  const out: Warning[] = [];
  for (const guide of repo.files.filter((f) => f.startsWith("docs/guides/") && f.endsWith(".md"))) {
    for (const ref of repo.read(guide).match(LINE_REF) ?? []) {
      const path = ref.replace(/:\d+$/, "");
      if (!repo.files.some((f) => f === path || f.endsWith(`/${path}`))) {
        out.push({ wall: "W4", message: `${guide} cites ${ref}, which isn't a file in this repo. Guides cite our runs; outside code goes in notes/.` });
      }
    }
  }
  return out;
}

// ── W5 · envs hold worlds, not agents ────────────────────────────────────────

const SDK = /^@anthropic-ai\/sdk(\/|$)/;

export function w5EnvImports(repo: Repo): Violation[] {
  const out: Violation[] = [];
  for (const file of repo.files.filter((f) => f.startsWith("envs/") && isTs(f))) {
    const ownEnv = file.split("/")[1] ?? "";
    for (const { spec, typeOnly } of importsOf(repo.read(file))) {
      const target = resolveSpec(file, spec);
      const provider = /^kit\/[^/]+\//.test(target);
      const sdk = SDK.test(spec);
      const targetEnv = target.split("/")[1] ?? "";
      const otherEnv =
        target.startsWith("envs/") &&
        targetEnv !== ownEnv &&
        repo.files.some((f) => f.startsWith(`envs/${targetEnv}/`));
      const forbiddenLayer = /^(field|lessons|experiments)\//.test(target);
      if (otherEnv || forbiddenLayer) {
        out.push({
          wall: "W5",
          key: `${file} -> ${spec}`,
          message: `${file} imports ${spec}. envs/ may import the kit, never another env, field harness, lesson, or experiment.`,
        });
        continue;
      }
      if (!(provider || sdk) || (typeOnly && (!sdk || basename(file) === "tools.ts"))) continue;
      out.push({
        wall: "W5",
        key: `${file} -> ${spec}`,
        message:
          `${file} imports ${spec}${typeOnly ? " outside tools.ts" : " as a value"}. envs/ holds a domain's ` +
          `data, the tools onto it, and graders. Code that calls a model (players, monitors, CLIs) goes ` +
          `in field/<name>/ and imports the env. Type-only imports from the kit are fine, and the SDK's ` +
          `types belong in the env's tools.ts.`,
      });
    }
  }
  return out;
}

// ── W6 · the kit's model-visible text names no domain ───────────────────────

/** Words always treated as domain vocabulary. */
export const DOMAIN_WORDS = ["customer", "ticket", "tenant"];
/** Env tool names that are also the API's or the kit's own words, so not domain vocabulary. */
export const NOT_DOMAIN = ["end_turn", "click", "drag"];

export function domainVocabulary(repo: Repo): string[] {
  const words = new Set(DOMAIN_WORDS);
  for (const f of repo.files.filter((f) => f.startsWith("envs/") && isTs(f))) {
    words.add(f.split("/")[1] ?? "");
    const text = repo.read(f);
    if (basename(f) === "tools.ts") for (const m of text.matchAll(/name: "([a-z_]+)"/g)) words.add(m[1] ?? "");
    for (const m of text.matchAll(/name: "([A-Z][A-Za-z]+(?: [A-Z][A-Za-z]+)*)"/g)) words.add(m[1] ?? "");
  }
  for (const w of NOT_DOMAIN) words.delete(w);
  words.delete("");
  return [...words].sort();
}

export function w6KitDomainWords(repo: Repo): Violation[] {
  const vocab = domainVocabulary(repo);
  const out: Violation[] = [];
  for (const file of repo.files.filter((f) => f.startsWith("kit/") && isTs(f))) {
    const literals = stringLiterals(repo.read(file));
    for (const word of vocab) {
      const re = new RegExp(`\\b${escape(word)}s?\\b`, "i");
      const hit = literals.find((l) => re.test(l.text));
      if (!hit) continue;
      out.push({
        wall: "W6",
        key: `${file}: ${word}`,
        message:
          `${file}:${hit.line} says "${word}" in a string the model or a user can see. The kit is ` +
          `domain-agnostic. Pass domain text in from the caller, or, if "${word}" isn't domain ` +
          `vocabulary, add it to NOT_DOMAIN in scripts/walls/checks.ts with the reason.`,
      });
    }
  }
  return out;
}

// ── W8 · kit provenance headers (and W7, which uses them) ────────────────────

export type Header = { origin?: { path: string; sha: string } | "none"; reason?: string; users: string[]; measured?: string };

/** The `// origin:`, `// users:` and `// measured:` lines in a module's leading comment. */
export function parseHeader(src: string): Header {
  const head: string[] = [];
  for (const line of src.split("\n")) {
    if (!line.startsWith("//")) break;
    head.push(line.replace(/^\/\/\s?/, ""));
  }
  const field = (name: string) => head.find((l) => l.startsWith(`${name}:`))?.slice(name.length + 1).trim();
  const header: Header = { users: (field("users") ?? "").split(",").map((u) => u.trim()).filter(Boolean) };
  const origin = field("origin");
  const at = origin?.match(/^(\S+)@([0-9a-f]{7,40})$/);
  if (at) header.origin = { path: at[1] ?? "", sha: at[2] ?? "" };
  else if (origin?.startsWith("none")) {
    header.origin = "none";
    header.reason = origin.slice(4).trim();
  }
  const measured = field("measured");
  if (measured) header.measured = measured;
  return header;
}

const HEADER_HELP =
  `Each kit module starts with "// origin: <path>@<commit>" (where it graduated from, or ` +
  `"none (<why>)"), "// users: <files>" (who imports it), and "// measured: <run>" for model-visible ` +
  `text that differs from its origin.`;

export function w8KitHeaders(repo: Repo): Violation[] {
  const out: Violation[] = [];
  for (const file of repo.files.filter((f) => f.startsWith("kit/") && isTs(f))) {
    const h = parseHeader(repo.read(file));
    if (!h.origin) {
      out.push({ wall: "W8", key: `${file}: no header`, message: `${file} has no provenance header. ${HEADER_HELP}` });
      continue;
    }
    if (h.origin !== "none" && !repo.commitHas(h.origin.sha, h.origin.path)) {
      out.push({
        wall: "W8",
        key: `${file}: origin not at commit`,
        message: `${file} says it graduated from ${h.origin.path}@${h.origin.sha}, but that commit has no such file.`,
      });
    }
    if (h.users.length === 0) {
      out.push({ wall: "W8", key: `${file}: no users`, message: `${file} names no users. The kit only takes code that something needs again. ${HEADER_HELP}` });
    }
    for (const user of h.users) {
      const imports = repo.files.includes(user) ? importsOf(repo.read(user)).map(({ spec }) => resolveSpec(user, spec)) : [];
      if (!imports.includes(file)) {
        out.push({ wall: "W8", key: `${file}: ${user} doesn't import it`, message: `${file} lists ${user} as a user, but ${user} doesn't import it.` });
      }
    }
  }
  return out;
}

/** Tripwire: exported values that no other file names at all, kit and tests included. */
export function w8DeadExports(repo: Repo): Warning[] {
  const ts = repo.files.filter((f) => f.endsWith(".ts"));
  const out: Warning[] = [];
  for (const file of repo.files.filter((f) => f.startsWith("kit/") && isTs(f))) {
    for (const m of repo.read(file).matchAll(/^export (?:async )?(?:function\*?|const|let|class) ([A-Za-z0-9_$]+)/gm)) {
      const name = m[1] ?? "";
      const re = new RegExp(`\\b${escape(name)}\\b`);
      if (!ts.some((f) => f !== file && re.test(repo.read(f)))) {
        out.push({ wall: "W8", message: `${file} exports ${name}, which no other file names. Drop the export, or the code if nothing uses it.` });
      }
    }
  }
  return out;
}

export type ToolText = { name: string; description?: string; input_schema: unknown };

/** W7: tools a kit module exports must match the same-named tool in its origin, unless measured. */
export async function w7KitToolOrigin(repo: Repo, toolsOf: (path: string) => Promise<ToolText[]>): Promise<Violation[]> {
  const out: Violation[] = [];
  for (const file of repo.files.filter((f) => f.startsWith("kit/") && isTs(f))) {
    const h = parseHeader(repo.read(file));
    if (!h.origin || h.origin === "none" || h.measured) continue;
    const kitTools = await toolsOf(file);
    if (kitTools.length === 0) continue;
    const originTools = await toolsOf(h.origin.path);
    for (const tool of kitTools) {
      const original = originTools.find((t) => t.name === tool.name);
      const same =
        original !== undefined &&
        stable(tool.description) === stable(original.description) &&
        stable(tool.input_schema) === stable(original.input_schema);
      if (same) continue;
      out.push({
        wall: "W7",
        key: `${file}#${tool.name}`,
        message:
          `${file}: ${tool.name}'s text differs from its origin, ${h.origin.path}${original ? "" : " (which has no such tool)"}. ` +
          `Callers cite the lesson's runs for this tool, and lesson runs carry no version stamp, so the kit ` +
          `keeps the lesson's wording. Pass your own text from the caller through the tool's factory, or add "// measured: <run>" to ` +
          `the header, naming the run that tested the new text.`,
      });
    }
  }
  return out;
}

/** JSON with object keys sorted, so key order doesn't count as a difference. */
function stable(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)))
      : v,
  );
}

/**
 * The model-visible tools a module exports: objects with a name and an input
 * schema, and tool factories (functions named like `cannotAnswerTool`), called
 * with no arguments to get their default text.
 */
export async function importTools(root: string, path: string): Promise<ToolText[]> {
  const mod = (await import(join(root, path))) as Record<string, unknown>;
  return Object.entries(mod)
    .map(([name, v]) => (typeof v === "function" && /^[a-z]\w*Tool$/.test(name) ? (v as () => unknown)() : v))
    .filter(
      (v): v is ToolText => typeof v === "object" && v !== null && typeof (v as ToolText).name === "string" && "input_schema" in v,
    );
}

// ── W9 · durable files cite experiments only through pinned links ────────────

export function w9ExperimentCitations(repo: Repo, root: string): Violation[] {
  const folders = [...new Set(repo.files.filter((f) => /^experiments\/\d\d-[^/]+\//.test(f)).map((f) => f.split("/").slice(0, 2).join("/")))];
  return folders.flatMap((rel) =>
    findBlockers(root, rel).map((blocker) => ({
      wall: "W9",
      key: blocker,
      message:
        `${blocker} (${rel}). Experiments are disposable and get retired, and a plain path breaks when ` +
        `they do. Link it pinned to a commit that holds it, with text that doesn't repeat the path: ` +
        `[experiment ${rel.slice(12, 14)}](https://github.com/<owner>/<repo>/tree/<sha>/${rel}).`,
    })),
  );
}

// ── W10 · replications stay separate and say what they copy ─────────────────

/** GitHub's heading anchor: lowercase, punctuation dropped, spaces to hyphens. */
export function slug(heading: string): string {
  return heading.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-");
}

export function w10Replications(repo: Repo): Violation[] {
  const out: Violation[] = [];
  for (const file of repo.files.filter((f) => /^(lessons|kit|envs|field|templates)\//.test(f) && f.endsWith(".ts"))) {
    for (const { spec } of importsOf(repo.read(file))) {
      if (!resolveSpec(file, spec).startsWith("replications/")) continue;
      out.push({
        wall: "W10",
        key: `${file} -> ${spec}`,
        message: `${file} imports ${spec}. Nothing durable imports a replication; a lesson links to it from its README instead.`,
      });
    }
  }
  const anchors = new Set(
    (repo.files.includes("docs/sources.md") ? repo.read("docs/sources.md") : "")
      .split("\n")
      .filter((l) => /^#{1,6} /.test(l))
      .map((l) => slug(l.replace(/^#+ /, ""))),
  );
  const names = [...new Set(repo.files.filter((f) => f.startsWith("replications/")).map((f) => f.split("/")[1] ?? ""))];
  for (const name of names.filter(Boolean)) {
    const readme = `replications/${name}/README.md`;
    const text = repo.files.includes(readme) ? repo.read(readme) : "";
    const section = (label: string) => text.match(new RegExp(`(?:^#+ ${label}\\b|\\*\\*${label}:?\\*\\*)([\\s\\S]*?)(?=^#+ |\\n\\*\\*[A-Z]|$(?![\\s\\S]))`, "m"))?.[1];
    const problems: [string, string][] = [];
    const upstream = section("Upstream");
    if (!upstream || !/https?:\/\//.test(upstream) || !/\b[0-9a-f]{7,40}\b/.test(upstream)) {
      problems.push(["Upstream", "the upstream repo's URL and the commit it copies"]);
    }
    const claim = section("Claim");
    const anchor = claim?.match(/sources\.md#([\w-]+)/)?.[1];
    if (!anchor || !anchors.has(anchor)) problems.push(["Claim", "a link to the docs/sources.md entry it tests, which must exist"]);
    if (!section("Differences")?.trim()) problems.push(["Differences", "what it simplifies, leaves out or guesses, with the upstream file for each"]);
    for (const [label, what] of problems) {
      out.push({
        wall: "W10",
        key: `${readme}: ${label}`,
        message: `${readme} has no usable ${label} section: it needs ${what}. A replication says what it copies and what it leaves out, so nobody takes it for the original.`,
      });
    }
  }
  return out;
}

// ── queue tripwire · format, pre-registration and limits ─────────────────────

/** Tripwire: docs/queue.jsonl format, pre-registered expectations and limits (<=3 open, <=$10, <=14d). */
export function wQueueLimits(repo: Repo, today?: string): Warning[] {
  if (!repo.files.includes("docs/queue.jsonl")) return [];
  return checkQueueText(repo.read("docs/queue.jsonl"), today).map((message) => ({ wall: "queue", message }));
}

// ── judging against the allowlist ───────────────────────────────────────────

export type Allow = Record<string, Record<string, number> | string[] | string>;

export type Verdict = { failures: string[]; fixed: string[]; shrunk: string[]; allowed: number };

/** New violations and grown ratchets fail; allowlisted ones pass; entries nothing matches are reported as fixed. */
export function judge(violations: readonly Violation[], allow: Allow): Verdict {
  const verdict: Verdict = { failures: [], fixed: [], shrunk: [], allowed: 0 };
  const seen = new Set<string>();
  for (const v of violations) {
    const listed = allow[v.wall];
    seen.add(`${v.wall} ${v.key}`);
    if (Array.isArray(listed) && listed.includes(v.key)) {
      verdict.allowed++;
    } else if (listed && typeof listed === "object" && !Array.isArray(listed) && v.key in listed) {
      const cap = listed[v.key] ?? 0;
      if (v.size !== undefined && v.size > cap) verdict.failures.push(`${v.wall} ${v.message} It's allowlisted at ${cap} and may shrink, not grow.`);
      else {
        verdict.allowed++;
        if (v.size !== undefined && v.size < cap) verdict.shrunk.push(`${v.wall} ${v.key}: ${cap} -> ${v.size}`);
      }
    } else {
      verdict.failures.push(`${v.wall} ${v.message}`);
    }
  }
  for (const [wall, listed] of Object.entries(allow)) {
    if (wall.startsWith("_") || typeof listed === "string") continue;
    const keys = Array.isArray(listed) ? listed : Object.keys(listed);
    for (const key of keys) if (!seen.has(`${wall} ${key}`)) verdict.fixed.push(`${wall} ${key}`);
  }
  return verdict;
}
