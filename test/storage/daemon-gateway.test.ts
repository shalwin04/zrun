import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { call } from "../../src/daemon/client.js";
import { startDaemon } from "../../src/daemon/server.js";
import { startGateway } from "../../src/gateway/server.js";
import { MemoryLeaseStore } from "../../src/storage/lease.js";
import { MemoryStore } from "../../src/storage/store.js";
import { FakeEngine } from "../helpers/fake-engine.js";

const until = async (f: () => Promise<boolean>, ms = 8000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await f()) return true; await new Promise((r) => setTimeout(r, 100)); }
  return false;
};

test("two daemons on one gateway share notes and the brief", async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "zldg-")));
  process.env.ZRUN_HOME = path.join(tmp, "home");
  const proj = (n: string) => {
    const root = path.join(tmp, n);
    fs.mkdirSync(root, { recursive: true });
    const g = (...a: string[]) => execFileSync("git", a, { cwd: root, stdio: "ignore" });
    g("init", "-q"); g("config", "user.email", "t@t"); g("config", "user.name", "t");
    fs.writeFileSync(path.join(root, "a.txt"), "x\n"); g("add", "-A"); g("commit", "-qm", "i");
    return root;
  };
  const rootA = proj("machine-a"), rootB = proj("machine-b"); // different paths, as on two machines
  const gw = await startGateway({ store: new MemoryStore(), leases: new MemoryLeaseStore(), token: "t" });
  Object.assign(process.env, { ZRUN_GATEWAY_URL: gw.url, ZRUN_GATEWAY_TOKEN: "t", ZRUN_GATEWAY_PROJECT: "team-app" });
  const a = await startDaemon({ socket: path.join(tmp, "a.sock"), store: new MemoryStore(), engineFor: () => new FakeEngine(), monitorMs: 60_000 });
  const b = await startDaemon({ socket: path.join(tmp, "b.sock"), store: new MemoryStore(), engineFor: () => new FakeEngine(), monitorMs: 60_000 });
  for (const k of ["ZRUN_GATEWAY_URL", "ZRUN_GATEWAY_TOKEN", "ZRUN_GATEWAY_PROJECT"]) delete process.env[k];
  const ra = (m: string, p: Record<string, unknown>) => call<any>(m, p, { socket: path.join(tmp, "a.sock") });
  const rb = (m: string, p: Record<string, unknown>) => call<any>(m, p, { socket: path.join(tmp, "b.sock") });
  try {
    await rb("cli_status", { cwd: rootB }); // machine B has touched its project, so it follows the shared one
    await ra("cli_note", { cwd: rootA, text: "from machine A: we use pnpm" });
    await ra("cli_brief_set", { cwd: rootA, brief: "shared brief" });
    assert.ok(await until(async () => JSON.stringify((await rb("cli_status", { cwd: rootB })).notes).includes("from machine A: we use pnpm")), "the note reaches machine B");
    assert.ok(await until(async () => (await rb("cli_status", { cwd: rootB })).brief === "shared brief"), "the brief reaches machine B");
  } finally {
    await a.close(); await b.close(); await gw.close();
  }
});

test("shared claims: another machine's claim is shown and warned about, never enforced, and goes away when released", async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "zldc-")));
  process.env.ZRUN_HOME = path.join(tmp, "home");
  const proj = (n: string) => {
    const root = path.join(tmp, n);
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    const g = (...a: string[]) => execFileSync("git", a, { cwd: root, stdio: "ignore" });
    g("init", "-q"); g("config", "user.email", "t@t"); g("config", "user.name", "t");
    fs.writeFileSync(path.join(root, "src", "a.ts"), "x\n"); g("add", "-A"); g("commit", "-qm", "i");
    return root;
  };
  const rootA = proj("laptop-a"), rootB = proj("laptop-b");
  const gw = await startGateway({ store: new MemoryStore(), leases: new MemoryLeaseStore(), token: "t" });
  Object.assign(process.env, { ZRUN_GATEWAY_URL: gw.url, ZRUN_GATEWAY_TOKEN: "t", ZRUN_GATEWAY_PROJECT: "team-app" });
  process.env.ZRUN_SITE = "alice@laptop-a";
  const a = await startDaemon({ socket: path.join(tmp, "a.sock"), store: new MemoryStore(), engineFor: () => new FakeEngine(), monitorMs: 60_000 });
  process.env.ZRUN_SITE = "bob@laptop-b";
  const b = await startDaemon({ socket: path.join(tmp, "b.sock"), store: new MemoryStore(), engineFor: () => new FakeEngine(), monitorMs: 60_000 });
  for (const k of ["ZRUN_GATEWAY_URL", "ZRUN_GATEWAY_TOKEN", "ZRUN_GATEWAY_PROJECT", "ZRUN_SITE"]) delete process.env[k];
  const ra = (m: string, p: Record<string, unknown>, token?: string) => call<any>(m, p, { socket: path.join(tmp, "a.sock"), token });
  const rb = (m: string, p: Record<string, unknown>, token?: string) => call<any>(m, p, { socket: path.join(tmp, "b.sock"), token });
  try {
    const sa = await ra("register", { agent: "claude", cwd: rootA });
    const sb = await rb("register", { agent: "codex", cwd: rootB });
    const fileA = path.join(rootA, "src", "a.ts"), fileB = path.join(rootB, "src", "a.ts");
    assert.equal((await ra("check_edit", { path: fileA }, sa.token)).allow, true);
    const heldOnB = async () => (await rb("cli_board", { cwd: rootB })).claims as { pattern: string; owner: string }[];
    const fromA = async () => (await heldOnB()).some((c) => c.pattern === "src/a.ts" && /on alice@laptop-a/.test(c.owner));
    assert.ok(await until(fromA), "A's claim shows on B, labelled with its machine");
    // not enforced: B may edit the same path in its own checkout
    assert.equal((await rb("check_edit", { path: fileB }, sb.token)).allow, true);
    // announcing the file on B warns that A is on it
    const res = await rb("set_intent", { summary: "rework a.ts", files: ["src/a.ts"] }, sb.token);
    assert.match(String(res.warning), /on alice@laptop-a/);
    // released on A: it goes away on B
    await ra("release", {}, sa.token);
    assert.ok(await until(async () => !(await fromA())), "the released claim leaves B's view");
  } finally {
    await a.close(); await b.close(); await gw.close();
  }
});
