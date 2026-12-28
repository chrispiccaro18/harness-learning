// The walls (docs/walls.md). The first test runs every wall over this repo and
// fails on anything allow.json doesn't list. The rest test each check both ways,
// once where it should fire and once where it shouldn't, so a check can't drift
// into blocking everything. `npm run walls` runs only this file.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { deriveQueue, readQueueEvents } from "../queue.ts";
import { checkJobFiles } from "../rioja/job.ts";
import * as c from "./checks.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

test("the repo passes every wall, apart from the violations allow.json lists", async (t) => {
  const repo = c.gitRepo(ROOT);
  const violations = [
    ...c.w1ScriptSize(repo),
    ...c.w3ReadmeShape(repo),
    ...c.w4SourcesLineRefs(repo),
    ...c.w5EnvImports(repo),
    ...c.w6KitDomainWords(repo),
    ...(await c.w7KitToolOrigin(repo, (p) => c.importTools(ROOT, p))),
    ...c.w8KitHeaders(repo),
    ...c.w9ExperimentCitations(repo, ROOT),
    ...c.w10Replications(repo),
  ];
  const allow = JSON.parse(readFileSync(new URL("./allow.json", import.meta.url), "utf8")) as c.Allow;
  const verdict = c.judge(violations, allow);
  t.diagnostic(`allowlisted: ${verdict.allowed} violations still to clean up (scripts/walls/allow.json)`);
  for (const s of verdict.shrunk) t.diagnostic(`shrank, so lower it in allow.json: ${s}`);
  for (const w of [...c.w4GuideRefs(repo), ...c.w8DeadExports(repo), ...c.wQueueLimits(repo)]) {
    t.diagnostic(`tripwire ${w.wall}: ${w.message}`);
  }
  const keys = Object.keys(allow).filter((k) => !k.startsWith("_"));
  const problems = [
    ...verdict.failures,
    ...verdict.fixed.map((f) => `${f} no longer happens. Remove it from scripts/walls/allow.json.`),
    ...c.WALLS.filter((w) => !keys.includes(w)).map(
      (w) => `${w} has no key in scripts/walls/allow.json. Every wall has one, [] when it has nothing to list.`,
    ),
    ...keys.filter((k) => !c.WALLS.includes(k)).map(
      (k) => `scripts/walls/allow.json has a key for ${k}, which isn't in WALLS (scripts/walls/checks.ts).`,
    ),
  ];
  assert.deepEqual(problems, [], `\n${problems.join("\n\n")}\n`);
});

test("every rioja job file in the repo is valid", () => {
  const derived = deriveQueue(readQueueEvents(join(ROOT, "docs", "queue.jsonl")));
  const problems = checkJobFiles(ROOT, derived);
  assert.deepEqual(problems, [], `\n${problems.join("\n\n")}\n`);
});

/** A repo of a few files in memory. `commits` maps a sha to the paths it holds. */
function fake(files: Record<string, string>, commits: Record<string, string[]> = {}): c.Repo {
  return {
    files: Object.keys(files),
    read: (p) => files[p] ?? "",
    commitHas: (sha, p) => commits[sha]?.includes(p) ?? false,
  };
}
const lines = (n: number) => "x\n".repeat(n);
const keys = (vs: { key: string }[]) => vs.map((v) => v.key);

test("W1 fires on a lesson script over 300 lines, not on tests or files elsewhere", () => {
  const repo = fake({
    "lessons/01-a/a-big.ts": lines(301),
    "lessons/01-a/b-fits.ts": lines(300),
    "lessons/01-a/a.test.ts": lines(900),
    "kit/big.ts": lines(900),
  });
  assert.deepEqual(c.w1ScriptSize(repo), [{ wall: "W1", key: "lessons/01-a/a-big.ts", size: 301, message: c.w1ScriptSize(repo)[0]?.message }]);
});

const FULL_README = c.README_SECTIONS.map((s) => `## ${s}\n`).join("") + "a-one.ts, see ../../docs/sources.md\n";

test("W3 passes a complete README, and names each missing section, script and sources link", () => {
  assert.deepEqual(c.w3ReadmeShape(fake({ "lessons/01-a/README.md": FULL_README, "lessons/01-a/a-one.ts": "" })), []);
  const repo = fake({
    "lessons/01-a/README.md": "## Try\n## Break it\n## Persist vs. iterate\n## Journal prompts\na-one.ts\n",
    "lessons/01-a/a-one.ts": "",
    "lessons/01-a/b-two.ts": "",
    "docs/sources.md": "[01a](../lessons/01-a/README.md)",
  });
  assert.deepEqual(keys(c.w3ReadmeShape(repo)), [
    "lessons/01-a/README.md: no Graduate it section",
    "lessons/01-a/README.md: doesn't name b-two.ts",
    "lessons/01-a/README.md: doesn't link docs/sources.md",
  ]);
});

