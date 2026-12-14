// Structured source & claim ledger (`docs/sources.jsonl`) + compact Markdown renderer (`docs/sources.md`).
//
// Keeps deep code walkthroughs in `notes/<slug>.md` while storing every
// testable claim and compact source card as machine-readable JSONL so:
//   - `ingest-source` appends 1 JSON line instead of reading/editing a 400+ KB doc
//   - `watch`, `observatory:drift`, and `rioja/candidates.ts` query untested claims in ms
//   - `docs/sources.md` stays compact (~80% smaller) while preserving every `###` anchor
//     and `*Revisit when*` trigger required by W3, W4, W10, and watch triage.
//
// Usage:
//   npm run sources -- migrate          # one-time extract from docs/sources.md -> docs/sources.jsonl + compact render
//   npm run sources -- render           # regenerate docs/sources.md from docs/sources.jsonl
//   npm run sources -- list-untested [--json]
//   npm run sources -- check            # verify docs/sources.jsonl schema and docs/sources.md sync

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export type SourceClaimRecord = {
  kind: "claim";
  id: string;
  claim: string;
  from: string;
  evidence: string;
  where_to_test: string;
  status: string;
};

export type SourceEntryRecord = {
  kind: "source";
  id: string;
  section: string;
  heading: string;
  summary: string;
};

export type SourcesRecord = SourceClaimRecord | SourceEntryRecord;

const SOURCES_INTRO = `# Sources: outside ideas, as claims to test

This repo is a place to try things, and a lot of what's worth trying comes
from other people's harnesses. Every claim lives in structured JSONL
([\`docs/sources.jsonl\`](sources.jsonl)); this file is its compact rendered index
(\`npm run sources -- render\`). Deep first-hand code walkthroughs live in
\`notes/\`, never here (W4).

- **Be skeptical:** every source is a lead, not an authority — including
  Anthropic's own posts. Only a run here moves a claim's status.
- **Evidence kinds:** *measured* (rerunnable numbers), *described* (author's
  own system), *secondhand*, or *argued*.
- **Every tested status ends with *Revisit when*:** the change (new model,
  longer session, scale, or drifting data) that would reopen the claim.
- **To add a source:** append to \`docs/sources.jsonl\` (or run \`npm run sources -- render\`)
  and put full analysis notes in \`notes/<slug>-harness.md\`.
`;

/** Parse `docs/sources.jsonl` into typed claim and source records. */
export function parseSourcesJsonl(text: string): { claims: SourceClaimRecord[]; sources: SourceEntryRecord[]; errors: string[] } {
  const claims: SourceClaimRecord[] = [];
  const sources: SourceEntryRecord[] = [];
  const errors: string[] = [];
  const seenIds = new Set<string>();

  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!.trim();
    if (!raw) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(raw) as Record<string, unknown>;
    } catch (err) {
      errors.push(`line ${i + 1}: invalid JSON (${(err as Error).message})`);
      continue;
    }
    const id = typeof obj.id === "string" ? obj.id : "";
    if (!id) {
      errors.push(`line ${i + 1}: missing id`);
      continue;
    }
    if (seenIds.has(id)) {
      errors.push(`line ${i + 1}: duplicate id "${id}"`);
      continue;
    }
    seenIds.add(id);

    if (obj.kind === "claim") {
      if (typeof obj.claim !== "string" || typeof obj.status !== "string") {
        errors.push(`line ${i + 1}: claim record ${id} missing claim or status`);
        continue;
      }
      claims.push({
        kind: "claim",
        id,
        claim: obj.claim,
        from: String(obj.from ?? ""),
        evidence: String(obj.evidence ?? ""),
        where_to_test: String(obj.where_to_test ?? ""),
        status: obj.status,
      });
    } else if (obj.kind === "source") {
      if (typeof obj.section !== "string" || typeof obj.heading !== "string" || typeof obj.summary !== "string") {
        errors.push(`line ${i + 1}: source record ${id} missing section, heading, or summary`);
        continue;
      }
      sources.push({
        kind: "source",
        id,
        section: obj.section,
        heading: obj.heading,
        summary: obj.summary,
      });
    } else {
      errors.push(`line ${i + 1}: unknown kind "${String(obj.kind)}"`);
    }
  }
  return { claims, sources, errors };
}

