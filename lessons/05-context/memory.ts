// Storage for Anthropic's memory tool (`memory_20250818`), hand-written.
//
// Like lesson 04's bash tool, the API defines the tool and the model knows
// how to use it, but running it is the harness's job. The model sends file
// commands on paths under /memories, and this maps them onto a real folder,
// so the memory outlives the process and you can open the files yourself.
//
// The SDK has a helper for this (`betaMemoryTool` in
// @anthropic-ai/sdk/helpers/beta/memory). This is the hand-written version.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

export class MemoryError extends Error {}

type Command =
  | { command: "view"; path: string; view_range?: number[] }
  | { command: "create"; path: string; file_text: string }
  | { command: "str_replace"; path: string; old_str: string; new_str: string }
  | { command: "insert"; path: string; insert_line: number; insert_text: string }
  | { command: "delete"; path: string }
  | { command: "rename"; old_path: string; new_path: string };

/** A memory store rooted at `root`. Every path the model sends must be under /memories. */
export function createMemory(root: string) {
  mkdirSync(root, { recursive: true });

  // The model's paths are untrusted input. "/memories/../../.env" must not
  // reach outside the folder.
  const real = (path: string) => {
    if (path !== "/memories" && !path.startsWith("/memories/")) throw new MemoryError(`Paths must start with /memories, not "${path}".`);
    const full = resolve(root, `.${path.slice("/memories".length)}`);
    const inside = relative(root, full);
    if (inside.startsWith("..") || resolve(root, inside) !== full) throw new MemoryError(`"${path}" is outside /memories.`);
    return full;
  };
  const read = (path: string) => {
    const full = real(path);
    if (!existsSync(full) || statSync(full).isDirectory()) throw new MemoryError(`No file at ${path}.`);
    return readFileSync(full, "utf8");
  };

  function run(c: Command): string {
    switch (c.command) {
      case "view": {
        const full = real(c.path);
        if (!existsSync(full)) throw new MemoryError(`Nothing at ${c.path}.`);
        if (statSync(full).isDirectory()) {
          const files = readdirSync(full, { recursive: true, encoding: "utf8" }).filter((f) => !statSync(join(full, f)).isDirectory());
          if (!files.length) return `${c.path} is empty.`;
          return [`Files in ${c.path}:`, ...files.sort().map((f) => `- ${join(c.path, f)} (${statSync(join(full, f)).size} bytes)`)].join("\n");
        }
        const lines = readFileSync(full, "utf8").split("\n");
        const [from, to] = c.view_range ?? [1, lines.length];
        return lines
          .slice((from ?? 1) - 1, to === -1 ? undefined : to)
          .map((line, i) => `${String(i + (from ?? 1)).padStart(4)}\t${line}`)
          .join("\n");
      }
      case "create": {
        const full = real(c.path);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, c.file_text);
        return `Wrote ${c.path}.`;
      }
      case "str_replace": {
        const text = read(c.path);
        const n = text.split(c.old_str).length - 1;
        if (n !== 1) throw new MemoryError(`old_str appears ${n} times in ${c.path}. It must appear exactly once.`);
        writeFileSync(real(c.path), text.split(c.old_str).join(c.new_str));
        return `Edited ${c.path}.`;
      }
      case "insert": {
        const lines = read(c.path).split("\n");
        if (c.insert_line < 0 || c.insert_line > lines.length) throw new MemoryError(`insert_line must be 0 to ${lines.length}.`);
        lines.splice(c.insert_line, 0, c.insert_text);
        writeFileSync(real(c.path), lines.join("\n"));
        return `Inserted into ${c.path}.`;
      }
      case "delete": {
        const full = real(c.path);
        if (full === resolve(root)) throw new MemoryError("Won't delete /memories itself.");
        if (!existsSync(full)) throw new MemoryError(`Nothing at ${c.path}.`);
        rmSync(full, { recursive: true });
        return `Deleted ${c.path}.`;
      }
      case "rename": {
        const [from, to] = [real(c.old_path), real(c.new_path)];
        if (!existsSync(from)) throw new MemoryError(`Nothing at ${c.old_path}.`);
        if (existsSync(to)) throw new MemoryError(`${c.new_path} already exists.`);
        mkdirSync(dirname(to), { recursive: true });
        renameSync(from, to);
        return `Renamed ${c.old_path} to ${c.new_path}.`;
      }
      default:
        throw new MemoryError(`Unknown command "${(c as { command: string }).command}".`);
    }
  }

  /** Every file and its contents, for printing what a run remembered. */
  const dump = () =>
    readdirSync(root, { recursive: true, encoding: "utf8" })
      .filter((f) => !statSync(join(root, f)).isDirectory())
      .sort()
      .map((f) => ({ path: `/memories/${f}`, text: readFileSync(join(root, f), "utf8") }));

  return { run: (input: unknown) => run(input as Command), dump };
}
