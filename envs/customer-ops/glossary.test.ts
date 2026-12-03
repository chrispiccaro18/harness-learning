// Customer-ops' scoped glossary (glossary.ts), on a two-term world small
// enough to read. customer-ops.test.ts runs the same functions on the real one.
import assert from "node:assert/strict";
import { test } from "node:test";
import { contractProblems, type Glossary } from "../../kit/glossary.ts";
import { checkProposal, detectScopeCollisions, lookupScoped, resolveScoped } from "./glossary.ts";

test("scoped glossary lets local aliases shadow global ones with explicit collision metadata while pinning canonical enums", () => {
  type F = "area" | "kind";
  const values: Record<F, readonly string[]> = {
    area: ["billing", "export", "sync"],
    kind: ["bug", "question"],
  };
  const globalG: Glossary<F> = {
    version: 1,
    scope: "global",
    terms: [
      { say: ["Juniper"], means: { area: "export" } },
      { say: ["board pack"], means: { area: "export" }, note: "Default CSV export." },
    ],
  };
  const localG: Glossary<F> = {
    version: 1,
    scope: "customer:acme",
    terms: [{ say: ["board pack"], means: { area: "billing" }, note: "Acme's monthly invoice PDF." }],
  };

  assert.deepEqual(contractProblems(globalG, values), []);
  assert.equal(detectScopeCollisions(globalG, localG).length, 1);

  const hits = lookupScoped(globalG, localG, "our board pack broke");
  assert.equal(hits[0]?.scope, "local");
  assert.equal(hits[0]?.term.means?.area, "billing");
  assert.equal(hits[0]?.shadowsGlobal?.[0]?.means?.area, "export");

  const resolved = resolveScoped(globalG, localG, values, "area", "board pack");
  assert.deepEqual(resolved, { value: "billing", scope: "local", shadowsGlobal: ["export"] });

  // Canonical enum values always win over any scope
  assert.deepEqual(resolveScoped(globalG, localG, values, "area", "export"), {
    value: "export",
    scope: "canonical",
  });

  // Proposal gate blocks conflicting overwrites and canonical hijacks
  const hijack = checkProposal(localG, { say: ["export"], means: { area: "billing" } }, values);
  assert.equal(hijack.ok, false);
  const conflict = checkProposal(globalG, { say: ["Juniper"], means: { area: "billing" } }, values);
  assert.equal(conflict.ok, false);
  const clean = checkProposal(localG, { say: ["sync engine"], means: { area: "sync" } }, values);
  assert.equal(clean.ok, true);
});
