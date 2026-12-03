// origin: lessons/04-tool-design/shell.ts@4a5d3bb
// users: lessons/04-tool-design/c-one-vs-many.ts, lessons/06-control/e-sandbox.ts, lessons/07-evals/designs.ts
//
// A fake bash for the `bash` tool: a small interpreter over in-memory files.
//
// The model gets Anthropic's real bash tool definition, the one it was trained
// on, but every command runs here, against a Map of files. Nothing touches your
// disk, so there's nothing for a bad command to break. A real bash tool is the
// same design with your whole machine as the blast radius, unless it runs in a
// sandbox: lessons/06-control/sandbox.ts. Lessons 04c and 06e use this one.
//
// Like the real tool, it's a session: `cd` persists between calls until the
// model sends `restart`. Supported: pipes (|), sequences (; && ||), quotes,
// globs (* ?), $(...), and the commands in COMMANDS. Anything else is an
// error that says what *is* supported, because the model's prior is real bash
// and it has to learn this shell's limits from the errors.
type Result = { out: string; code: number };
/** `root` is kept without its trailing slash, so it's "" when the root is /. */
type Ctx = { files: Map<string, string>; root: string; cwd: string };
type Command = (args: string[], stdin: string, ctx: Ctx) => Result;

const MAX_OUTPUT = 20_000;

export class ShellError extends Error {}

export type Shell = { run: (command: string) => string; restart: () => void };

/**
 * A shell over `files`, whose keys are relative paths ("dir/name.md"). `root`
 * is the absolute directory the model sees them in, and starts in: `pwd`
 * prints it, and an absolute path resolves against it.
 */
export function createShell(files: Map<string, string>, root: string): Shell {
  if (!root.startsWith("/")) throw new Error(`createShell: the root must be an absolute path, not "${root}"`);
  const ctx: Ctx = { files, root: root.replace(/\/+$/, ""), cwd: "" };
  return {
    run(command) {
      let { out, code } = exec(command, ctx);
      if (out.length > MAX_OUTPUT) out = `${out.slice(0, MAX_OUTPUT)}\n[output truncated at ${MAX_OUTPUT} characters: narrow the command]`;
      return out === "" ? `(no output, exit code ${code})` : code === 0 ? out : `${out}\n(exit code ${code})`;
    },
    restart() {
      ctx.cwd = "";
    },
  };
}

function exec(input: string, ctx: Ctx): Result {
  // Models append these out of habit. Nothing here writes to stderr in a way
  // that matters, so drop them rather than fail the whole command.
  const line = input.replace(/\s*2>\s*\/dev\/null|\s*2>&1/g, "");
  const unquoted = line.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, "");
  for (const bad of ["`", ">", "<", "{", "}"]) {
    if (unquoted.includes(bad)) throw new ShellError(`this shell doesn't support "${bad}". ${SUPPORTED}`);
  }
  let out = "";
  let code = 0;
  // Split into `a ; b && c || d` parts, then each part into pipeline stages.
  for (const { op, text } of splitTop(line, /;|&&|\|\||\n/)) {
    if ((op === "&&" && code !== 0) || (op === "||" && code === 0)) continue;
    let stdin = "";
    for (const { text: stage } of splitTop(text, /\|/)) {
      const [first, ...rawArgs] = tokenize(substitute(stage, ctx));
      if (!first) throw new ShellError("empty command");
      const name = first.text;
      if (["for", "while", "if", "do", "then", "case"].includes(name)) {
        throw new ShellError(`this shell has no "${name}" (no loops or conditionals). ${SUPPORTED}`);
      }
      const command = COMMANDS[name];
      if (!command) throw new ShellError(`${name}: command not found. ${SUPPORTED}`);
      const args = rawArgs.flatMap((a) => expandGlob(a, ctx));
      ({ out: stdin, code } = command(args, stdin, ctx));
    }
    out += stdin;
  }
  return { out, code };
}

