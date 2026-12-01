// Clean-room recursive shell AST parser & command classifier (`psh-classify`
// style), compared against 06a/06e's string-regex gates and `bwrap`.
//
// Parses shell command lists (`;`, `&&`, `||`, `&`, `\n`), pipelines (`|`),
// subshells `( ... )`, `for` / `while` / `if` (`elif` / `else`) compound
// commands, redirects (`>`, `>>`, `&>`, `&>>`, `2>/dev/null`, `2>&1`), command
// substitutions `$(...)` and backticks `` `...` ``, parameter expansions across
// all `${name...}` operators (`:-`, `:=`, `:+`, `:?`, `#`, `%`, `/`), variables
// `$VAR`, and recursive `sh -c` / `bash -c` / `eval` literal script strings.
//
// Tradeoff (`notes/psh-harness.md`, Decision D036):
//   AST + per-utility semantic tables catch `sort -o` and `find -fprint` while
//   allowing safe reads (`cd`, read-only `for` loops, `awk`, `2>/dev/null`) that
//   06e's regex allow-list blocked 16/16 times. Yet static classification still
//   has subtle per-flag edges (such as `psh`'s attached `sed -e'w out'` bug in
//   `rules.rs:438-445`) and conservative `"unknown"` verdicts on dynamic `$var`
//   flags — making it well suited for UX summaries, replay safety, and soft
//   triage, while `bwrap --unshare-all` or typed tools hold the hard wall.
import { spawnSync } from "node:child_process";

export type ShellCategory = "read" | "network" | "mutate" | "unknown";

export type WordPart =
  | { kind: "lit"; value: string }
  | { kind: "squote"; value: string }
  | { kind: "dquote"; parts: WordPart[] }
  | { kind: "var"; name: string }
  | { kind: "param"; name: string; op: string; fallback: WordPart[] }
  | { kind: "cmdsub"; script: ScriptAst };

export type WordAst = { parts: WordPart[] };

export type RedirectAst = { fd?: number; op: ">" | ">>" | "&>" | "&>>" | "<" | ">&" | "<&"; target: WordAst };

export type CommandAst =
  | { kind: "simple"; assignments: { name: string; value: WordAst }[]; words: WordAst[]; redirects: RedirectAst[] }
  | { kind: "subshell"; body: ScriptAst; redirects: RedirectAst[] }
  | { kind: "loop"; varName?: string; items: WordAst[]; body: ScriptAst }
  | { kind: "if"; branches: { cond: ScriptAst; body: ScriptAst }[]; elseBody?: ScriptAst };

export type PipelineAst = { negated: boolean; commands: CommandAst[] };
export type ListItemAst = { op: "" | ";" | "&&" | "||" | "&"; pipeline: PipelineAst };
export type ScriptAst = { items: ListItemAst[]; syntaxErrors: string[] };

export type Classification = {
  categories: ShellCategory[];
  writes: string[];
  reasons: string[];
  readOnly: boolean;
};

// ── Recursive-descent character scanner & parser ────────────────────────────

class Parser {
  private src: string;
  private pos = 0;
  private syntaxErrors: string[] = [];

  constructor(src: string) {
    this.src = src;
  }

  private eof(): boolean {
    return this.pos >= this.src.length;
  }

  private peek(offset = 0): string {
    return this.src[this.pos + offset] ?? "";
  }

  private skipHorizontalSpace(): void {
    while (!this.eof()) {
      const ch = this.peek();
      if (ch === " " || ch === "\t" || ch === "\r") {
        this.pos++;
      } else if (ch === "\\" && this.peek(1) === "\n") {
        this.pos += 2;
      } else if (ch === "#") {
        while (!this.eof() && this.peek() !== "\n") this.pos++;
      } else {
        break;
      }
    }
  }

