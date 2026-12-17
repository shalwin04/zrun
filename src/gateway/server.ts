import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { StaleStateError, type Store } from '../storage/store.js';
import type { LeaseStore } from '../storage/lease.js';

/**
 * The reference gateway: the three coordination primitives (append-only log, versioned value with an optimistic check, leases)
 * over HTTP + JSON, so several daemons (a team, several machines) can share one project's notes, working state and claims.
 * It is deliberately small and has no dependencies; the managed gateway implements the same routes with more behind them
 * (durable approvals, signed audit). Every request needs the bearer token; the server refuses to listen beyond loopback without one.
 */
export interface GatewayOptions {
  store: Store;
  leases: LeaseStore;
  token?: string;
  host?: string;
  port?: number;
  /** Let a client send its own `now` for leases. Only for tests: a real gateway uses its own clock. */
  allowClientClock?: boolean;
}

const MAX_BODY = 1_000_000;

class HttpError extends Error {
  constructor(public status: number, message: string, public extra: Record<string, unknown> = {}) {
    super(message);
  }
}

function readBody(req: http.IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    let n = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      n += c.length;
      if (n > MAX_BODY) { reject(new HttpError(413, 'body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new HttpError(400, 'invalid JSON')); }
    });
    req.on('error', reject);
  });
}

const safeEqual = (a: string, b: string) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

const isLoopback = (h: string) => h === '127.0.0.1' || h === '::1' || h === 'localhost';
const str = (v: unknown, what: string): string => {
  if (typeof v !== 'string' || !v) throw new HttpError(400, `${what} is required`);
  return v;
};
const int = (v: unknown, dflt: number, max = 1000) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), max) : dflt;
};

export async function startGateway(opts: GatewayOptions): Promise<{ url: string; port: number; close(): Promise<void> }> {
  const host = opts.host ?? '127.0.0.1';
  if (!opts.token && !isLoopback(host)) throw new Error('refusing to listen on a non-loopback address without a token');
  const clock = (b: any) => (opts.allowClientClock && Number.isFinite(b?.now) ? Number(b.now) : Date.now());
  const { store, leases } = opts;

  const route = async (method: string, url: URL, body: any): Promise<unknown> => {
    const seg = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    if (seg[0] !== 'v1') throw new HttpError(404, 'not found');
    if (seg[1] === 'projects' && seg[2]) {
      const p = seg[2];
      const what = seg[3];
      if (what === 'notes') {
        if (method === 'POST') { store.addNote(p, body.note); return { ok: true }; }
        if (method === 'GET') return store.notes(p, int(url.searchParams.get('limit'), 50, 500));
      } else if (what === 'state' && !seg[4]) {
        if (method === 'GET') return store.getState(p);
        if (method === 'PUT') {
          try { return store.putState(p, str(body.by, 'by'), body.state, typeof body.expectedVersion === 'number' ? body.expectedVersion : undefined); }
          catch (e) { if (e instanceof StaleStateError) throw new HttpError(409, 'stale', { expected: e.expected, actual: e.actual }); throw e; }
        }
      } else if (what === 'state' && seg[4] === 'history' && method === 'GET') return store.stateHistory(p, int(url.searchParams.get('limit'), 20, 200));
      else if (what === 'brief') {
        if (method === 'GET') return { brief: store.getBrief(p) };
        if (method === 'PUT') { store.setBrief(p, typeof body.brief === 'string' ? body.brief : ''); return { ok: true }; }
      }
    } else if (seg[1] === 'leases') {
      if (seg[2] === 'acquire' && method === 'POST') return leases.acquire(str(body.key, 'key'), str(body.owner, 'owner'), int(body.ttlMs, 60_000, 86_400_000), clock(body), typeof body.data === 'string' ? body.data.slice(0, 4096) : undefined);
      if (seg[2] === 'renew' && method === 'POST') return { result: leases.renew(str(body.key, 'key'), str(body.owner, 'owner'), int(body.ttlMs, 60_000, 86_400_000), clock(body)) };
      if (seg[2] === 'release' && method === 'POST') return { released: leases.release(str(body.key, 'key'), str(body.owner, 'owner')) };
      if (seg[2] === 'get' && method === 'GET') return { lease: leases.get(str(url.searchParams.get('key'), 'key'), opts.allowClientClock && url.searchParams.get('now') ? Number(url.searchParams.get('now')) : Date.now()) };
      if (!seg[2] && method === 'GET') return leases.list(url.searchParams.get('prefix') ?? '', opts.allowClientClock && url.searchParams.get('now') ? Number(url.searchParams.get('now')) : Date.now());
    } else if (seg[1] === 'health' && method === 'GET') return { ok: true };
    throw new HttpError(404, 'not found');
  };

  const server = http.createServer(async (req, res) => {
    const send = (status: number, data: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    try {
      if (opts.token) {
        const m = /^Bearer (.+)$/.exec(req.headers.authorization ?? '');
        if (!m || !safeEqual(m[1]!, opts.token)) throw new HttpError(401, 'unauthorized');
      }
      const url = new URL(req.url ?? '/', 'http://x');
      const body = req.method === 'GET' ? {} : await readBody(req);
      send(200, await route(req.method ?? 'GET', url, body));
    } catch (e) {
      if (e instanceof HttpError) send(e.status, { error: e.message, ...e.extra });
      else send(500, { error: 'internal error' });
    }
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(opts.port ?? 0, host, resolve); });
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://${host.includes(':') ? `[${host}]` : host}:${port}`,
    port,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }),
  };
}