/** Compress a verbose Markdown source section to its essential URL/note links + concise summary (~350 chars max). */
function compressSourceBody(body: string): string {
  const lines = body
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !/^\|[-:| ]+\|$/.test(l));

  if (lines.length === 0) return "";

  const kept: string[] = [];
  let charBudget = 420;

  // Always preserve any line linking to `notes/` or `lessons/` or `replications/` or containing `http` or `Revisit when`
  const priorityLines = lines.filter(
    (l) =>
      /\(\.\.\/(notes|lessons|replications)\//.test(l) ||
      /https?:\/\//.test(l) ||
      /\*Revisit when\*/i.test(l),
  );

  for (const l of priorityLines.slice(0, 3)) {
    const clean = l.replace(/^[-*]\s+/, "");
    kept.push(clean.length > 260 ? `${clean.slice(0, 257)}…` : clean);
    charBudget -= Math.min(clean.length, 260);
  }

  for (const l of lines) {
    if (kept.length >= 3 || charBudget <= 60) break;
    const clean = l.replace(/^[-*]\s+/, "");
    if (kept.some((k) => k.startsWith(clean.slice(0, 40)))) continue;
    const clipped = clean.length > charBudget ? `${clean.slice(0, Math.max(40, charBudget - 1))}…` : clean;
    kept.push(clipped);
    charBudget -= clipped.length;
  }

  return kept.join(" ");
}

/** One-time extractor from legacy `docs/sources.md` into structured `SourcesRecord[]`. */
export function extractFromLegacySourcesMarkdown(md: string): { claims: SourceClaimRecord[]; sources: SourceEntryRecord[] } {
  const claims: SourceClaimRecord[] = [];
  const sources: SourceEntryRecord[] = [];
  const lines = md.split(/\r?\n/);

  let inClaimsTable = false;
  let currentSection = "";
  let currentHeading = "";
  let currentBody: string[] = [];

  const flushSource = () => {
    if (!currentHeading) return;
    sources.push({
      kind: "source",
      id: `src-${String(sources.length + 1).padStart(3, "0")}`,
      section: currentSection || "General",
      heading: currentHeading,
      summary: compressSourceBody(currentBody.join("\n")),
    });
    currentHeading = "";
    currentBody = [];
  };

  for (const line of lines) {
    if (line.startsWith("## ")) {
      flushSource();
      const title = line.slice(3).trim();
      inClaimsTable = title.toLowerCase() === "claims at a glance";
      if (!inClaimsTable && title !== "Be skeptical of all of it" && title !== "How to read it, and how to add to it") {
        currentSection = title;
      }
      continue;
    }

    if (inClaimsTable) {
      if (line.startsWith("|") && !line.startsWith("| claim |") && !/^\|[-:| ]+\|$/.test(line)) {
        const cols = line
          .slice(1, line.endsWith("|") ? -1 : undefined)
          .split("|")
          .map((c) => c.trim());
        if (cols.length >= 5) {
          claims.push({
            kind: "claim",
            id: `sc-${String(claims.length + 1).padStart(3, "0")}`,
            claim: cols[0]!,
            from: cols[1]!,
            evidence: cols[2]!,
            where_to_test: cols[3]!,
            status: cols.slice(4).join(" | "),
          });
        }
      }
      continue;
    }

    if (line.startsWith("### ")) {
      flushSource();
      currentHeading = line.slice(4).trim();
      continue;
    }

    if (currentHeading) {
      currentBody.push(line);
    }
  }
  flushSource();

  return { claims, sources };
}

/** Serialize claims and sources to canonical JSONL text. */
export function serializeSourcesJsonl(claims: readonly SourceClaimRecord[], sources: readonly SourceEntryRecord[]): string {
  const lines: string[] = [];
  for (const c of claims) lines.push(JSON.stringify(c));
  for (const s of sources) lines.push(JSON.stringify(s));
  return `${lines.join("\n")}\n`;
}

/** Render compact `docs/sources.md` from `docs/sources.jsonl`, preserving all `###` anchors. */
export function renderSourcesMarkdown(claims: readonly SourceClaimRecord[], sources: readonly SourceEntryRecord[]): string {
  const out: string[] = [SOURCES_INTRO.trimEnd(), "", "## Claims at a glance", "", "| id | claim | from | evidence | where we'd test it | status |", "|---|---|---|---|---|---|"];
  for (const c of claims) {
    out.push(`| \`${c.id}\` | ${c.claim} | ${c.from} | ${c.evidence} | ${c.where_to_test} | ${c.status} |`);
  }

  let lastSection = "";
  for (const s of sources) {
    if (s.section !== lastSection) {
      out.push("", `## ${s.section}`);
      lastSection = s.section;
    }
    out.push("", `### ${s.heading}`, "", s.summary || "_See linked notes._");
  }
  out.push("");
  return out.join("\n");
}

