import type { Note, StateVersion, WorkingState } from '../core/types.js';
import type { AsyncLeaseStore, Lease, LeaseResult } from '../storage/lease.js';
import { StaleStateError, type AsyncStore } from '../storage/store.js';

/** A store and a lease store that live behind a gateway (see server.ts). Same contract as the local ones, as promises. */
export class GatewayClient implements AsyncStore, AsyncLeaseStore {
  constructor(private base: string, private token?: string) {}

  private async req<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${this.base.replace(/\/$/, '')}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(this.token ? { authorization: `Bearer ${this.token}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const data: any = await res.json().catch(() => ({}));
    if (res.status === 409 && data.error === 'stale') throw new StaleStateError(data.expected, data.actual);
    if (!res.ok) throw new Error(`gateway ${method} ${path}: ${res.status} ${data.error ?? ''}`.trim());
    return data as T;
  }

  private p = (id: string) => `/v1/projects/${encodeURIComponent(id)}`;

  async addNote(projectId: string, note: Note): Promise<void> { await this.req('POST', `${this.p(projectId)}/notes`, { note }); }
  notes(projectId: string, limit: number): Promise<Note[]> { return this.req('GET', `${this.p(projectId)}/notes?limit=${limit}`); }
  putState(projectId: string, by: string, state: WorkingState, expectedVersion?: number): Promise<StateVersion> {
    return this.req('PUT', `${this.p(projectId)}/state`, { by, state, ...(expectedVersion === undefined ? {} : { expectedVersion }) });
  }
  getState(projectId: string): Promise<StateVersion | null> { return this.req('GET', `${this.p(projectId)}/state`); }
  stateHistory(projectId: string, limit: number): Promise<StateVersion[]> { return this.req('GET', `${this.p(projectId)}/state/history?limit=${limit}`); }
  async getBrief(projectId: string): Promise<string> { return (await this.req<{ brief: string }>('GET', `${this.p(projectId)}/brief`)).brief; }
  async setBrief(projectId: string, brief: string): Promise<void> { await this.req('PUT', `${this.p(projectId)}/brief`, { brief }); }

  acquire(key: string, owner: string, ttlMs: number, now?: number, data?: string): Promise<LeaseResult> { return this.req('POST', '/v1/leases/acquire', { key, owner, ttlMs, now, data }); }
  async renew(key: string, owner: string, ttlMs: number, now?: number): Promise<LeaseResult | null> { return (await this.req<{ result: LeaseResult | null }>('POST', '/v1/leases/renew', { key, owner, ttlMs, now })).result; }
  async release(key: string, owner: string): Promise<boolean> { return (await this.req<{ released: boolean }>('POST', '/v1/leases/release', { key, owner })).released; }
  async get(key: string, now?: number): Promise<Lease | null> { return (await this.req<{ lease: Lease | null }>('GET', `/v1/leases/get?key=${encodeURIComponent(key)}${now === undefined ? '' : `&now=${now}`}`)).lease; }
  list(prefix = '', now?: number): Promise<Lease[]> { return this.req('GET', `/v1/leases?prefix=${encodeURIComponent(prefix)}${now === undefined ? '' : `&now=${now}`}`); }
}