test("W4 counts file:line references in sources, and warns on a guide's reference to outside code", () => {
  assert.deepEqual(c.w4SourcesLineRefs(fake({ "docs/sources.md": "see notes/x.md" })), []);
  assert.equal(c.w4SourcesLineRefs(fake({ "docs/sources.md": "tools.py:25 and src/a.ts:3" }))[0]?.size, 2);
  const guides = fake({ "docs/guides/g.md": "kit/diff.ts:12 and knowledge/tools.py:25", "kit/diff.ts": "" });
  assert.equal(c.w4GuideRefs(guides).length, 1);
  assert.match(c.w4GuideRefs(guides)[0]?.message ?? "", /tools\.py:25/);
});

test("W5 allows type-only kit imports and SDK types in tools.ts, and nothing else", () => {
  const ok = fake({
    "envs/d/world.ts": 'import type { Model } from "../../kit/anthropic/fakes.ts";\nimport { appendJsonl } from "../../kit/jsonl.ts";',
    "envs/d/tools.ts": 'import type Anthropic from "@anthropic-ai/sdk";',
  });
  assert.deepEqual(c.w5EnvImports(ok), []);
  const bad = fake({
    "envs/d/player.ts": 'import { client, MODEL } from "../../kit/anthropic/client.ts";',
    "envs/d/world.ts": 'import type Anthropic from "@anthropic-ai/sdk";\nimport { type Model } from "../../kit/anthropic/fakes.ts";',
    "envs/d/tools.ts": 'import Anthropic from "@anthropic-ai/sdk";',
  });
  assert.deepEqual(keys(c.w5EnvImports(bad)), [
    "envs/d/player.ts -> ../../kit/anthropic/client.ts",
    "envs/d/world.ts -> @anthropic-ai/sdk",
    "envs/d/world.ts -> ../../kit/anthropic/fakes.ts",
    "envs/d/tools.ts -> @anthropic-ai/sdk",
  ]);
  // Also catches kit/openai/, dynamic import(), cross-env, and env->field imports
  const extra = fake({
    "envs/a/world.ts": 'import { x } from "../../kit/openai/model.ts";\nimport { y } from "../b/world.ts";\nconst f = await import("../../field/a/run.ts");',
    "envs/b/world.ts": "export const y = 1;",
  });
  assert.deepEqual(keys(c.w5EnvImports(extra)), [
    "envs/a/world.ts -> ../../kit/openai/model.ts",
    "envs/a/world.ts -> ../b/world.ts",
    "envs/a/world.ts -> ../../field/a/run.ts",
  ]);
});

test("string literals skip comments and regex literals with quotes in them", () => {
  const src = '// a "comment"\nconst re = /["\']/g;\nconst s = "visible";\n/* "block" */ const t = `tmpl ${s}`;';
  assert.deepEqual(c.stringLiterals(src).map((l) => l.text), ["visible", "tmpl ${s}"]);
});

test("W6 fires on domain words in kit strings, not in comments or on the API's own words", () => {
  const env = { "envs/desk/tools.ts": 'const T = { name: "get_ticket" }; const E = { name: "end_turn" };' };
  const clean = fake({ ...env, "kit/a.ts": '// graduated when customer-ops needed it\nconst s = "stop_reason end_turn";' });
  assert.deepEqual(c.w6KitDomainWords(clean), []);
  const leaky = fake({ ...env, "kit/a.ts": 'const d = "the Customer\'s question";\nconst e = "call get_ticket";' });
  assert.deepEqual(keys(c.w6KitDomainWords(leaky)), ["kit/a.ts: customer", "kit/a.ts: get_ticket"]);
});

test("W8 reads a header and checks its origin and users", () => {
  const header = "// origin: lessons/09-x/o.ts@abc1234\n// users: field/f/a.ts\nexport const x = 1;\n";
  const user = 'import { x } from "../../kit/m.ts";';
  assert.deepEqual(c.w8KitHeaders(fake({ "kit/m.ts": header, "field/f/a.ts": user }, { abc1234: ["lessons/09-x/o.ts"] })), []);
  assert.deepEqual(keys(c.w8KitHeaders(fake({ "kit/m.ts": "export const x = 1;" }))), ["kit/m.ts: no header"]);
  assert.deepEqual(keys(c.w8KitHeaders(fake({ "kit/m.ts": header, "field/f/a.ts": "" }))), [
    "kit/m.ts: origin not at commit",
    "kit/m.ts: field/f/a.ts doesn't import it",
  ]);
  assert.deepEqual(c.parseHeader("// origin: none (provider adapter)\n// users: a.ts\n"), { origin: "none", reason: "(provider adapter)", users: ["a.ts"] });
});

test("W8's tripwire warns on an export nothing names, and counts tests and kit siblings as users", () => {
  const repo = fake({ "kit/m.ts": "export const used = 1;\nexport function unused() {}\n", "kit/m.test.ts": "used();" });
  assert.deepEqual(c.w8DeadExports(repo).map((w) => w.message.split(",")[0]), ["kit/m.ts exports unused"]);
});