/** Return untested claims from `docs/sources.jsonl` for Observatory / Tasting Room triage. */
export function listUntestedClaims(claims: readonly SourceClaimRecord[]): SourceClaimRecord[] {
  return claims.filter((c) => /^\s*untested\b/i.test(c.status));
}

/** Update a claim's status in `docs/sources.jsonl` (returns true if updated). */
export function updateClaimStatusInRepo(repoRoot: string, claimId: string, newStatus: string): boolean {
  const jsonlPath = join(repoRoot, "docs", "sources.jsonl");
  if (!existsSync(jsonlPath)) return false;
  const parsed = parseSourcesJsonl(readFileSync(jsonlPath, "utf8"));
  const hit = parsed.claims.find((c) => c.id === claimId);
  if (!hit) return false;
  hit.status = newStatus;
  writeFileSync(jsonlPath, serializeSourcesJsonl(parsed.claims, parsed.sources), "utf8");
  writeFileSync(join(repoRoot, "docs", "sources.md"), renderSourcesMarkdown(parsed.claims, parsed.sources), "utf8");
  return true;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      json: { type: "boolean", default: false },
      id: { type: "string" },
      status: { type: "string" },
    },
  });
  const cmd = positionals[0] ?? "check";
  const repoRoot = fileURLToPath(new URL("..", import.meta.url));
  const mdPath = join(repoRoot, "docs", "sources.md");
  const jsonlPath = join(repoRoot, "docs", "sources.jsonl");

  if (cmd === "migrate") {
    const md = readFileSync(mdPath, "utf8");
    const { claims, sources } = extractFromLegacySourcesMarkdown(md);
    writeFileSync(jsonlPath, serializeSourcesJsonl(claims, sources), "utf8");
    const rendered = renderSourcesMarkdown(claims, sources);
    writeFileSync(mdPath, rendered, "utf8");
    console.log(
      `Migrated ${claims.length} claims + ${sources.length} sources -> docs/sources.jsonl (${Buffer.byteLength(md)} B -> ${Buffer.byteLength(rendered)} B in docs/sources.md).`,
    );
  } else if (cmd === "render") {
    const parsed = parseSourcesJsonl(readFileSync(jsonlPath, "utf8"));
    if (parsed.errors.length > 0) {
      console.error(parsed.errors.join("\n"));
      process.exit(1);
    }
    const rendered = renderSourcesMarkdown(parsed.claims, parsed.sources);
    writeFileSync(mdPath, rendered, "utf8");
    console.log(`Rendered docs/sources.md (${parsed.claims.length} claims, ${parsed.sources.length} sources, ${Buffer.byteLength(rendered)} B).`);
  } else if (cmd === "list-untested") {
    const parsed = parseSourcesJsonl(readFileSync(jsonlPath, "utf8"));
    const untested = listUntestedClaims(parsed.claims);
    if (values.json) {
      console.log(JSON.stringify(untested, null, 2));
    } else {
      for (const c of untested) {
        console.log(`${c.id} [${c.where_to_test}] ${c.claim}`);
      }
      console.log(`\nTotal untested: ${untested.length}/${parsed.claims.length}`);
    }
  } else if (cmd === "update-status") {
    if (!values.id || !values.status) {
      console.error("Usage: npm run sources -- update-status --id sc-NNN --status <text>");
      process.exit(1);
    }
    const ok = updateClaimStatusInRepo(repoRoot, values.id, values.status);
    if (!ok) {
      console.error(`Claim ${values.id} not found in docs/sources.jsonl`);
      process.exit(1);
    }
    console.log(`Updated ${values.id} and re-rendered docs/sources.md.`);
  } else if (cmd === "check") {
    const parsed = parseSourcesJsonl(readFileSync(jsonlPath, "utf8"));
    if (parsed.errors.length > 0) {
      console.error(parsed.errors.join("\n"));
      process.exit(1);
    }
    const expected = renderSourcesMarkdown(parsed.claims, parsed.sources);
    const actual = readFileSync(mdPath, "utf8");
    if (expected !== actual) {
      console.error("docs/sources.md is out of sync with docs/sources.jsonl. Run `npm run sources -- render`.");
      process.exit(1);
    }
    console.log(`OK: docs/sources.jsonl (${parsed.claims.length} claims, ${parsed.sources.length} sources) matches docs/sources.md.`);
  } else {
    console.error(`Unknown subcommand "${cmd}". Use: migrate | render | list-untested | update-status | check`);
    process.exit(1);
  }
}
