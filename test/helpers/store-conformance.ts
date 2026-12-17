import assert from "node:assert/strict";
import { test } from "node:test";
import type { AsyncStore, Store } from "../../src/storage/store.js";
import { StaleStateError } from "../../src/storage/store.js";
import type { AsyncLeaseStore, LeaseStore } from "../../src/storage/lease.js";

const state = (goal: string): any => ({ goal, status: "in_progress", plan: [], next_action: "n" });

type AnyStore = Store | AsyncStore;
type AnyLeases = LeaseStore | AsyncLeaseStore;

/** Every Store (file, memory, a gateway client) must behave like this. A store behind a network returns promises; awaiting a plain value is harmless. */
export function storeConformance(name: string, make: () => AnyStore | Promise<AnyStore>): void {
  test(`${name}: notes are an ordered, bounded log per project`, async () => {
    const s = (await make()) as AsyncStore;
    for (let i = 0; i < 5; i++) await s.addNote("p", { at: i, author: "a", text: `n${i}` } as any);
    await s.addNote("q", { at: 9, author: "a", text: "other project" } as any);
    assert.deepEqual((await s.notes("p", 3)).map((n) => n.text), ["n2", "n3", "n4"]);
    assert.deepEqual((await s.notes("q", 10)).map((n) => n.text), ["other project"]);
    assert.deepEqual(await s.notes("none", 10), []);
  });

  test(`${name}: working state is versioned from 1, history keeps order`, async () => {
    const s = (await make()) as AsyncStore;
    assert.equal(await s.getState("p"), null);
    assert.equal((await s.putState("p", "a", state("one"))).version, 1);
    assert.equal((await s.putState("p", "b", state("two"))).version, 2);
    assert.equal((await s.getState("p"))!.state.goal, "two");
    assert.deepEqual((await s.stateHistory("p", 10)).map((v) => v.version), [1, 2]);
    assert.equal(await s.getState("q"), null, "projects are separate");
  });

  test(`${name}: an optimistic state write fails when someone wrote in between`, async () => {
    const s = (await make()) as AsyncStore;
    assert.equal((await s.putState("p", "a", state("one"), 0)).version, 1);
    assert.equal((await s.putState("p", "a", state("two"), 1)).version, 2);
    await assert.rejects(async () => s.putState("p", "b", state("stale"), 1), (e: unknown) => e instanceof StaleStateError && (e as StaleStateError).actual === 2);
    assert.equal((await s.getState("p"))!.version, 2, "the failed write changed nothing");
  });

  test(`${name}: the brief round-trips and defaults to empty`, async () => {
    const s = (await make()) as AsyncStore;
    assert.equal(await s.getBrief("p"), "");
    await s.setBrief("p", "use pnpm");
    assert.equal(await s.getBrief("p"), "use pnpm");
  });
}

/** Every LeaseStore must behave like this. */
export function leaseConformance(name: string, make: () => AnyLeases | Promise<AnyLeases>): void {
  test(`${name}: one owner at a time; the same owner extends`, async () => {
    const l = (await make()) as AsyncLeaseStore;
    assert.equal((await l.acquire("src/a.ts", "x", 1000, 0)).ok, true);
    const other = await l.acquire("src/a.ts", "y", 1000, 10);
    assert.equal(other.ok, false);
    assert.equal(other.lease.owner, "x", "the refusal names the holder");
    const again = await l.acquire("src/a.ts", "x", 1000, 500);
    assert.equal(again.ok, true);
    assert.equal(again.lease.expiresAt, 1500);
  });

  test(`${name}: a lease expires and then anyone can take the key`, async () => {
    const l = (await make()) as AsyncLeaseStore;
    await l.acquire("k", "x", 100, 0);
    assert.equal((await l.get("k", 99))?.owner, "x");
    assert.equal(await l.get("k", 100), null);
    assert.equal((await l.acquire("k", "y", 100, 150)).ok, true);
  });

  test(`${name}: a lease carries the holder's data, which survives an extension and can be replaced`, async () => {
    const l = (await make()) as AsyncLeaseStore;
    assert.equal((await l.acquire("k", "x", 1000, 0, '{"a":1}')).lease.data, '{"a":1}');
    assert.equal((await l.acquire("k", "x", 1000, 10)).lease.data, '{"a":1}', "kept when none is given");
    assert.equal((await l.acquire("k", "x", 1000, 20, '{"a":2}')).lease.data, '{"a":2}');
    assert.equal((await l.get("k", 30))?.data, '{"a":2}');
    assert.equal((await l.list("k", 30))[0]?.data, '{"a":2}');
    assert.equal((await l.acquire("k", "y", 1000, 40, "mine")).lease.data, '{"a":2}', "a refused taker sees the holder's data");
  });

  test(`${name}: renew works for the owner while live, never after expiry or for others`, async () => {
    const l = (await make()) as AsyncLeaseStore;
    await l.acquire("k", "x", 100, 0);
    assert.equal(await l.renew("k", "y", 100, 10), null);
    assert.equal((await l.renew("k", "x", 100, 50))!.lease.expiresAt, 150);
    assert.equal(await l.renew("k", "x", 100, 500), null, "expired");
  });

  test(`${name}: only the owner releases; list filters by prefix and hides expired`, async () => {
    const l = (await make()) as AsyncLeaseStore;
    await l.acquire("ws/a", "x", 1000, 0);
    await l.acquire("ws/b", "y", 10, 0);
    await l.acquire("file/c", "x", 1000, 0);
    assert.equal(await l.release("ws/a", "y"), false);
    assert.deepEqual((await l.list("ws/", 5)).map((x) => x.key).sort(), ["ws/a", "ws/b"]);
    assert.deepEqual((await l.list("ws/", 50)).map((x) => x.key), ["ws/a"], "ws/b expired");
    assert.equal(await l.release("ws/a", "x"), true);
    assert.equal(await l.get("ws/a", 51), null);
  });
}