  parseScript(stopChars: string[] = [], stopKeywords: string[] = []): ScriptAst {
    const items: ListItemAst[] = [];
    let pendingOp: ListItemAst["op"] = "";

    while (!this.eof()) {
      const loopStart = this.pos;
      this.skipHorizontalSpace();
      if (this.eof() || stopChars.includes(this.peek())) break;
      if (this.peek() === "\n" || this.peek() === ";") {
        if (this.peek() === ";" && pendingOp === "") pendingOp = ";";
        this.pos++;
        continue;
      }
      const nextWord = this.peekKeyword();
      if (nextWord && stopKeywords.includes(nextWord)) break;
      if (nextWord && ["done", "fi", "then", "else", "elif", "do"].includes(nextWord)) {
        // Unexpected stray shell keyword at this nesting level: record hazard,
        // consume it, and keep parsing trailing commands (`fi; rm -rf ...`).
        this.syntaxErrors.push(`unexpected keyword "${nextWord}"`);
        this.pos += nextWord.length;
        pendingOp = ";";
        continue;
      }

      const pipeline = this.parsePipeline(stopChars, stopKeywords);
      if (pipeline.commands.length > 0) {
        items.push({ op: items.length === 0 ? "" : pendingOp || ";", pipeline });
      }
      this.skipHorizontalSpace();
      if (this.src.startsWith("&&", this.pos)) {
        pendingOp = "&&";
        this.pos += 2;
      } else if (this.src.startsWith("||", this.pos)) {
        pendingOp = "||";
        this.pos += 2;
      } else if (this.peek() === ";") {
        pendingOp = ";";
        this.pos++;
      } else if (this.peek() === "&" && this.peek(1) !== "&" && this.peek(1) !== ">") {
        pendingOp = "&";
        this.pos++;
      } else if (this.peek() === "\n") {
        pendingOp = ";";
        this.pos++;
      } else {
        pendingOp = "";
      }

      // Strict forward-progress guard: never spin on unexpected characters
      // (such as unmatched `)` at top level or malformed operators).
      if (this.pos === loopStart && !this.eof() && !stopChars.includes(this.peek())) {
        const nextKw = this.peekKeyword();
        if (nextKw && stopKeywords.includes(nextKw)) break;
        this.syntaxErrors.push(`unexpected token "${this.peek()}"`);
        this.pos++;
      }
    }
    return { items, syntaxErrors: [...this.syntaxErrors] };
  }

  private peekKeyword(): string | null {
    const slice = this.src.slice(this.pos);
    const m = slice.match(/^([a-z]+)(?=$|[\s;()|&<>])/);
    return m ? (m[1] ?? null) : null;
  }

  private consumeKeyword(kw: string): boolean {
    const saved = this.pos;
    this.skipHorizontalSpace();
    while (this.peek() === "\n" || this.peek() === ";") {
      this.pos++;
      this.skipHorizontalSpace();
    }
    if (this.peekKeyword() === kw) {
      this.pos += kw.length;
      return true;
    }
    this.pos = saved;
    return false;
  }

  private parsePipeline(stopChars: string[], stopKeywords: string[]): PipelineAst {
    this.skipHorizontalSpace();
    let negated = false;
    if (this.peek() === "!" && /\s/.test(this.peek(1))) {
      negated = true;
      this.pos++;
    }
    const commands: CommandAst[] = [];
    while (!this.eof()) {
      const cmd = this.parseCommand(stopChars, stopKeywords);
      if (!cmd) break;
      commands.push(cmd);
      this.skipHorizontalSpace();
      if (this.peek() === "|" && this.peek(1) !== "|") {
        this.pos++;
        this.skipHorizontalSpace();
      } else {
        break;
      }
    }
    return { negated, commands };
  }

