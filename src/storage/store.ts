import fs from 'node:fs';
import path from 'node:path';
import type { Note, StateVersion, WorkingState } from '../core/types.js';

/** A state write named the version it was based on, and someone else wrote in between. */
export class StaleStateError extends Error {
  constructor(public expected: number, public actual: number) {
    super(`working state is at version ${actual}, not ${expected}`);
  }
}

/**
 * The durable half of coordination, as three primitives: an append-only log (notes), a versioned value written with an optimistic
 * check (working state), and a small brief. The third primitive, leases (claims), is in lease.ts. Anything that passes the
 * conformance suite in test/helpers/store-conformance.ts can back the daemon: the local file store today, a remote one later.
 */
export interface Store {
  addNote(projectId: string, note: Note): void;
  notes(projectId: string, limit: number): Note[];
  /** Write the next version. With `expectedVersion`, fails with StaleStateError unless that is still the latest (0 = none yet). */
  putState(projectId: string, by: string, state: WorkingState, expectedVersion?: number): StateVersion;
  getState(projectId: string): StateVersion | null;
  stateHistory(projectId: string, limit: number): StateVersion[];
  getBrief(projectId: string): string;
  setBrief(projectId: string, brief: string): void;
}

/** The same contract for a store behind a network: every call is a promise. */
export type Async<T> = { [K in keyof T]: T[K] extends (...a: infer A) => infer R ? (...a: A) => Promise<Awaited<R>> : T[K] };
export type AsyncStore = Async<Store>;

interface ProjectData {
  brief: string;
  notes: Note[];
  states: StateVersion[];
}

const MAX_NOTES = 500;
const MAX_STATES = 50;

export class MemoryStore implements Store {
  protected projects = new Map<string, ProjectData>();

  protected project(id: string): ProjectData {
    let p = this.projects.get(id);
    if (!p) {
      p = { brief: '', notes: [], states: [] };
      this.projects.set(id, p);
    }
    return p;
  }

  protected changed(): void {}

  /** Ids of the projects this store has seen. */
  projectIds(): string[] {
    return [...this.projects.keys()];
  }

  /** Take a note that came from elsewhere (another daemon): ignored if already here, kept in time order. Returns whether it was new. */
  adoptNote(projectId: string, note: Note): boolean {
    const p = this.project(projectId);
    const same = (n: Note) => n.at === note.at && n.author === note.author && n.text === note.text && (n.to ?? '') === (note.to ?? '');
    if (p.notes.some(same)) return false;
    let i = p.notes.length;
    while (i > 0 && p.notes[i - 1]!.at > note.at) i--;
    p.notes.splice(i, 0, note);
    if (p.notes.length > MAX_NOTES) p.notes.splice(0, p.notes.length - MAX_NOTES);
    this.changed();
    return true;
  }

  /** Take a working state that came from elsewhere as the next local version (local numbering stays monotonic). */
  adoptState(projectId: string, v: StateVersion): StateVersion {
    const p = this.project(projectId);
    const adopted: StateVersion = { ...v, version: (p.states.at(-1)?.version ?? 0) + 1 };
    p.states.push(adopted);
    if (p.states.length > MAX_STATES) p.states.splice(0, p.states.length - MAX_STATES);
    this.changed();
    return adopted;
  }

  addNote(projectId: string, note: Note): void {
    const p = this.project(projectId);
    p.notes.push(note);
    if (p.notes.length > MAX_NOTES) p.notes.splice(0, p.notes.length - MAX_NOTES);
    this.changed();
  }

  notes(projectId: string, limit: number): Note[] {
    return this.project(projectId).notes.slice(-limit);
  }

  putState(projectId: string, by: string, state: WorkingState, expectedVersion?: number): StateVersion {
    const p = this.project(projectId);
    const last = p.states.at(-1);
    if (expectedVersion !== undefined && expectedVersion !== (last?.version ?? 0)) throw new StaleStateError(expectedVersion, last?.version ?? 0);
    const v: StateVersion = { version: (last?.version ?? 0) + 1, at: Date.now(), by, state };
    p.states.push(v);
    if (p.states.length > MAX_STATES) p.states.splice(0, p.states.length - MAX_STATES);
    this.changed();
    return v;
  }

  getState(projectId: string): StateVersion | null {
    return this.project(projectId).states.at(-1) ?? null;
  }

  stateHistory(projectId: string, limit: number): StateVersion[] {
    return this.project(projectId).states.slice(-limit);
  }

  getBrief(projectId: string): string {
    return this.project(projectId).brief;
  }

  setBrief(projectId: string, brief: string): void {
    this.project(projectId).brief = brief;
    this.changed();
  }
}

/** JSON file store: one process (the daemon) owns it, writes are atomic (temp file + rename). */
export class FileStore extends MemoryStore {
  private timer: NodeJS.Timeout | null = null;

  constructor(private file: string) {
    super();
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, ProjectData>;
      for (const [id, data] of Object.entries(raw)) this.projects.set(id, data);
    } catch {
      /* first run or unreadable file: start empty */
    }
  }

  protected override changed(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, 100);
    this.timer.unref();
  }

  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const out: Record<string, ProjectData> = {};
    for (const [id, data] of this.projects) out[id] = data;
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(out), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
}
