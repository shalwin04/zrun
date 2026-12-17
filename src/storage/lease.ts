/**
 * Leases: the claim primitive. A key (a file pattern, a workspace) is held by one owner until it expires; the owner renews it
 * while it works. Time is passed in so tests and remote stores agree on one clock. The coordinator's claim logic (patterns,
 * soft claims, human holds) sits on top of this and is moved onto it when a remote store needs it.
 */
export interface Lease {
  key: string;
  owner: string;
  expiresAt: number;
  /** Opaque text the holder attaches (a claim keeps its label, intent and so on here). Kept while the lease is extended. */
  data?: string;
}

export interface LeaseResult {
  ok: boolean;
  /** The lease now in force: ours when ok, the holder's when not. */
  lease: Lease;
}

export interface LeaseStore {
  /** Take the key if it is free, expired, or already ours (then it is extended, and `data`, if given, replaces the old). */
  acquire(key: string, owner: string, ttlMs: number, now?: number, data?: string): LeaseResult;
  /** Extend our lease; fails when it expired and someone else may hold it, or it is not ours. */
  renew(key: string, owner: string, ttlMs: number, now?: number): LeaseResult | null;
  /** Give the key back. Only the owner can; returns whether it was released. */
  release(key: string, owner: string): boolean;
  get(key: string, now?: number): Lease | null;
  /** Live leases whose key starts with the prefix. */
  list(prefix?: string, now?: number): Lease[];
}

export type AsyncLeaseStore = { [K in keyof LeaseStore]: LeaseStore[K] extends (...a: infer A) => infer R ? (...a: A) => Promise<Awaited<R>> : never };

export class MemoryLeaseStore implements LeaseStore {
  private leases = new Map<string, Lease>();

  private live(key: string, now: number): Lease | null {
    const l = this.leases.get(key);
    if (!l) return null;
    if (l.expiresAt <= now) {
      this.leases.delete(key);
      return null;
    }
    return l;
  }

  acquire(key: string, owner: string, ttlMs: number, now = Date.now(), data?: string): LeaseResult {
    const cur = this.live(key, now);
    if (cur && cur.owner !== owner) return { ok: false, lease: { ...cur } };
    const kept = data ?? cur?.data;
    const lease: Lease = { key, owner, expiresAt: now + ttlMs, ...(kept !== undefined ? { data: kept } : {}) };
    this.leases.set(key, lease);
    return { ok: true, lease: { ...lease } };
  }

  renew(key: string, owner: string, ttlMs: number, now = Date.now()): LeaseResult | null {
    const cur = this.live(key, now);
    if (!cur || cur.owner !== owner) return null;
    cur.expiresAt = now + ttlMs;
    return { ok: true, lease: { ...cur } };
  }

  release(key: string, owner: string): boolean {
    const cur = this.leases.get(key);
    if (!cur || cur.owner !== owner) return false;
    this.leases.delete(key);
    return true;
  }

  get(key: string, now = Date.now()): Lease | null {
    const l = this.live(key, now);
    return l ? { ...l } : null;
  }

  list(prefix = '', now = Date.now()): Lease[] {
    return [...this.leases.keys()].filter((k) => k.startsWith(prefix)).map((k) => this.live(k, now)).filter((l): l is Lease => !!l).map((l) => ({ ...l }));
  }
}