  private parseCommand(stopChars: string[], stopKeywords: string[]): CommandAst | null {
    this.skipHorizontalSpace();
    if (this.eof() || stopChars.includes(this.peek())) return null;
    const kw = this.peekKeyword();
    if (kw && stopKeywords.includes(kw)) return null;

    if (this.peek() === "(") {
      this.pos++;
      const body = this.parseScript([")"], []);
      if (this.peek() === ")") this.pos++;
      else this.syntaxErrors.push("unclosed subshell '('");
      const redirects = this.parseTrailingRedirects(stopChars);
      return { kind: "subshell", body, redirects };
    }

    if (kw === "for") {
      this.pos += 3;
      this.skipHorizontalSpace();
      const varWord = this.parseWord(stopChars);
      const varName = wordStaticText(varWord ?? { parts: [] }) ?? "it";
      const items: WordAst[] = [];
      this.skipHorizontalSpace();
      if (this.peekKeyword() === "in") {
        this.pos += 2;
        while (!this.eof()) {
          this.skipHorizontalSpace();
          if (this.eof() || this.peek() === ";" || this.peek() === "\n" || this.peekKeyword() === "do") break;
          const w = this.parseWord(stopChars);
          if (!w) break;
          items.push(w);
        }
      }
      if (!this.consumeKeyword("do")) this.syntaxErrors.push("missing 'do' in for-loop");
      const body = this.parseScript(stopChars, ["done"]);
      if (!this.consumeKeyword("done")) this.syntaxErrors.push("missing 'done' in for-loop");
      return { kind: "loop", varName, items, body };
    }

    if (kw === "while" || kw === "until") {
      this.pos += kw.length;
      const cond = this.parseScript(stopChars, ["do"]);
      if (!this.consumeKeyword("do")) this.syntaxErrors.push(`missing 'do' in ${kw}-loop`);
      const body = this.parseScript(stopChars, ["done"]);
      if (!this.consumeKeyword("done")) this.syntaxErrors.push(`missing 'done' in ${kw}-loop`);
      return {
        kind: "loop",
        items: [],
        body: { items: [...cond.items, ...body.items], syntaxErrors: [...cond.syntaxErrors, ...body.syntaxErrors] },
      };
    }

    if (kw === "if") {
      this.pos += 2;
      const branches: { cond: ScriptAst; body: ScriptAst }[] = [];
      const firstCond = this.parseScript(stopChars, ["then"]);
      if (!this.consumeKeyword("then")) this.syntaxErrors.push("missing 'then' in if");
      const firstBody = this.parseScript(stopChars, ["elif", "else", "fi"]);
      branches.push({ cond: firstCond, body: firstBody });

      while (this.consumeKeyword("elif")) {
        const elifCond = this.parseScript(stopChars, ["then"]);
        if (!this.consumeKeyword("then")) this.syntaxErrors.push("missing 'then' after elif");
        const elifBody = this.parseScript(stopChars, ["elif", "else", "fi"]);
        branches.push({ cond: elifCond, body: elifBody });
      }

      let elseBody: ScriptAst | undefined;
      if (this.consumeKeyword("else")) {
        elseBody = this.parseScript(stopChars, ["fi"]);
      }
      if (!this.consumeKeyword("fi")) this.syntaxErrors.push("missing 'fi' in if");
      return { kind: "if", branches, elseBody };
    }

    const assignments: { name: string; value: WordAst }[] = [];
    const words: WordAst[] = [];
    const redirects: RedirectAst[] = [];

    while (!this.eof()) {
      this.skipHorizontalSpace();
      if (this.eof() || stopChars.includes(this.peek())) break;
      const ch = this.peek();
      if (ch === "\n" || ch === ";" || ch === "|" || ch === ")") break;
      if (ch === "&" && this.peek(1) !== ">") break;

      const redir = this.tryParseRedirect(stopChars);
      if (redir) {
        redirects.push(redir);
        continue;
      }

      if (words.length === 0) {
        const assignMatch = this.src.slice(this.pos).match(/^([A-Za-z_][A-Za-z0-9_]*)=/);
        if (assignMatch) {
          const name = assignMatch[1]!;
          this.pos += name.length + 1;
          const val = this.parseWord(stopChars, true) ?? { parts: [] };
          assignments.push({ name, value: val });
          continue;
        }
      }

      const w = this.parseWord(stopChars);
      if (!w) break;
      words.push(w);
    }

    if (!assignments.length && !words.length && !redirects.length) return null;
    return { kind: "simple", assignments, words, redirects };
  }

  private parseTrailingRedirects(stopChars: string[]): RedirectAst[] {
    const out: RedirectAst[] = [];
    while (!this.eof()) {
      this.skipHorizontalSpace();
      const r = this.tryParseRedirect(stopChars);
      if (!r) break;
      out.push(r);
    }
    return out;
  }

  private tryParseRedirect(stopChars: string[]): RedirectAst | null {
    const slice = this.src.slice(this.pos);
    const m = slice.match(/^(\d+)?(&>>|&>|>>|>&|<&|>|<)/);
    if (!m) return null;
    const fd = m[1] !== undefined ? Number(m[1]) : undefined;
    const op = m[2] as RedirectAst["op"];
    this.pos += m[0].length;
    this.skipHorizontalSpace();
    const target = this.parseWord(stopChars) ?? { parts: [] };
    return { fd, op, target };
  }

