// Structural and evidence-strength checks over docs/guides/ (Stage 0,
// docs/ecosystem.md#roadmap).
//
// Keeps this outside scripts/walls/ so guide checks run in `npm test` and CI
// without requiring the repo owner's `walls-change` label.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const GUIDES_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(GUIDES_DIR, "../..");

const VALID_KINDS = new Set([
  "mechanism",
  "cost",
  "cost: preliminary",
  "behavior: preliminary",
  "behavior: screened",
  "behavior: confirmed",
]);

/** GitHub-style heading slug: lowercase, strip inline backticks/punctuation, spaces -> `-`. */
export function githubSlug(heading: string): string {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[`*_~]/g, "")
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s/g, "-");
}

export function extractMarkdownSlugs(markdown: string): Set<string> {
  const slugs = new Set<string>();
  const counts = new Map<string, number>();
  for (const line of markdown.split("\n")) {
    const m = /^#{1,6}\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    const raw = m[1]!.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
    const base = githubSlug(raw);
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    slugs.add(seen === 0 ? base : `${base}-${seen}`);
  }
  return slugs;
}

export type GuideCheckFinding = {
  guide: string;
  message: string;
};

/**
 * Check one guide markdown string against Stage 0's rules:
 *   1. Has a `## Evidence` section and a `**Revisit when:**` trigger.
 *   2. Every top-level bullet in `## Evidence` (including any bullet with
 *      numbers) links a run or module and carries a valid `[strength: ...]` tag
 *      naming its finding kind(s), run/session basis, and model(s).
 *   3. Every relative markdown link in the file resolves to a real repo file
 *      (and heading anchor, for `.md` targets), and any external evidence link
 *      is a commit-pinned experiment link.
 */
export function checkGuide(guideName: string, content: string, guideDir = GUIDES_DIR): GuideCheckFinding[] {
  const findings: GuideCheckFinding[] = [];

  if (guideName !== "README.md") {
    const evMatch = /^## Evidence\s*$/m.exec(content);
    if (!evMatch) {
      findings.push({ guide: guideName, message: "missing `## Evidence` section" });
      return findings;
    }
    if (!/\*\*Revisit when:\*\*/.test(content)) {
      findings.push({ guide: guideName, message: "missing `**Revisit when:**` line" });
    }

    const afterEv = content.slice(evMatch.index + evMatch[0].length);
    const nextH2 = /^##\s+/m.exec(afterEv);
    const evBody = nextH2 ? afterEv.slice(0, nextH2.index) : afterEv;

    // Collect top-level `- ...` bullets inside `## Evidence` (before `**Revisit when:**`).
    const beforeRevisit = evBody.split(/\n\*\*Revisit when:\*\*/)[0] ?? evBody;
    const bullets: string[] = [];
    for (const line of beforeRevisit.split("\n")) {
      if (line.startsWith("- ")) {
        bullets.push(line);
      } else if (bullets.length > 0 && (line.startsWith("  ") || line.trim() !== "")) {
        bullets[bullets.length - 1] += " " + line.trim();
      }
    }

    if (bullets.length === 0) {
      findings.push({ guide: guideName, message: "`## Evidence` has no bulleted run entries" });
    }

    for (const bullet of bullets) {
      const hasLink = /\[[^\]]+\]\(([^)]+)\)/.test(bullet);
      if (!hasLink) {
        findings.push({
          guide: guideName,
          message: `evidence bullet cites no run link: ${bullet.slice(0, 80)}`,
        });
      }

      const tagMatch = /`\[strength:\s*([^\]]+)\]`/.exec(bullet);
      if (!tagMatch) {
        findings.push({
          guide: guideName,
          message: `evidence bullet missing \`[strength: ...]\` tag: ${bullet.slice(0, 80)}`,
        });
        continue;
      }

      const parts = tagMatch[1]!.split("·").map((s) => s.trim());
      if (parts.length < 3) {
        findings.push({
          guide: guideName,
          message: `strength tag must have at least 3 \`·\`-separated parts (kind · runs/basis · model): ${tagMatch[0]}`,
        });
        continue;
      }

      const kinds = parts[0]!.split("+").map((k) => k.trim());
      for (const k of kinds) {
        if (!VALID_KINDS.has(k)) {
          findings.push({
            guide: guideName,
            message: `unknown strength kind "${k}" in ${tagMatch[0]} (expected one of: ${[...VALID_KINDS].join(", ")})`,
          });
        }
      }
    }
  }

  // Check every markdown link `[text](target)` outside fenced code blocks.
  const stripped = content.replace(/```[\s\S]*?```/g, "");
  for (const m of stripped.matchAll(/\[([^\]]+)\]\(([^)\s]+)\)/g)) {
    const rawTarget = m[2]!;
    if (rawTarget.startsWith("http://") || rawTarget.startsWith("https://")) {
      if (rawTarget.includes("/experiments/") && !/\/(tree|blob)\/[0-9a-f]{7,40}\/experiments\//.test(rawTarget)) {
        findings.push({
          guide: guideName,
          message: `experiment URL is not pinned to a commit SHA: ${rawTarget}`,
        });
      }
      continue;
    }

    const [relPath, anchor] = rawTarget.split("#");
    const targetFile = relPath ? resolve(guideDir, relPath) : resolve(guideDir, guideName);
    if (!targetFile.startsWith(ROOT)) {
      findings.push({ guide: guideName, message: `link escapes repository root: ${rawTarget}` });
      continue;
    }
    if (!existsSync(targetFile)) {
      findings.push({ guide: guideName, message: `broken link target "${rawTarget}"` });
      continue;
    }
    if (anchor && targetFile.endsWith(".md")) {
      const slugs = extractMarkdownSlugs(readFileSync(targetFile, "utf8"));
      if (!slugs.has(anchor)) {
        findings.push({
          guide: guideName,
          message: `broken heading anchor "#${anchor}" in "${rawTarget}"`,
        });
      }
    }
  }

  return findings;
}