// ── parsing ─────────────────────────────────────────────────────────────────

/**
 * Replace each $(...) with its output, innermost first. This runs when the
 * command it's part of runs, as in bash, so `cd x && ls $(pwd)` sees the new
 * directory.
 */
function substitute(stage: string, ctx: Ctx): string {
  let text = stage;
  while (/\$\([^()]*\)/.test(text)) {
    text = text.replace(/\$\(([^()]*)\)/g, (_, inner: string) => exec(inner, ctx).out.trim().replace(/\n/g, " "));
  }
  return text;
}

type Token = { text: string; quoted: boolean };

/** Split on an operator, ignoring operators inside quotes and $(...). */
function splitTop(line: string, sep: RegExp): { op: string; text: string }[] {
  const parts: { op: string; text: string }[] = [];
  const at = new RegExp(`^(?:${sep.source})`);
  let quote = "";
  let depth = 0; // how many $( we're inside
  let start = 0;
  let op = "";
  for (let i = 0; i < line.length; i++) {
    const ch = line[i] as string;
    if (quote) {
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (line.startsWith("$(", i)) {
      depth++;
      i++;
      continue;
    }
    if (depth > 0) {
      if (ch === ")") depth--;
      continue;
    }
    const m = line.slice(i).match(at);
    if (m) {
      parts.push({ op, text: line.slice(start, i) });
      op = m[0];
      i += m[0].length - 1;
      start = i + 1;
    }
  }
  parts.push({ op, text: line.slice(start) });
  return parts.filter((p) => p.text.trim() !== "");
}

/** Words, with quotes removed. Quoted words aren't glob-expanded. */
function tokenize(stage: string): Token[] {
  const tokens: Token[] = [];
  const re = /'([^']*)'|"((?:\\.|[^"\\])*)"|(\S+)/g;
  for (const m of stage.matchAll(re)) {
    if (m[1] !== undefined) tokens.push({ text: m[1], quoted: true });
    else if (m[2] !== undefined) tokens.push({ text: m[2].replace(/\\(.)/g, "$1"), quoted: true });
    else tokens.push({ text: m[3] as string, quoted: false });
  }
  return tokens;
}

// ── paths ───────────────────────────────────────────────────────────────────
//
// Paths are stored relative to the root ("dir/name.md"). The model sees the
// root as the absolute path the caller gave createShell, its starting directory.

function resolve(ctx: Ctx, path: string): string {
  const absolute = path === "~" || path.startsWith("/");
  let rel = path.replace(/^~/, "");
  if (ctx.root && rel.startsWith(ctx.root)) rel = rel.slice(ctx.root.length).replace(/^\//, "");
  rel = rel.replace(/^\//, "");
  const parts: string[] = absolute ? [] : ctx.cwd.split("/").filter(Boolean);
  for (const p of rel.split("/")) {
    if (p === "" || p === ".") continue;
    if (p === "..") parts.pop();
    else parts.push(p);
  }
  return parts.join("/");
}

function allPaths(files: Map<string, string>): Set<string> {
  const paths = new Set<string>();
  for (const file of files.keys()) {
    paths.add(file);
    const parts = file.split("/");
    for (let i = 1; i < parts.length; i++) paths.add(parts.slice(0, i).join("/"));
  }
  return paths;
}

const isDir = (ctx: Ctx, path: string) => {
  const p = resolve(ctx, path);
  return p === "" || [...ctx.files.keys()].some((f) => f.startsWith(`${p}/`));
};

const read = (ctx: Ctx, path: string) => ctx.files.get(resolve(ctx, path));

/** Globs match against the files, and come back written the way the model wrote them. */
function expandGlob(token: Token, ctx: Ctx): string[] {
  if (token.quoted || !/[*?]/.test(token.text)) return [token.text];
  const full = resolve(ctx, token.text);
  const re = new RegExp(`^${full.replace(/[.+^$()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]")}$`);
  const prefix = token.text.slice(0, token.text.length - token.text.replace(/^(\.\/)+/, "").length);
  const base = token.text.startsWith("/") ? `${ctx.root}/` : ctx.cwd ? `${ctx.cwd}/` : "";
  const matches = [...allPaths(ctx.files)]
    .filter((p) => re.test(p))
    .sort()
    .map((p) => (token.text.startsWith("/") ? `${base}${p}` : `${prefix}${p.slice(base.length)}`));
  return matches.length ? matches : [token.text]; // bash leaves an unmatched glob as is
}

// ── helpers ─────────────────────────────────────────────────────────────────

/** Split args into flags and operands. `-n 5`, `-n5` and `-5` all set values.n. */
function parseArgs(args: string[], withValue: string[] = []) {
  const flags = new Set<string>();
  const values = new Map<string, string>();
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a.startsWith("-") && a.length > 1 && rest.length === 0) {
      if (/^-\d+$/.test(a)) values.set("n", a.slice(1));
      else if (withValue.includes(a.slice(1, 2))) values.set(a.slice(1, 2), a.length > 2 ? a.slice(2) : (args[++i] ?? ""));
      else for (const f of a.slice(1)) flags.add(f);
    } else rest.push(a);
  }
  return { flags, values, rest };
}

