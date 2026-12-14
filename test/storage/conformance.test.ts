import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FileStore, MemoryStore } from "../../src/storage/store.js";
import { MemoryLeaseStore } from "../../src/storage/lease.js";
import { leaseConformance, storeConformance } from "../helpers/store-conformance.js";

storeConformance("MemoryStore", () => new MemoryStore());
storeConformance("FileStore", () => new FileStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "zrun-store-")), "store.json")));
leaseConformance("MemoryLeaseStore", () => new MemoryLeaseStore());

import { after } from "node:test";
import assert from "node:assert/strict";
import { test } from "node:test";
import { startGateway } from "../../src/gateway/server.js";
import { GatewayClient } from "../../src/gateway/client.js";

// the same contract, over HTTP: a fresh gateway per case, so no state leaks between them
const closers: (() => Promise<void>)[] = [];
const remote = async () => {
  const g = await startGateway({ store: new MemoryStore(), leases: new MemoryLeaseStore(), token: "secret", allowClientClock: true });
  closers.push(g.close);
  return new GatewayClient(g.url, "secret");
};
storeConformance("GatewayClient (store)", remote);
leaseConformance("GatewayClient (leases)", remote);
after(async () => { for (const c of closers) await c(); });

test("gateway: no token, wrong token and a non-loopback bind without a token are refused", async () => {
  const g = await startGateway({ store: new MemoryStore(), leases: new MemoryLeaseStore(), token: "secret" });
  try {
    assert.equal((await fetch(`${g.url}/v1/health`)).status, 401);
    assert.equal((await fetch(`${g.url}/v1/health`, { headers: { authorization: "Bearer nope" } })).status, 401);
    assert.equal((await fetch(`${g.url}/v1/health`, { headers: { authorization: "Bearer secret" } })).status, 200);
    assert.equal((await fetch(`${g.url}/v1/nothing`, { headers: { authorization: "Bearer secret" } })).status, 404);
    // a client cannot set its own lease clock unless the gateway allows it
    const c = new GatewayClient(g.url, "secret");
    await c.acquire("k", "x", 100, 0);
    assert.equal((await c.get("k"))?.owner, "x", "the gateway's own clock decides: now=0 was ignored");
  } finally {
    await g.close();
  }
  await assert.rejects(startGateway({ store: new MemoryStore(), leases: new MemoryLeaseStore(), host: "0.0.0.0" }), /without a token/);
});
