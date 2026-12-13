import { test } from "node:test";
import assert from "node:assert/strict";
import { codexMcpArgs } from "../../src/agents/run.js";

test("codex: the session token and role are given to the MCP server in its config, not left to the inherited environment", () => {
  const a = codexMcpArgs("/usr/bin/node", "/x/cli.js", "tok123", "builder");
  const flat = a.join(" ");
  assert.match(flat, /mcp_servers\.zrun\.command="\/usr\/bin\/node"/);
  assert.match(flat, /mcp_servers\.zrun\.args=\["\/x\/cli\.js","mcp"\]/);
  assert.match(flat, /mcp_servers\.zrun\.env=\{ ZRUN_TOKEN = "tok123", ZRUN_ROLE = "builder" \}/);
  assert.equal(a.filter((x) => x === "-c").length, 3);
});