const missing = (cmd: string, ctx: Ctx, p: string) =>
  `${cmd}: ${p}: ${isDir(ctx, p) ? "Is a directory" : "No such file or directory"}\n`;

function readAll(paths: string[], stdin: string, ctx: Ctx, cmd: string): Result {
  if (paths.length === 0) return { out: stdin, code: 0 };
  let out = "";
  let code = 0;
  for (const p of paths) {
    const content = read(ctx, p);
    if (content === undefined) {
      out += missing(cmd, ctx, p);
      code = 1;
    } else out += content;
  }
  return { out, code };
}

const lines = (text: string) => (text === "" ? [] : text.replace(/\n$/, "").split("\n"));
const join = (xs: string[]) => (xs.length ? `${xs.join("\n")}\n` : "");

function unsupported(cmd: string, flags: Set<string>, allowed: string): void {
  for (const f of flags) {
    if (!allowed.includes(f)) {
      throw new ShellError(`${cmd}: option -${f} isn't supported here (supported: ${[...allowed].map((x) => `-${x}`).join(" ") || "none"})`);
    }
  }
}

/** head and tail: with several files, a header per file, as in bash. */
function ends(which: "head" | "tail"): Command {
  return (args, stdin, ctx) => {
    const { values, rest } = parseArgs(args, ["n"]);
    const n = Number(values.get("n") ?? 10);
    const take = (text: string) => (which === "head" ? lines(text).slice(0, n) : lines(text).slice(-n));
    if (rest.length <= 1) {
      const { out, code } = readAll(rest, stdin, ctx, which);
      return { out: join(take(out)), code };
    }
    const out = rest.map((p) => {
      const content = read(ctx, p);
      return content === undefined ? missing(which, ctx, p) : `==> ${p} <==\n${join(take(content))}`;
    });
    return { out: out.join("\n"), code: 0 };
  };
}

// ── commands ────────────────────────────────────────────────────────────────

