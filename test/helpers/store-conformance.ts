import assert from "node:assert/strict";
import { test } from "node:test";
import type { Store } from "../../src/storage/store.js";
import { StaleStateError } from "../../src/storage/store.js";
import type { LeaseStore } from "../../src/storage/lease.js";

const state = (goal: string): any => ({ goal, status: "in_progress", plan: [], next_action: "n" });

/** Every Store (file, memory, a future remote one) must behave like this. */
export function storeConformance(name: string, make: () => Store): void {
  test(`${name}: notes are an ordered, bounded log per project`, () => {
    const s = make();
    for (let i = 0; i < 5; i++) s.addNote("p", { at: i, author: "a", text: `n${i}` } as any);
    s.addNote("q", { at: 9, author: "a", text: "other project" } as any);
    assert.deepEqual(s.notes("p", 3).map((n) => n.text), ["n2", "n3", "n4"]);
    assert.deepEqual(s.notes("q", 10).map((n) => n.text), ["other project"]);
    assert.deepEqual(s.notes("none", 10), []);
  });

  test(`${name}: working state is versioned from 1, history keeps order`, () => {
    const s = make();
    assert.equal(s.getState("p"), null);
    assert.equal(s.putState("p", "a", state("one")).version, 1);
    assert.equal(s.putState("p", "b", state("two")).version, 2);
    assert.equal(s.getState("p")!.state.goal, "two");
    assert.deepEqual(s.stateHistory("p", 10).map((v) => v.version), [1, 2]);
    assert.equal(s.getState("q"), null, "projects are separate");
  });

  test(`${name}: an optimistic state write fails when someone wrote in between`, () => {
    const s = make();
    assert.equal(s.putState("p", "a", state("one"), 0).version, 1);
    assert.equal(s.putState("p", "a", state("two"), 1).version, 2);
    assert.throws(() => s.putState("p", "b", state("stale"), 1), (e: unknown) => e instanceof StaleStateError && (e as StaleStateError).actual === 2);
    assert.equal(s.getState("p")!.version, 2, "the failed write changed nothing");
  });

  test(`${name}: the brief round-trips and defaults to empty`, () => {
    const s = make();
    assert.equal(s.getBrief("p"), "");
    s.setBrief("p", "use pnpm");
    assert.equal(s.getBrief("p"), "use pnpm");
  });
}

/** Every LeaseStore must behave like this. */
export function leaseConformance(name: string, make: () => LeaseStore): void {
  test(`${name}: one owner at a time; the same owner extends`, () => {
    const l = make();
    assert.equal(l.acquire("src/a.ts", "x", 1000, 0).ok, true);
    const other = l.acquire("src/a.ts", "y", 1000, 10);
    assert.equal(other.ok, false);
    assert.equal(other.lease.owner, "x", "the refusal names the holder");
    const again = l.acquire("src/a.ts", "x", 1000, 500);
    assert.equal(again.ok, true);
    assert.equal(again.lease.expiresAt, 1500);
  });

  test(`${name}: a lease expires and then anyone can take the key`, () => {
    const l = make();
    l.acquire("k", "x", 100, 0);
    assert.equal(l.get("k", 99)?.owner, "x");
    assert.equal(l.get("k", 100), null);
    assert.equal(l.acquire("k", "y", 100, 150).ok, true);
  });

  test(`${name}: renew works for the owner while live, never after expiry or for others`, () => {
    const l = make();
    l.acquire("k", "x", 100, 0);
    assert.equal(l.renew("k", "y", 100, 10), null);
    assert.equal(l.renew("k", "x", 100, 50)!.lease.expiresAt, 150);
    assert.equal(l.renew("k", "x", 100, 500), null, "expired");
  });

  test(`${name}: only the owner releases; list filters by prefix and hides expired`, () => {
    const l = make();
    l.acquire("ws/a", "x", 1000, 0);
    l.acquire("ws/b", "y", 10, 0);
    l.acquire("file/c", "x", 1000, 0);
    assert.equal(l.release("ws/a", "y"), false);
    assert.deepEqual(l.list("ws/", 5).map((x) => x.key).sort(), ["ws/a", "ws/b"]);
    assert.deepEqual(l.list("ws/", 50).map((x) => x.key), ["ws/a"], "ws/b expired");
    assert.equal(l.release("ws/a", "x"), true);
    assert.equal(l.get("ws/a", 51), null);
  });
}
