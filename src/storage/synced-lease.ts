import type { AsyncLeaseStore, Lease, LeaseResult, LeaseStore } from './lease.js';

type Op = { kind: 'put'; owner: string; ttlMs: number; data?: string } | { kind: 'del'; owner: string };

export interface SyncedLeaseOptions {
  /** Only leases under this key prefix are shared. */
  prefix: string;
  /** Pulled leases for which this is true are ours already (our own site) and are not cached as someone else's. */
  skip?: (l: Lease) => boolean;
  /** Called with a failure to reach the remote; the store keeps working locally. */
  onError?: (e: unknown) => void;
  clock?: () => number;
}

/**
 * A lease store the coordinator uses synchronously, shared through a gateway in the background. Our own leases live in `local`
 * and are replayed to the remote (coalesced per key, refreshed before they expire); other sites' leases are pulled into a
 * read-only cache. Keys carry the site, so two sites never contend for one key: shared claims are presence, not exclusion.
 */
export class SyncedLeaseStore implements LeaseStore {
  online = true;
  private cache = new Map<string, Lease>();
  private pending = new Map<string, Op>();
  private pushed = new Map<string, { at: number; data?: string }>();
  private busy: Promise<void> | null = null;
  private now: () => number;

  constructor(
    private local: LeaseStore,
    private remote: AsyncLeaseStore,
    private opts: SyncedLeaseOptions,
  ) {
    this.now = opts.clock ?? (() => Date.now());
  }

  private shared(key: string): boolean {
    return key.startsWith(this.opts.prefix);
  }

  private cached(key: string, now: number): Lease | null {
    const l = this.cache.get(key);
    return l && l.expiresAt > now ? l : null;
  }

  acquire(key: string, owner: string, ttlMs: number, now = Date.now(), data?: string): LeaseResult {
    const other = this.cached(key, now);
    if (other && other.owner !== owner) return { ok: false, lease: { ...other } };
    const res = this.local.acquire(key, owner, ttlMs, now, data);
    if (res.ok && this.shared(key)) this.pending.set(key, { kind: 'put', owner, ttlMs, data: res.lease.data });
    return res;
  }

  renew(key: string, owner: string, ttlMs: number, now = Date.now()): LeaseResult | null {
    const res = this.local.renew(key, owner, ttlMs, now);
    if (res && this.shared(key)) this.pending.set(key, { kind: 'put', owner, ttlMs, data: res.lease.data });
    return res;
  }

  release(key: string, owner: string): boolean {
    const ok = this.local.release(key, owner);
    if (ok && this.shared(key)) this.pending.set(key, { kind: 'del', owner });
    return ok;
  }

  get(key: string, now = Date.now()): Lease | null {
    return this.local.get(key, now) ?? (this.cached(key, now) ? { ...this.cached(key, now)! } : null);
  }

  list(prefix = '', now = Date.now()): Lease[] {
    const mine = this.local.list(prefix, now);
    const have = new Set(mine.map((l) => l.key));
    const theirs = [...this.cache.values()].filter((l) => l.key.startsWith(prefix) && l.expiresAt > now && !have.has(l.key)).map((l) => ({ ...l }));
    return [...mine, ...theirs];
  }

  /** Send what changed since the last call. A failure leaves it queued for the next one. */
  async flush(): Promise<void> {
    if (this.busy) return this.busy;
    this.busy = (async () => {
      const t = this.now();
      for (const [key, op] of [...this.pending]) {
        if (op.kind === 'put') {
          const last = this.pushed.get(key);
          if (last && last.data === op.data && t - last.at < op.ttlMs / 3) {
            this.pending.delete(key);
            continue; // already on the remote and far from expiring
          }
        }
        try {
          if (op.kind === 'put') {
            await this.remote.acquire(key, op.owner, op.ttlMs, undefined, op.data);
            this.pushed.set(key, { at: t, data: op.data });
          } else {
            await this.remote.release(key, op.owner);
            this.pushed.delete(key);
          }
          if (this.pending.get(key) === op) this.pending.delete(key);
          this.online = true;
        } catch (e) {
          this.online = false;
          this.opts.onError?.(e);
          return; // keep the rest queued, in order
        }
      }
    })().finally(() => {
      this.busy = null;
    });
    return this.busy;
  }

  /** Push, then pull everyone else's leases. */
  async sync(): Promise<void> {
    await this.flush();
    try {
      const all = await this.remote.list(this.opts.prefix);
      const next = new Map<string, Lease>();
      for (const l of all) if (!this.opts.skip?.(l)) next.set(l.key, l);
      this.cache = next;
      this.online = true;
    } catch (e) {
      this.online = false;
      this.opts.onError?.(e);
    }
  }
}
