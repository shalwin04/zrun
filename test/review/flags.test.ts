import { test } from "node:test";
import assert from "node:assert/strict";
import { rewardHackFlags } from "../../src/review/flags.js";
import { renderPacket } from "../../src/review/packet.js";

const diff = (file: string, lines: string[]) => `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1,3 +1,3 @@\n${lines.join("\n")}\n`;

test("skipped, silenced, weakened and deleted tests are flagged; ordinary changes are not", () => {
  assert.deepEqual(rewardHackFlags(diff("src/a.ts", ["+const x = 1;"])), []);
  assert.equal(rewardHackFlags(diff("test/a.test.ts", ["+it.skip('x', () => {});"]))[0]!.id, "skip");
  assert.equal(rewardHackFlags(diff("src/a.ts", ["+// eslint-disable-next-line"]))[0]!.id, "mute");
  assert.equal(rewardHackFlags(diff("tests/a.test.ts", ["-  expect(a).toBe(1);", "-  expect(b).toBe(2);", "+  expect(a).toBe(1);"]))[0]!.id, "fewer-asserts");
  assert.equal(rewardHackFlags("diff --git a/tests/a.test.ts b/tests/a.test.ts\ndeleted file mode 100644\n")[0]!.id, "deleted-test");
});

test("the reviewer packet carries the flags", () => {
  const t: any = { builder: "b", task: "t", diff: { files: ["x"], changedLines: 1, text: diff("test/a.test.ts", ["+it.skip('x', () => {});"]) } };
  assert.match(renderPacket(t), /Automatic flags[\s\S]*skipped/);
});
