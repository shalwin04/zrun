import assert from "node:assert/strict";
import { after, test } from "node:test";
import { GatewayClient } from "../../src/gateway/client.js";
import { startGateway } from "../../src/gateway/server.js";
import { MemoryLeaseStore } from "../../src/storage/lease.js";
import { MemoryStore } from "../../src/storage/store.js";
import { SyncedStore } from "../../src/storage/synced.js";
import { storeConformance } from "../helpers/store-conformance.js";

const closers: (() => Promise<void>)[] = [];
after(async () => { for (const c of closers) await c(); });
const st = (goal: string): any => ({ goal, status: "in_progress", plan: [], next_action: "n" });

async function twoDaemons() {
  const g = await startGateway({ store: new MemoryStore(), leases: new MemoryLeaseStore(), token: "t" });
  const mk = (seq = 0) => new SyncedStore(new MemoryStore(), new GatewayClient(g.url, "t"), { remoteId: () => "shared", nextSeq: () => ++seq });
  return { g, a: mk(), b: mk(100) };
}

test("synced: a note written on one daemon reaches the other once, in order", async () => {
  const { g, a, b } = await twoDaemons();
  try {
    a.addNote("local-a", { at: 1, author: "claude#a", text: "hello from A" } as any);
    b.addNote("local-b", { at: 2, author: "codex#b", text: "hello from B" } as any);
    await a.flush(); await b.flush();
    await a.sync(); await b.sync(); await a.sync(); // repeated syncs add nothing twice
    assert.deepEqual(a.notes("local-a", 10).map((n) => n.text), ["hello from A", "hello from B"]);
    assert.deepEqual(b.notes("local-b", 10).map((n) => n.text), ["hello from A", "hello from B"]);
    assert.ok(typeof b.notes("local-b", 10).find((n) => n.text === "hello from A")?.seq === "number", "an adopted note gets a local delivery order");
  } finally { await g.close(); }
});

test("synced: the working state follows the latest writer; a clash keeps both versions", async () => {
  const { g, a, b } = await twoDaemons();
  try {
    a.putState("pa", "claude#a", st("A first"));
    await a.flush();
    b.getState("pb"); // a project is known once an agent has touched it here
    await b.sync(); // B learns A's state
    assert.equal(b.getState("pb")?.state.goal, "A first");
    // both write without syncing in between: the second push is refused, takes the other's version, then lands on top
    a.putState("pa", "claude#a", st("A second"));
    b.putState("pb", "codex#b", st("B second"));
    await a.flush(); await b.flush();
    await a.sync(); await b.sync();
    const goalA = a.getState("pa")?.state.goal, goalB = b.getState("pb")?.state.goal;
    assert.equal(goalA, goalB, "both end on the same state");
    assert.ok(a.stateHistory("pa", 10).some((v) => v.state.goal === "A second") && a.stateHistory("pa", 10).some((v) => v.state.goal === "B second"), "neither write is lost from the history");
  } finally { await g.close(); }
});

test("synced: the brief is shared, and an unreachable gateway keeps local work going", async () => {
  const { g, a, b } = await twoDaemons();
  a.setBrief("pa", "use pnpm");
  await a.flush();
  b.getBrief("pb");
  await b.sync();
  assert.equal(b.getBrief("pb"), "use pnpm");
  await g.close();
  const errors: unknown[] = [];
  const off = new SyncedStore(new MemoryStore(), new GatewayClient(g.url, "t"), { onError: (e) => errors.push(e) });
  off.addNote("p", { at: 1, author: "x", text: "still works offline" } as any);
  await off.flush();
  assert.equal(off.online, false);
  assert.equal(off.notes("p", 5).length, 1, "the local note is there");
  assert.ok(errors.length >= 1);
});

// the local side of a SyncedStore passes the same contract as any store (writes are applied locally at once)
storeConformance("SyncedStore (local side)", async () => {
  const g = await startGateway({ store: new MemoryStore(), leases: new MemoryLeaseStore() });
  closers.push(g.close);
  return new SyncedStore(new MemoryStore(), new GatewayClient(g.url));
});
