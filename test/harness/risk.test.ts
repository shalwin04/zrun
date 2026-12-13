import { test } from "node:test";
import assert from "node:assert/strict";
import { assessRisk } from "../../src/harness/risk.js";
import { checkBudget, DEFAULT_POLICY } from "../../src/harness/policy.js";

test("risk: small docs/styling is low, sensitive or flagged or big is high, other code is medium", () => {
  assert.equal(assessRisk(["README.md"], 5, "").level, "low");
  assert.equal(assessRisk(["src/app.css"], 40, "").level, "medium");
  assert.equal(assessRisk(["src/a.ts"], 30, "").level, "medium");
  assert.equal(assessRisk(["package.json"], 2, "").level, "high");
  assert.equal(assessRisk(["src/auth/login.ts"], 2, "").level, "high");
  assert.equal(assessRisk(Array.from({ length: 9 }, (_, i) => `src/f${i}.ts`), 50, "").level, "high");
  assert.equal(assessRisk(["src/a.ts"], 3, "diff --git a/t/a.test.ts b/t/a.test.ts\n+it.skip('x', () => {});\n").level, "high");
});

test("budget: spend past maxUsd or maxTokens refuses edits", () => {
  const p = { ...DEFAULT_POLICY, maxUsd: 2 };
  assert.equal(checkBudget(p, 1, Date.now(), Date.now(), { usd: 1.5, tokens: 10 }).allow, true);
  const v = checkBudget(p, 1, Date.now(), Date.now(), { usd: 2.5, tokens: 10 });
  assert.equal(v.allow, false);
  assert.match((v as any).reason, /spend budget/);
  assert.equal(checkBudget({ ...DEFAULT_POLICY, maxTokens: 100 }, 1, Date.now(), Date.now(), { usd: 0, tokens: 200 }).allow, false);
});