test("every guide in docs/guides/ carries valid [strength: ...] tags and resolves all run links", () => {
  const files = readdirSync(GUIDES_DIR).filter((f) => f.endsWith(".md")).sort();
  assert.ok(files.includes("README.md"));
  const topicGuides = files.filter((f) => f !== "README.md");
  assert.equal(topicGuides.length, 13, "expected 13 topic guides alongside README.md");

  const allFindings: GuideCheckFinding[] = [];
  for (const file of files) {
    const content = readFileSync(join(GUIDES_DIR, file), "utf8");
    allFindings.push(...checkGuide(file, content));
  }

  assert.deepEqual(
    allFindings,
    [],
    allFindings.map((f) => `${f.guide}: ${f.message}`).join("\n"),
  );

  // Cross-check docs/guides/README.md strength audit table against actual guide tags
  const readme = readFileSync(join(GUIDES_DIR, "README.md"), "utf8");
  for (const line of readme.split(/\r?\n/)) {
    const m = /^\|\s*\[[^\]]+\]\(([a-z0-9-]+\.md)\)\s*\|\s*([^|]+)\|/.exec(line);
    if (!m) continue;
    const guideFile = m[1]!;
    const backingCol = m[2]!;
    if (/\bconfirmed\b/i.test(backingCol)) {
      const guideText = readFileSync(join(GUIDES_DIR, guideFile), "utf8");
      assert.ok(
        /\[strength:[^\]]*\bconfirmed\b/i.test(guideText),
        `docs/guides/README.md claims "${guideFile}" has confirmed backing, but ${guideFile} has no confirmed [strength: ...] tag`,
      );
    }
  }
});

test("checkGuide catches unlinked evidence numbers, missing strength tags, bad kinds, and broken anchors", () => {
  const good = [
    "# Sample",
    "",
    "## Evidence",
    "",
    "- [07h · Tool count](../../lessons/07-evals/README.md#h--tool-count) `[strength: cost + behavior: screened · n=5/case (780 runs) · 1 session · claude-haiku-5-5]`: 40 tools broke nothing.",
    "",
    "**Revisit when:** another model runs it.",
  ].join("\n");
  assert.deepEqual(checkGuide("sample.md", good), []);

  const unlinkedNumber = [
    "# Sample",
    "",
    "## Evidence",
    "",
    "- 40 tools broke nothing in 780 runs `[strength: behavior: screened · n=5 · claude-haiku-5-5]`.",
    "",
    "**Revisit when:** later.",
  ].join("\n");
  assert.equal(
    checkGuide("sample.md", unlinkedNumber).some((f) => f.message.includes("cites no run link")),
    true,
  );

  const missingTag = [
    "# Sample",
    "",
    "## Evidence",
    "",
    "- [07h](../../lessons/07-evals/README.md#h--tool-count): 40 tools broke nothing.",
    "",
    "**Revisit when:** later.",
  ].join("\n");
  assert.equal(
    checkGuide("sample.md", missingTag).some((f) => f.message.includes("missing `[strength: ...]`")),
    true,
  );

  const badKind = good.replace("behavior: screened", "behavior: proven");
  assert.equal(
    checkGuide("sample.md", badKind).some((f) => f.message.includes('unknown strength kind "behavior: proven"')),
    true,
  );

  const badAnchor = good.replace("#h--tool-count", "#nonexistent-anchor");
  assert.equal(
    checkGuide("sample.md", badAnchor).some((f) => f.message.includes('broken heading anchor "#nonexistent-anchor"')),
    true,
  );
});