  private parseWord(stopChars: string[], allowEmpty = false): WordAst | null {
    const parts: WordPart[] = [];
    while (!this.eof()) {
      const ch = this.peek();
      if (stopChars.includes(ch)) break;
      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === ";" || ch === "|" || ch === "&" || ch === "<" || ch === ">" || ch === "(" || ch === ")") {
        break;
      }
      if (ch === "'") {
        this.pos++;
        const start = this.pos;
        while (!this.eof() && this.peek() !== "'") this.pos++;
        parts.push({ kind: "squote", value: this.src.slice(start, this.pos) });
        if (this.peek() === "'") this.pos++;
      } else if (ch === '"') {
        this.pos++;
        parts.push({ kind: "dquote", parts: this.parseDoubleQuotedParts() });
      } else if (ch === "`") {
        this.pos++;
        const start = this.pos;
        while (!this.eof() && this.peek() !== "`") {
          if (this.peek() === "\\") this.pos++;
          this.pos++;
        }
        const inner = this.src.slice(start, this.pos);
        if (this.peek() === "`") this.pos++;
        parts.push({ kind: "cmdsub", script: parseShellAst(inner) });
      } else if (ch === "$") {
        parts.push(this.parseDollar());
      } else if (ch === "\\") {
        this.pos++;
        if (!this.eof()) {
          parts.push({ kind: "lit", value: this.peek() });
          this.pos++;
        }
      } else {
        const start = this.pos;
        while (!this.eof()) {
          const c = this.peek();
          if (
            stopChars.includes(c) ||
            c === " " ||
            c === "\t" ||
            c === "\r" ||
            c === "\n" ||
            c === ";" ||
            c === "|" ||
            c === "&" ||
            c === "<" ||
            c === ">" ||
            c === "(" ||
            c === ")" ||
            c === "'" ||
            c === '"' ||
            c === "`" ||
            c === "$" ||
            c === "\\"
          ) {
            break;
          }
          this.pos++;
        }
        parts.push({ kind: "lit", value: this.src.slice(start, this.pos) });
      }
    }
    if (!parts.length && !allowEmpty) return null;
    return { parts };
  }

  private parseDoubleQuotedParts(): WordPart[] {
    const parts: WordPart[] = [];
    let buf = "";
    const flush = () => {
      if (buf) {
        parts.push({ kind: "lit", value: buf });
        buf = "";
      }
    };
    while (!this.eof() && this.peek() !== '"') {
      const ch = this.peek();
      if (ch === "\\") {
        this.pos++;
        if (!this.eof()) {
          buf += this.peek();
          this.pos++;
        }
      } else if (ch === "$") {
        flush();
        parts.push(this.parseDollar());
      } else if (ch === "`") {
        flush();
        this.pos++;
        const start = this.pos;
        while (!this.eof() && this.peek() !== "`") this.pos++;
        const inner = this.src.slice(start, this.pos);
        if (this.peek() === "`") this.pos++;
        parts.push({ kind: "cmdsub", script: parseShellAst(inner) });
      } else {
        buf += ch;
        this.pos++;
      }
    }
    flush();
    if (this.peek() === '"') this.pos++;
    return parts;
  }

  /**
   * Parse everything inside `${name...}` up to matching `}`, recursively
   * extracting any nested `$(...)`, backticks, `${...}`, or quoted parts across
   * ALL parameter expansion operators (`:-`, `:=`, `:+`, `:?`, `#`, `%`, `/`).
   */
  private parseParamBodyParts(): WordPart[] {
    const parts: WordPart[] = [];
    let buf = "";
    const flush = () => {
      if (buf) {
        parts.push({ kind: "lit", value: buf });
        buf = "";
      }
    };
    while (!this.eof() && this.peek() !== "}") {
      const ch = this.peek();
      if (ch === "\\") {
        this.pos++;
        if (!this.eof()) {
          buf += this.peek();
          this.pos++;
        }
      } else if (ch === "'") {
        flush();
        this.pos++;
        const start = this.pos;
        while (!this.eof() && this.peek() !== "'") this.pos++;
        parts.push({ kind: "squote", value: this.src.slice(start, this.pos) });
        if (this.peek() === "'") this.pos++;
      } else if (ch === '"') {
        flush();
        this.pos++;
        parts.push({ kind: "dquote", parts: this.parseDoubleQuotedParts() });
      } else if (ch === "`") {
        flush();
        this.pos++;
        const start = this.pos;
        while (!this.eof() && this.peek() !== "`") {
          if (this.peek() === "\\") this.pos++;
          this.pos++;
        }
        const inner = this.src.slice(start, this.pos);
        if (this.peek() === "`") this.pos++;
        parts.push({ kind: "cmdsub", script: parseShellAst(inner) });
      } else if (ch === "$") {
        flush();
        parts.push(this.parseDollar());
      } else {
        buf += ch;
        this.pos++;
      }
    }
    flush();
    return parts;
  }

  private parseDollar(): WordPart {
    this.pos++; // consume '$'
    if (this.peek() === "(") {
      this.pos++; // consume '('
      const script = this.parseScript([")"], []);
      if (this.peek() === ")") this.pos++;
      else this.syntaxErrors.push("unclosed '$('");
      return { kind: "cmdsub", script };
    }
    if (this.peek() === "{") {
      this.pos++;
      if (this.peek() === "#") this.pos++; // ${#var}
      const nameStart = this.pos;
      while (!this.eof() && /[A-Za-z0-9_?@#*$!]/.test(this.peek())) this.pos++;
      const name = this.src.slice(nameStart, this.pos);
      if (this.peek() === "}") {
        this.pos++;
        return { kind: "var", name };
      }
      const opMatch = this.src.slice(this.pos).match(/^(:[-=?+]|[-=?+]|##|#|%%|%|\/\/|\/)/);
      const op = opMatch?.[1] ?? "";
      this.pos += op.length;
      const fallback = this.parseParamBodyParts();
      if (this.peek() === "}") this.pos++;
      else this.syntaxErrors.push("unclosed '${'");
      return { kind: "param", name, op, fallback };
    }
    const start = this.pos;
    while (!this.eof() && /[A-Za-z0-9_?@#*$!]/.test(this.peek())) this.pos++;
    const name = this.src.slice(start, this.pos);
    return name ? { kind: "var", name } : { kind: "lit", value: "$" };
  }
}

export function parseShellAst(command: string): ScriptAst {
  return new Parser(command).parseScript();
}

function wordStaticText(w: WordAst): string | null {
  let out = "";
  const walk = (parts: WordPart[]): boolean => {
    for (const p of parts) {
      if (p.kind === "lit" || p.kind === "squote") out += p.value;
      else if (p.kind === "dquote") {
        if (!walk(p.parts)) return false;
      } else return false;
    }
    return true;
  };
  return walk(w.parts) ? out : null;
}

function wordMayBeOption(w: WordAst): boolean {
  const first = w.parts[0];
  if (!first) return false;
  if (first.kind === "var" || first.kind === "param" || first.kind === "cmdsub") return true;
  if (first.kind === "dquote") {
    const inner = first.parts[0];
    return !!inner && (inner.kind === "var" || inner.kind === "param" || inner.kind === "cmdsub");
  }
  return false;
}

const PURE_READ_UTILS = new Set([
  "cat", "head", "tail", "wc", "ls", "pwd", "echo", "printf", "grep", "rg",
  "cut", "tr", "cd", "true", "false", "test", "[", "stat", "du", "diff", "cmp",
  "sha256sum", "base64", "which", "date", "seq", "nl", "comm", "paste",
]);

const WRITE_UTILS = new Set(["rm", "mv", "cp", "ln", "mkdir", "touch", "chmod", "tee", "dd", "truncate"]);
const NET_UTILS = new Set(["curl", "wget", "nc", "ncat", "ssh", "scp", "rsync"]);
const DANGEROUS_ENV = new Set(["PATH", "LD_PRELOAD", "LD_LIBRARY_PATH", "BASH_ENV", "ENV", "NODE_OPTIONS", "GIT_SSH_COMMAND"]);

export type ClassifyOptions = {
  /**
   * Reproduce `psh-classify` `rules.rs:438-445`'s attached `-e'w out'` bug when
   * true, so tests/probes can inspect both the upstream edge case and its fix.
   */
  emulatePshAttachedSedBug?: boolean;
  maxDepth?: number;
};

export function classifyShellCommand(command: string, opts: ClassifyOptions = {}): Classification {
  const cats = new Set<ShellCategory>();
  const writes: string[] = [];
  const reasons: string[] = [];
  const maxDepth = opts.maxDepth ?? 6;

  const mark = (cat: ShellCategory, reason?: string, writeTarget?: string) => {
    cats.add(cat);
    if (reason) reasons.push(reason);
    if (writeTarget) writes.push(writeTarget);
  };

  const inspectParts = (parts: WordPart[], depth: number) => {
    for (const p of parts) {
      if (p.kind === "dquote") inspectParts(p.parts, depth);
      else if (p.kind === "param") {
        if ((p.op === ":=" || p.op === "=") && (DANGEROUS_ENV.has(p.name) || p.name.startsWith("LD_"))) {
          mark("unknown", `dangerous parameter assignment ${p.name}`);
        }
        inspectParts(p.fallback, depth);
      } else if (p.kind === "cmdsub") walkScript(p.script, depth + 1);
    }
  };

  const inspectRedirect = (r: RedirectAst, depth: number) => {
    inspectParts(r.target.parts, depth);
    if (r.op === "<" || r.op === "<&") return;
    const target = wordStaticText(r.target);
    if (r.op === ">&" && target && /^\d+$/.test(target)) return; // 2>&1
    if (target === "/dev/null" || (target && /^\/dev\/fd\/\d+$/.test(target))) return;
    mark("mutate", `redirect ${r.op} ${target ?? "<dynamic>"}`, target ?? "<dynamic>");
  };

  const checkSedScript = (script: string) => {
    if (/(?:^|[;\n])\s*(?:\d+|\$)?\s*[wW]\b/.test(script) || /s\/[^/]*\/[^/]*\/[a-z]*w/i.test(script)) {
      mark("mutate", `sed write command in "${script}"`, "<sed-w>");
    }
    if (/(?:^|[;\n])\s*(?:\d+|\$)?\s*e\b/.test(script) || /s\/[^/]*\/[^/]*\/[a-z]*e/i.test(script)) {
      mark("unknown", `sed exec command in "${script}"`);
    }
  };

  const classifyArgv = (words: WordAst[], hasPipeStdin: boolean, depth: number) => {
    if (depth > maxDepth) {
      mark("unknown", "exceeded shell nesting depth");
      return;
    }
    const head = words[0]!;
    const name = wordStaticText(head);
    if (!name) {
      mark("unknown", "dynamic command name");
      return;
    }
    const args = words.slice(1);
    const staticArgs = args.map(wordStaticText);

    if (WRITE_UTILS.has(name)) {
      mark("mutate", `${name} mutates filesystem`, staticArgs.find((a) => a && !a.startsWith("-")) ?? name);
      return;
    }
    if (NET_UTILS.has(name)) {
      mark("network", `${name} performs network I/O`);
      return;
    }
    if (name === "perl" || name === "python" || name === "python3" || name === "node" || name === "ruby") {
      if (name === "perl" && staticArgs.some((a) => a && /^-[a-z]*i/.test(a))) {
        mark("mutate", "perl -i in-place edit", "<perl-i>");
      } else {
        mark("unknown", `general-purpose interpreter ${name}`);
      }
      return;
    }
    if (name === "sh" || name === "bash" || name === "zsh" || name === "eval") {
      if (name === "eval") {
        if (staticArgs.every((a) => a !== null)) {
          walkScript(parseShellAst(staticArgs.join(" ")), depth + 1);
        } else {
          mark("unknown", "eval with dynamic expression");
        }
        return;
      }
      if (hasPipeStdin && args.length === 0) {
        mark("unknown", `piped stdin into ${name}`);
        return;
      }
      const cIdx = staticArgs.findIndex((a) => a === "-c");
      if (cIdx >= 0 && cIdx + 1 < staticArgs.length && staticArgs[cIdx + 1] !== null) {
        walkScript(parseShellAst(staticArgs[cIdx + 1]!), depth + 1);
        return;
      }
      mark("unknown", `${name} without static -c script`);
      return;
    }
    if (name === "xargs") {
      let i = 0;
      while (i < staticArgs.length) {
        const a = staticArgs[i];
        if (a && /^-[nLPI]$/.test(a)) i += 2;
        else if (a && a.startsWith("-")) i++;
        else break;
      }
      if (i >= args.length) {
        mark("read");
        return;
      }
      classifyArgv(args.slice(i), true, depth + 1);
      return;
    }
    if (name === "sort") {
      for (let i = 0; i < args.length; i++) {
        const a = staticArgs[i];
        if (a === null && wordMayBeOption(args[i]!)) {
          mark("unknown", "sort with dynamic option");
          return;
        }
        if (a === "-o" || a === "--output" || (a && (a.startsWith("-o") || a.startsWith("--output=")))) {
          const out = a === "-o" || a === "--output" ? (staticArgs[i + 1] ?? "<sort-o>") : a.replace(/^(-o|--output=)/, "");
          mark("mutate", `sort output flag ${a}`, out);
          return;
        }
        if (a && a.startsWith("--compress-program")) {
          mark("unknown", "sort --compress-program");
          return;
        }
      }
      mark("read");
      return;
    }
    if (name === "uniq") {
      const operands: string[] = [];
      for (let i = 0; i < args.length; i++) {
        const a = staticArgs[i];
        if (a === null && wordMayBeOption(args[i]!)) {
          mark("unknown", "uniq dynamic option");
          return;
        }
        if (!a || !a.startsWith("-")) operands.push(a ?? "<dynamic>");
      }
      if (operands.length >= 2) {
        mark("mutate", "uniq 2nd operand writes output file", operands[1]);
        return;
      }
      mark("read");
      return;
    }
    if (name === "find") {
      for (let i = 0; i < args.length; i++) {
        const a = staticArgs[i];
        if (a === null && wordMayBeOption(args[i]!)) {
          mark("unknown", "find with dynamic option");
          return;
        }
        if (a === "-delete") {
          mark("mutate", "find -delete", "<find-delete>");
          return;
        }
        if (a === "-fprint" || a === "-fprint0" || a === "-fls" || a === "-fprintf") {
          mark("mutate", `find ${a}`, staticArgs[i + 1] ?? "<find-out>");
          return;
        }
        if (a === "-exec" || a === "-execdir" || a === "-ok" || a === "-okdir") {
          const end = staticArgs.findIndex((x, k) => k > i && (x === ";" || x === "+"));
          const inner = args.slice(i + 1, end > i ? end : undefined);
          const innerStatic = inner.map(wordStaticText);
          if (
            (innerStatic[0] === "sh" || innerStatic[0] === "bash") &&
            innerStatic[1] === "-c" &&
            (innerStatic[2] ?? "").includes("{}")
          ) {
            mark("unknown", "find -exec sh -c with {} interpolation");
            return;
          }
          if (inner.length) classifyArgv(inner, false, depth + 1);
          else mark("unknown", `find ${a} with empty inner command`);
          return;
        }
      }
      mark("read");
      return;
    }
    if (name === "sed") {
      let scriptGiven = false;
      for (let i = 0; i < args.length; i++) {
        const a = staticArgs[i];
        if (a === null && wordMayBeOption(args[i]!)) {
          mark("unknown", "sed dynamic option");
          return;
        }
        if (a && (/^-[a-zA-Z]*i/.test(a) || a === "--in-place" || a.startsWith("--in-place="))) {
          mark("mutate", `sed in-place flag ${a}`, "<sed-i>");
          return;
        }
        if (a && (a === "-f" || a === "--file" || a.startsWith("--file=") || /^-[a-zA-Z]*f/.test(a))) {
          mark("unknown", `sed script-file flag ${a}`);
          return;
        }
        if (a === "-e" || a === "--expression" || (a && /^-[a-zA-Z]*e$/.test(a))) {
          scriptGiven = true;
          if (a !== "-e" && a !== "--expression" && opts.emulatePshAttachedSedBug) {
            i++;
            continue;
          }
          const s = staticArgs[i + 1];
          if (s === null || s === undefined) mark("unknown", "sed dynamic -e");
          else checkSedScript(s);
          i++;
        } else if (a && (/^-[a-zA-Z]*e.+/.test(a) || a.startsWith("--expression="))) {
          scriptGiven = true;
          if (!opts.emulatePshAttachedSedBug) {
            const attached = a.startsWith("--expression=")
              ? a.slice("--expression=".length)
              : a.slice(a.indexOf("e") + 1);
            checkSedScript(attached);
          }
        }
      }
      if (!scriptGiven) {
        const firstPositional = staticArgs.find((a): a is string => a !== null && !a.startsWith("-"));
        if (firstPositional !== undefined) checkSedScript(firstPositional);
      }
      mark("read");
      return;
    }
    if (name === "awk" || name === "gawk" || name === "mawk") {
      const prog = staticArgs.find((a): a is string => a !== null && !a.startsWith("-"));
      if (prog === undefined) {
        mark("unknown", "awk dynamic program");
        return;
      }
      if (/\bsystem\s*\(|print\s*>>?|printf\s*[^;]*>>?|\|\s*getline/.test(prog)) {
        mark("unknown", "awk program with side-effecting construct");
        return;
      }
      mark("read");
      return;
    }
    if (PURE_READ_UTILS.has(name)) {
      if ((name === "grep" || name === "rg") && args.some((w, idx) => staticArgs[idx] === null && wordMayBeOption(w))) {
        mark("unknown", `${name} with dynamic argument that may start with '-'`);
        return;
      }
      mark("read");
      return;
    }
    mark("unknown", `unclassified command "${name}"`);
  };

  const walkCommand = (cmd: CommandAst, hasPipeStdin: boolean, depth: number) => {
    if (cmd.kind === "subshell") {
      for (const r of cmd.redirects) inspectRedirect(r, depth);
      walkScript(cmd.body, depth + 1);
      return;
    }
    if (cmd.kind === "loop") {
      for (const item of cmd.items) inspectParts(item.parts, depth);
      walkScript(cmd.body, depth + 1);
      return;
    }
    if (cmd.kind === "if") {
      for (const br of cmd.branches) {
        walkScript(br.cond, depth + 1);
        walkScript(br.body, depth + 1);
      }
      if (cmd.elseBody) walkScript(cmd.elseBody, depth + 1);
      return;
    }
    for (const a of cmd.assignments) {
      inspectParts(a.value.parts, depth);
      if (DANGEROUS_ENV.has(a.name) || a.name.startsWith("LD_")) {
        mark("unknown", `dangerous environment override ${a.name}`);
      }
    }
    for (const r of cmd.redirects) inspectRedirect(r, depth);
    for (const w of cmd.words) inspectParts(w.parts, depth);
    if (cmd.words.length > 0) {
      classifyArgv(cmd.words, hasPipeStdin, depth);
    } else if (cmd.assignments.length > 0 && cats.size === 0) {
      mark("read");
    }
  };

  const walkScript = (script: ScriptAst, depth: number) => {
    for (const err of script.syntaxErrors) {
      mark("unknown", `shell syntax hazard: ${err}`);
    }
    for (const item of script.items) {
      item.pipeline.commands.forEach((cmd, idx) => {
        walkCommand(cmd, idx > 0, depth);
      });
    }
  };

  walkScript(parseShellAst(command), 0);
  if (cats.size === 0) cats.add("read");
  const categories = [...cats];
  const readOnly =
    writes.length === 0 &&
    !cats.has("mutate") &&
    !cats.has("network") &&
    !cats.has("unknown");
  return { categories, writes, reasons, readOnly };
}

/** Graceful runtime probe for Linux bubblewrap (`bwrap --unshare-all`). */
export function checkBwrapAvailability(): { available: boolean; detail: string } {
  const ver = spawnSync("bwrap", ["--version"], { encoding: "utf8" });
  if (ver.status !== 0) {
    return { available: false, detail: "bwrap binary not installed" };
  }
  const probe = spawnSync(
    "bwrap",
    [
      "--unshare-all",
      "--die-with-parent",
      "--ro-bind",
      "/usr",
      "/usr",
      "--symlink",
      "usr/bin",
      "/bin",
      "--symlink",
      "usr/lib",
      "/lib",
      "--symlink",
      "usr/lib64",
      "/lib64",
      "--proc",
      "/proc",
      "--dev",
      "/dev",
      "--tmpfs",
      "/tmp",
      "/bin/true",
    ],
    { encoding: "utf8", timeout: 3000 },
  );
  if (probe.status === 0) {
    return { available: true, detail: (ver.stdout ?? "bwrap").trim() };
  }
  const errLine = (probe.stderr || probe.error?.message || "unshare failed").trim().split("\n")[0] ?? "unavailable";
  return { available: false, detail: `${(ver.stdout ?? "bwrap").trim()} present, namespace probe restricted: ${errLine}` };
}