test("W7 passes a kit tool that matches its origin or names a measuring run, and fires otherwise", async () => {
  const tool = (description: string) => ({ name: "cannot_answer", description, input_schema: { type: "object", properties: {} } });
  const kit = (extra: string) => `// origin: lessons/09-x/o.ts@abc1234\n// users: f.ts\n${extra}`;
  const toolsOf = (kitText: string) => async (p: string) => [p.startsWith("kit/") ? tool(kitText) : tool("Call this when the task cannot be answered.")];
  assert.deepEqual(await c.w7KitToolOrigin(fake({ "kit/s.ts": kit("") }), toolsOf("Call this when the task cannot be answered.")), []);
  assert.deepEqual(keys(await c.w7KitToolOrigin(fake({ "kit/s.ts": kit("") }), toolsOf("Call this ONLY when the customer…"))), ["kit/s.ts#cannot_answer"]);
  assert.deepEqual(await c.w7KitToolOrigin(fake({ "kit/s.ts": kit("// measured: q-004\n") }), toolsOf("Call this ONLY when…")), []);
});

test("W7 finds a tool factory's default text as well as a tool object, and calls nothing else", async () => {
  const dir = mkdtempSync(join(tmpdir(), "w7-"));
  writeFileSync(
    join(dir, "m.ts"),
    [
      `export const PLAIN = { name: "plain", input_schema: {} };`,
      `export function declineTool(text: { description?: string } = {}) { return { name: "decline", description: text.description ?? "default", input_schema: {} }; }`,
      `export function helper() { throw new Error("called"); }`,
      `export class SomeTool { constructor() { throw new Error("constructed"); } }`,
    ].join("\n"),
  );
  const tools = await c.importTools(dir, "m.ts");
  assert.deepEqual(tools.map((t) => `${t.name}: ${t.description ?? ""}`).sort(), ["decline: default", "plain: "]);
});

test("W10 passes a replication that says what it copies, and fires on imports and missing sections", () => {
  const sources = "# Sources\n### poteto: noodle\n";
  const readme = "# noodle\n\n**Upstream:** https://github.com/poteto/noodle at abc1234\n\n**Claim:** [noodle](../../docs/sources.md#poteto-noodle)\n\n**Differences:**\n- no TUI\n";
  assert.deepEqual(c.w10Replications(fake({ "docs/sources.md": sources, "replications/noodle/README.md": readme })), []);
  const bad = fake({
    "docs/sources.md": sources,
    "replications/noodle/README.md": "**Upstream:** somewhere\n\n**Claim:** [x](../../docs/sources.md#missing)\n",
    "lessons/10-x/a.ts": 'import { run } from "../../replications/noodle/run.ts";',
  });
  assert.deepEqual(keys(c.w10Replications(bad)), [
    "lessons/10-x/a.ts -> ../../replications/noodle/run.ts",
    "replications/noodle/README.md: Upstream",
    "replications/noodle/README.md: Claim",
    "replications/noodle/README.md: Differences",
  ]);
});

test("queue tripwire passes valid entries, and warns on missing expectations or broken limits", () => {
  const valid = JSON.stringify({
    ts: "2026-12-02",
    id: "q-001",
    event: "opened",
    source: { kind: "lab", ref: "tools" },
    claim: "c",
    expect: "e",
    falsified_if: "f",
    control: "ctrl",
    budget_usd: 10,
    lands_in: ["docs/guides/tool-design.md"],
    detail: "d",
  });
  assert.deepEqual(c.wQueueLimits(fake({ "docs/queue.jsonl": valid + "\n" }), "2026-12-10"), []);
  assert.equal(c.wQueueLimits(fake({ "docs/queue.jsonl": valid + "\n" }), "2026-12-20").length, 1);
  const missingExpect = JSON.stringify({ ...JSON.parse(valid), expect: null });
  assert.equal(c.wQueueLimits(fake({ "docs/queue.jsonl": missingExpect + "\n" }), "2026-12-02").length, 1);
});

test("judge fails new violations and grown ratchets, and reports shrunk and fixed entries", () => {
  const v = (key: string, size?: number): c.Violation => ({ wall: "W1", key, message: key, ...(size === undefined ? {} : { size }) });
  const allow: c.Allow = { _note: "x", W1: { "a.ts": 400, "gone.ts": 500 }, W3: ["listed"] };
  const verdict = c.judge([v("a.ts", 350), v("b.ts", 310), { wall: "W3", key: "listed", message: "" }], allow);
  assert.deepEqual(verdict.failures, ["W1 b.ts"]);
  assert.deepEqual(verdict.shrunk, ["W1 a.ts: 400 -> 350"]);
  assert.deepEqual(verdict.fixed, ["W1 gone.ts"]);
  assert.equal(c.judge([v("a.ts", 401)], { W1: { "a.ts": 400 } }).failures.length, 1);
});
