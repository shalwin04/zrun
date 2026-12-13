import { test } from "node:test";
import assert from "node:assert/strict";
import { renderTesterPacket } from "../../src/tester/packet.js";
import { renderPacket } from "../../src/review/packet.js";

const turn: any = { builder: "claude#a", task: "t", diff: { files: ["src/a.ts"], changedLines: 3, text: "+x" } };

test("tester and reviewer packets name the builder's workspace", () => {
  const t = renderTesterPacket(turn, 1, ["tests/**"], "/w/claude-2");
  assert.match(t, /WORKING DIRECTORY[^\n]*\/w\/claude-2/);
  assert.match(t, /verdict "skip"/);
  assert.match(renderPacket(turn, 1, [], "", "/w/claude-2"), /\/w\/claude-2/);
});

test("a long diff is cut in helper packets", () => {
  const big: any = { ...turn, diff: { ...turn.diff, text: "+" + "x".repeat(50_000) } };
  const t = renderTesterPacket(big, 1, ["tests/**"], "/w/x");
  assert.ok(t.length < 16_000);
  assert.match(t, /diff cut/);
});
