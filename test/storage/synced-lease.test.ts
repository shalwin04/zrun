import assert from "node:assert/strict";
import { test } from "node:test";
import { GatewayClient } from "../../src/gateway/client.js";
import { startGateway } from "../../src/gateway/server.js";
import { MemoryLeaseStore } from "../../src/storage/lease.js";
import { SyncedLeaseStore } from "../../src/storage/synced-lease.js";
import { MemoryStore } from "../../src/storage/store.js";

const siteOf = (site: string) => (l: { data?: string }) => { try { return JSON.parse(l.data ?? "").site === site; } catch { return false; } };

async function pair() {
  const gw = await startGateway({ store: new MemoryStore(), leases: new MemoryLeaseStore(), token: "t" });
  const mk = (site: string) => new SyncedLeaseStore(new MemoryLeaseStore(), new GatewayClient(gw.url, "t"), { prefix: "claim/", skip: siteOf(site) });
  return { gw, a: mk("a"), b: mk("b") };
}

test("synced leases: our lease reaches the other site, which sees it but cannot take the key; release removes it", async () => {
  const { gw, a, b } = await pair();
  try {
    a.acquire("claim/p/a/x", "s1", 60_000, Date.now(), JSON.stringify({ site: "a", n: 1 }));
    await a.sync();
    await b.sync();
    const seen = b.list("claim/");
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.owner, "s1");
    assert.equal(JSON.parse(seen[0]!.data!).n, 1);
    assert.equal(a.list("claim/").length, 1, "we do not see our own twice");
    assert.equal(b.acquire("claim/p/a/x", "s2", 1000).ok, false, "a key held on another site is not taken");
    assert.equal(b.acquire("claim/p/b/x", "s2", 1000, Date.now(), JSON.stringify({ site: "b" })).ok, true, "its own key is");
    a.release("claim/p/a/x", "s1");
    await a.sync();
    await b.sync();
    assert.equal(b.list("claim/p/a/").length, 0);
  } finally { await gw.close(); }
});

test("synced leases: renewals are coalesced, and an unreachable gateway keeps local leases working and queues the change", async () => {
  const { gw, a, b } = await pair();
  let errors = 0;
  const lone = new SyncedLeaseStore(new MemoryLeaseStore(), new GatewayClient("http://127.0.0.1:1", "t"), { prefix: "claim/", onError: () => { errors++; } });
  try {
    for (let i = 0; i < 5; i++) a.acquire("claim/p/a/y", "s1", 60_000, Date.now(), "d");
    await a.flush();
    await b.sync();
    assert.equal(b.list("claim/").length, 1);
    lone.acquire("claim/p/a/z", "s1", 60_000, Date.now(), "d");
    assert.equal(lone.get("claim/p/a/z")?.owner, "s1", "works locally");
    await lone.sync();
    assert.ok(errors > 0 && !lone.online, "the failure is reported, not thrown");
    assert.equal(lone.list("claim/").length, 1);
  } finally { await gw.close(); }
});
