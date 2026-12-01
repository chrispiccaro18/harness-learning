// Record the disposition of a triaged finding to close the monitoring loop:
// appends to watch/decisions.jsonl (suppressing settled IDs on future runs)
// and optionally logs a dated entry under ## Evolution Log in watch/memory/<repo>.md.
//
// Usage:
//   npm run watch:record -- --repo opencode --id commit:a73b785 --outcome integrated \
//     --note "Removed codemode LIMITS caps" --pattern codemode-tool-compression \
//     --artifact docs/sources.md#opencode --log-memory

import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { appendDecision, appendMemoryEvolutionLine, type DecisionOutcome } from "./watch/decisions.ts";
import type { Watchlist } from "./watch/types.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const VALID_OUTCOMES = new Set<DecisionOutcome>(["integrated", "experimented", "deferred", "noise"]);

const { values } = parseArgs({
  options: {
    repo: { type: "string" },
    id: { type: "string" },
    outcome: { type: "string" },
    note: { type: "string" },
    pattern: { type: "string" },
    artifact: { type: "string" },
    "log-memory": { type: "boolean", default: false },
    watchlist: { type: "string", default: join(ROOT, "watch", "watchlist.json") },
    decisions: { type: "string", default: join(ROOT, "watch", "decisions.jsonl") },
  },
});

const repoQuery = values.repo;
const id = values.id;
const outcome = values.outcome as DecisionOutcome | undefined;
const note = values.note;

if (!repoQuery || !id || !outcome || !VALID_OUTCOMES.has(outcome) || !note) {
  console.error(
    "usage: npm run watch:record -- --repo <name> --id <finding-id> --outcome <integrated|experimented|deferred|noise> --note <text> [--pattern <slug>] [--artifact <path>] [--log-memory]",
  );
  process.exit(1);
}

const watchlist = JSON.parse(readFileSync(values.watchlist!, "utf8")) as Watchlist;
const repo = watchlist.repos.find((r) => r.name === repoQuery || r.repo === repoQuery);
if (!repo) {
  console.error(`Unknown repo "${repoQuery}". Known: ${watchlist.repos.map((r) => r.name).join(", ")}`);
  process.exit(1);
}

const date = new Date().toISOString().slice(0, 10);
appendDecision(values.decisions!, {
  date,
  repo: repo.repo,
  name: repo.name,
  id,
  outcome,
  note,
  ...(values.pattern ? { pattern_tag: values.pattern } : {}),
  ...(values.artifact ? { artifact: values.artifact } : {}),
});
console.log(`Recorded [${outcome}] ${id} for ${repo.repo} in ${relative(ROOT, values.decisions!)}`);

if (values["log-memory"] && repo.memory_file) {
  const memPath = join(ROOT, repo.memory_file);
  const suffix = [values.artifact ? `(${values.artifact})` : "", values.pattern ? `[pattern: \`${values.pattern}\`]` : ""]
    .filter(Boolean)
    .join(" ");
  const line = `- **${date} (\`${id}\`, ${outcome})**: ${note}${suffix ? ` ${suffix}` : ""}`;
  if (appendMemoryEvolutionLine(memPath, line)) {
    console.log(`Updated ${repo.memory_file}`);
  } else {
    console.warn(`Could not find "## Evolution Log" in ${repo.memory_file}`);
  }
}