const COMMANDS: Record<string, Command> = {
  cd(args, _stdin, ctx) {
    const target = args[0] ?? "~";
    if (!isDir(ctx, target)) return { out: `cd: ${target}: No such file or directory\n`, code: 1 };
    ctx.cwd = resolve(ctx, target);
    return { out: "", code: 0 };
  },

  pwd: (_args, _stdin, ctx) => ({ out: `${ctx.cwd ? `${ctx.root}/${ctx.cwd}` : ctx.root || "/"}\n`, code: 0 }),

  ls(args, _stdin, ctx) {
    const { flags, rest } = parseArgs(args);
    unsupported("ls", flags, "1laRd");
    const targets = rest.length ? rest : ["."];
    const out: string[] = [];
    for (const t of targets) {
      const dir = resolve(ctx, t);
      if (ctx.files.has(dir) || (flags.has("d") && isDir(ctx, t))) {
        out.push(t);
        continue;
      }
      if (!isDir(ctx, t)) return { out: `ls: cannot access '${t}': No such file or directory\n`, code: 2 };
      const prefix = dir ? `${dir}/` : "";
      const names = new Set(
        [...ctx.files.keys()].filter((f) => f.startsWith(prefix)).map((f) => f.slice(prefix.length).split("/")[0] as string),
      );
      if (targets.length > 1) out.push(`${t}:`);
      out.push(...[...names].sort());
    }
    return { out: join(out), code: 0 };
  },

  find(args, _stdin, ctx) {
    const start = args[0] && !args[0].startsWith("-") ? args[0] : ".";
    const nameAt = args.indexOf("-name");
    const name = nameAt >= 0 ? args[nameAt + 1] : undefined;
    const re = name ? new RegExp(`^${name.replace(/[.+^$()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`) : null;
    const root = resolve(ctx, start);
    const found = [...ctx.files.keys()]
      .filter((f) => !root || f.startsWith(`${root}/`))
      .filter((f) => !re || re.test(f.split("/").at(-1) as string))
      .sort()
      .map((f) => `${start.replace(/\/$/, "")}/${root ? f.slice(root.length + 1) : f}`);
    return { out: join(found), code: 0 };
  },

  cat: (args, stdin, ctx) => readAll(parseArgs(args).rest, stdin, ctx, "cat"),
  head: ends("head"),
  tail: ends("tail"),

  wc(args, stdin, ctx) {
    const { flags, rest } = parseArgs(args);
    unsupported("wc", flags, "lwc");
    const count = (text: string) => {
      if (flags.has("w")) return text.split(/\s+/).filter(Boolean).length;
      if (flags.has("c")) return text.length;
      return (text.match(/\n/g) ?? []).length;
    };
    if (rest.length === 0) return { out: `${count(stdin)}\n`, code: 0 };
    const rows = rest.map((p) => `${count(read(ctx, p) ?? "")} ${p}`);
    if (rest.length > 1) rows.push(`${rest.reduce((n, p) => n + count(read(ctx, p) ?? ""), 0)} total`);
    return { out: join(rows), code: 0 };
  },

  grep(args, stdin, ctx) {
    const { flags, values, rest } = parseArgs(args, ["e", "m", "A", "B", "C"]);
    unsupported("grep", flags, "ivclLnhHrREFwxo");
    const pattern = values.get("e") ?? rest.shift();
    if (pattern === undefined) return { out: "usage: grep [options] pattern [files]\n", code: 2 };
    let source = flags.has("F") ? pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : pattern;
    if (!flags.has("E") && !flags.has("F")) source = source.replace(/\\\|/g, "|").replace(/\\([(){}+?])/g, "$1"); // basic regex: \| means |
    if (flags.has("w")) source = `\\b(?:${source})\\b`;
    if (flags.has("x")) source = `^(?:${source})$`;
    const max = values.has("m") ? Number(values.get("m")) : Infinity;
    const re = new RegExp(source, flags.has("i") ? "i" : "");
    const after = Number(values.get("A") ?? values.get("C") ?? 0);
    const before = Number(values.get("B") ?? values.get("C") ?? 0);

    let targets = rest;
    if (flags.has("r") || flags.has("R")) {
      targets = (rest.length ? rest : ["."]).flatMap((p) => {
        const dir = resolve(ctx, p);
        if (ctx.files.has(dir)) return [p];
        const base = p === "." ? "" : `${p.replace(/\/$/, "")}/`;
        return [...ctx.files.keys()].filter((f) => !dir || f.startsWith(`${dir}/`)).sort().map((f) => base + (dir ? f.slice(dir.length + 1) : f));
      });
    }
    const sources = targets.length ? targets.map((p) => ({ name: p, text: read(ctx, p) })) : [{ name: "(stdin)", text: stdin }];
    const prefix = (targets.length > 1 || flags.has("H") || flags.has("r") || flags.has("R")) && !flags.has("h");
    const out: string[] = [];
    let matched = false;
    for (const { name, text } of sources) {
      if (text === undefined) {
        out.push(missing("grep", ctx, name).trim());
        continue;
      }
      const all = lines(text);
      const hits = all.map((_, i) => i).filter((i) => re.test(all[i] as string) !== flags.has("v")).slice(0, max);
      if (hits.length) matched = true;
      if (flags.has("l")) {
        if (hits.length) out.push(name);
      } else if (flags.has("L")) {
        if (!hits.length) out.push(name);
      } else if (flags.has("c")) out.push(prefix ? `${name}:${hits.length}` : `${hits.length}`);
      else {
        // With -A/-B/-C, show neighbors too, and "--" between separate groups.
        const shown = new Set(hits.flatMap((i) => Array.from({ length: before + after + 1 }, (_, k) => i - before + k)));
        let last = -2;
        for (const i of [...shown].filter((i) => i >= 0 && i < all.length).sort((a, b) => a - b)) {
          if ((before || after) && last >= 0 && i !== last + 1) out.push("--");
          last = i;
          const l = all[i] as string;
          const sep = hits.includes(i) ? ":" : "-";
          const body = flags.has("o") && hits.includes(i) ? (l.match(re)?.[0] ?? l) : l;
          out.push(`${prefix ? `${name}${sep}` : ""}${flags.has("n") ? `${i + 1}${sep}` : ""}${body}`);
        }
      }
    }
    return { out: join(out), code: matched || flags.has("L") ? 0 : 1 };
  },

  sort(args, stdin, ctx) {
    const { flags, rest } = parseArgs(args);
    unsupported("sort", flags, "rnu");
    let xs = lines(readAll(rest, stdin, ctx, "sort").out);
    xs = flags.has("n") ? xs.sort((a, b) => parseFloat(a) - parseFloat(b) || a.localeCompare(b)) : xs.sort();
    if (flags.has("r")) xs.reverse();
    if (flags.has("u")) xs = [...new Set(xs)];
    return { out: join(xs), code: 0 };
  },

  uniq(args, stdin) {
    const { flags } = parseArgs(args);
    unsupported("uniq", flags, "c");
    const out: { line: string; n: number }[] = [];
    for (const line of lines(stdin)) {
      const last = out.at(-1);
      if (last && last.line === line) last.n++;
      else out.push({ line, n: 1 });
    }
    return { out: join(out.map(({ line, n }) => (flags.has("c") ? `${String(n).padStart(7)} ${line}` : line))), code: 0 };
  },

  cut(args, stdin, ctx) {
    const { values, rest } = parseArgs(args, ["d", "f"]);
    const delim = values.get("d") ?? "\t";
    const fields = (values.get("f") ?? "1").split(",").map(Number);
    const rows = lines(readAll(rest, stdin, ctx, "cut").out).map((l) => {
      const parts = l.split(delim);
      return fields.map((f) => parts[f - 1] ?? "").join(delim);
    });
    return { out: join(rows), code: 0 };
  },

  echo: (args) => ({ out: `${args.join(" ")}\n`, code: 0 }),
  true: () => ({ out: "", code: 0 }),
  false: () => ({ out: "", code: 1 }),

  xargs(args, stdin, ctx) {
    const [name, ...base] = args;
    const command = name ? COMMANDS[name] : undefined;
    if (!command) throw new ShellError(`xargs: ${name ?? "(nothing)"}: command not found. ${SUPPORTED}`);
    return command([...base, ...stdin.split(/\s+/).filter(Boolean)], "", ctx);
  },
};

const SUPPORTED = `Supported: ${Object.keys(COMMANDS).join(", ")}, with | ; && || $(...) and globs. No awk, sed, loops or redirects.`;
