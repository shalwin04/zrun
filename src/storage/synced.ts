import type { Note, StateVersion, WorkingState } from '../core/types.js';
import { StaleStateError, type AsyncStore, type MemoryStore, type Store } from './store.js';

/**
 * A local store that stays in step with a gateway. The daemon keeps using the local store synchronously (so nothing slows down and
 * it works offline); writes are applied locally at once and replayed to the gateway in order, and `sync()` pulls what other daemons
 * wrote. Notes are merged (same note is never added twice); the working state is last-writer-wins: when the gateway says someone
 * else wrote first, we take their version, then write ours on top, so both stay in the history.
 */
export interface SyncedOptions {
  /** Map a local project id to the shared one (a path hash differs between machines). Default: the same id. */
  remoteId?: (localId: string) => string;
  /** Give a note adopted from the gateway its local delivery order. */
  nextSeq?: () => number;
  onError?: (e: unknown) => void;
  onRemoteNote?: (projectId: string, note: Note) => void;
}

const MAX_QUEUE = 1000;

export class SyncedStore implements Store {
  private queue: (() => Promise<void>)[] = [];
  private draining: Promise<void> | null = null;
  private remoteVersion = new Map<string, number>();
  private remoteBrief = new Map<string, string>();
  online = true;

  constructor(readonly local: MemoryStore, private remote: AsyncStore, private opts: SyncedOptions = {}) {}

  private rid = (id: string) => this.opts.remoteId?.(id) ?? id;

  private enqueue(job: () => Promise<void>): void {
    this.queue.push(job);
    if (this.queue.length > MAX_QUEUE) this.queue.shift();
    void this.drain();
  }

  /** Send queued writes in order; stops at the first failure and keeps the rest for the next try. */
  private drain(): Promise<void> {
    if (this.draining) return this.draining;
    const p = (async () => {
      try {
        while (this.queue.length) {
          await this.queue[0]!();
          this.queue.shift();
          this.online = true;
        }
      } catch (e) {
        this.online = false;
        this.opts.onError?.(e);
      }
    })();
    this.draining = p;
    // cleared after the assignment above, so a drain that finishes at once cannot leave a stale promise behind
    void p.then(() => { if (this.draining === p) this.draining = null; });
    return p;
  }

  /** Wait until everything written so far has reached the gateway (or the gateway cannot be reached). */
  async flush(): Promise<void> {
    await this.drain();
  }

  // ---- Store (local, synchronous) ----

  addNote(projectId: string, note: Note): void {
    this.local.addNote(projectId, note);
    this.enqueue(() => this.remote.addNote(this.rid(projectId), note));
  }

  notes(projectId: string, limit: number): Note[] {
    return this.local.notes(projectId, limit);
  }

  putState(projectId: string, by: string, state: WorkingState, expectedVersion?: number): StateVersion {
    const v = this.local.putState(projectId, by, state, expectedVersion);
    this.enqueue(async () => {
      const rid = this.rid(projectId);
      let clashed = false;
      for (let attempt = 0; ; attempt++) {
        try {
          const r = await this.remote.putState(rid, by, state, this.remoteVersion.get(projectId) ?? (await this.remote.getState(rid))?.version ?? 0);
          this.remoteVersion.set(projectId, r.version);
          if (clashed) this.local.adoptState(projectId, { ...v, at: Date.now() }); // ours is the latest now, here too
          return;
        } catch (e) {
          if (!(e instanceof StaleStateError) || attempt >= 3) throw e;
          // someone else wrote first: take their version, then ours goes on top of it
          this.remoteVersion.set(projectId, e.actual);
          const theirs = await this.remote.getState(rid);
          if (theirs && theirs.version === e.actual) { this.local.adoptState(projectId, theirs); clashed = true; }
        }
      }
    });
    return v;
  }

  getState(projectId: string): StateVersion | null {
    return this.local.getState(projectId);
  }

  stateHistory(projectId: string, limit: number): StateVersion[] {
    return this.local.stateHistory(projectId, limit);
  }

  getBrief(projectId: string): string {
    return this.local.getBrief(projectId);
  }

  setBrief(projectId: string, brief: string): void {
    this.local.setBrief(projectId, brief);
    this.enqueue(async () => {
      await this.remote.setBrief(this.rid(projectId), brief);
      this.remoteBrief.set(projectId, brief);
    });
  }

  // ---- pulling ----

  /** Fetch what others wrote for every project we know. Returns how many notes and state changes arrived. */
  async sync(): Promise<{ notes: number; states: number }> {
    await this.drain(); // our own writes first, so we never pull our own state back as "theirs"
    const out = { notes: 0, states: 0 };
    for (const id of this.local.projectIds()) {
      const rid = this.rid(id);
      try {
        for (const n of await this.remote.notes(rid, 100)) {
          const note = this.opts.nextSeq ? { ...n, seq: this.opts.nextSeq() } : n;
          if (this.local.adoptNote(id, note)) { out.notes++; this.opts.onRemoteNote?.(id, note); }
        }
        const st = await this.remote.getState(rid);
        if (st && st.version > (this.remoteVersion.get(id) ?? 0)) {
          this.remoteVersion.set(id, st.version);
          this.local.adoptState(id, st);
          out.states++;
        }
        const brief = await this.remote.getBrief(rid);
        if (brief !== (this.remoteBrief.get(id) ?? '')) {
          this.remoteBrief.set(id, brief);
          if (brief) this.local.setBrief(id, brief);
        }
        this.online = true;
      } catch (e) {
        this.online = false;
        this.opts.onError?.(e);
        break;
      }
    }
    return out;
  }
}
