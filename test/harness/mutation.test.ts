import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { snapshotTree } from "../../src/review/snapshot.js";
import { testsFailBefore } from "../../src/harness/mutation.js";

function proj() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "zrun-mut-")));
  const g = (...a: string[]) => execFileSync("git", a, { cwd: root, stdio: "ignore" });
  g("init", "-q"); g("config", "user.email", "t@t"); g("config", "user.name", "t");
  fs.writeFileSync(path.join(root, "lib.js"), "exports.v = () => 1;\n");
  g("add", "-A"); g("commit", "-qm", "init");
  return root;
}

test("mutation: tests that fail on the code from before the change exercise it; tests that pass either way do not", async () => {
  const root = proj();
  const before = snapshotTree(root)!;
  fs.writeFileSync(path.join(root, "lib.js"), "exports.v = () => 2;\n"); // the builder's change
  fs.mkdirSync(path.join(root, "test"));
  fs.writeFileSync(path.join(root, "test", "real.js"), "if (require('../lib').v() !== 2) process.exit(1);\n");
  fs.writeFileSync(path.join(root, "test", "empty.js"), "if (1 + 1 !== 2) process.exit(1);\n");
  const run = (f: string) => testsFailBefore({ root, main: root, tree: before, testFiles: [f], command: `node ${f}` });
  const real = await run("test/real.js");
  assert.deepEqual([real.ran, real.failedBefore], [true, true], "depends on the change");
  const empty = await run("test/empty.js");
  assert.deepEqual([empty.ran, empty.failedBefore], [true, false], "passes without the change");
  const none = await testsFailBefore({ root, main: root, tree: before, testFiles: ["test/missing.js"], command: "true" });
  assert.equal(none.ran, false);
});
