import { test } from "node:test";
import assert from "node:assert/strict";
import { codexMcpArgs, codexHookArgs } from "../../src/agents/run.js";
import { patchPaths, targetPaths } from "../../src/agents/hooks.js";

test("codex: hooks are handed over per launch, covering prompt, stop, edits (apply_patch), shell, and zrun's own MCP approvals", () => {
  const a = codexHookArgs("/usr/bin/node", "/x/cli.js");
  const flat = a.join("\n");
  for (const ev of ["UserPromptSubmit", "SessionStart", "Stop", "PermissionRequest", "PreToolUse", "PostToolUse"]) assert.match(flat, new RegExp(`hooks\\.${ev}=\\[`));
  assert.match(flat, /"matcher" = "apply_patch\|Edit\|Write"/);
  assert.match(flat, /"matcher" = "\^mcp__zrun__"/);
  assert.match(flat, /"command" = "\\"\/usr\/bin\/node\\" \\"\/x\/cli\.js\\" hook stop", "name" = "zrun checking the turn", "statusMessage" = "zrun: checking the turn", "timeout" = 900/);
  assert.ok(a.every((x, i) => (i % 2 === 0 ? x === "-c" : x.startsWith("hooks."))));
});

test("codex: files are read out of an apply_patch body", () => {
  const patch = "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-x\n+y\n*** Add File: src/b.ts\n+z\n*** Delete File: old.ts\n*** End Patch";
  assert.deepEqual(patchPaths(patch), ["src/a.ts", "src/b.ts", "old.ts"]);
  assert.deepEqual(targetPaths({ tool_name: "apply_patch", tool_input: { command: patch } }), ["src/a.ts", "src/b.ts", "old.ts"]);
  assert.deepEqual(targetPaths({ tool_name: "Edit", tool_input: { file_path: "q.ts" } }), ["q.ts"]);
});

test("codex: the session token and role are given to the MCP server in its config, not left to the inherited environment", () => {
  const a = codexMcpArgs("/usr/bin/node", "/x/cli.js", "tok123", "builder");
  const flat = a.join(" ");
  assert.match(flat, /mcp_servers\.zrun\.command="\/usr\/bin\/node"/);
  assert.match(flat, /mcp_servers\.zrun\.args=\["\/x\/cli\.js","mcp"\]/);
  assert.match(flat, /mcp_servers\.zrun\.env=\{ ZRUN_TOKEN = "tok123", ZRUN_ROLE = "builder" \}/);
  assert.equal(a.filter((x) => x === "-c").length, 3);
});
