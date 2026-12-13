import { spawn } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { cliEntry, socketPath } from '../core/paths.js';

/** One short-lived connection per call: simple, and fine for hook processes that live for milliseconds. */
export function call<T = any>(
  method: string,
  params: Record<string, unknown> = {},
  opts: { token?: string; socket?: string; timeoutMs?: number } = {},
): Promise<T> {
  const socket = opts.socket ?? socketPath();
  return new Promise<T>((resolve, reject) => {
    const conn = net.connect(socket);
    let buf = '';
    const timer = setTimeout(() => {
      conn.destroy();
      reject(new Error(`zrun daemon timed out (${method})`));
    }, opts.timeoutMs ?? 3000);
    conn.setEncoding('utf8');
    conn.on('connect', () => conn.write(JSON.stringify({ id: 1, method, params, token: opts.token }) + '\n'));
    conn.on('data', (chunk: string) => {
      buf += chunk;
      const i = buf.indexOf('\n');
      if (i < 0) return;
      clearTimeout(timer);
      conn.destroy();
      try {
        const res = JSON.parse(buf.slice(0, i)) as { ok: boolean; result?: T; error?: string };
        if (res.ok) resolve(res.result as T);
        else reject(new Error(res.error ?? 'daemon error'));
      } catch (e) {
        reject(e);
      }
    });
    conn.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

export async function daemonAlive(socket?: string): Promise<boolean> {
  try {
    await call('ping', {}, { socket, timeoutMs: 800 });
    return true;
  } catch {
    return false;
  }
}

/** Modification time of the daemon code this CLI would start. */
function localBuild(): number {
  try {
    return Math.floor(fs.statSync(fileURLToPath(new URL('./server.js', import.meta.url))).mtimeMs);
  } catch {
    return 0;
  }
}

let warnedStale = false;

/**
 * A daemon keeps running across rebuilds, so after an update the CLI can be newer than its daemon.
 * With no agents attached the old daemon is replaced; otherwise the developer is told, once.
 */
async function handleStaleDaemon(socket?: string): Promise<'ok' | 'restarted'> {
  let info: { pid?: number; build?: number; sessions?: number } = {};
  try {
    info = await call('ping', {}, { socket, timeoutMs: 800 });
  } catch {
    return 'ok';
  }
  const mine = localBuild();
  const stale = mine > 0 && (info.build ?? 0) + 1 < mine;
  if (!stale || info.pid === process.pid) return 'ok';
  if (info.sessions === 0 && info.pid) {
    try {
      process.kill(info.pid, 'SIGTERM');
    } catch {
      return 'ok';
    }
    for (let i = 0; i < 30 && (await daemonAlive(socket)); i++) await new Promise((r) => setTimeout(r, 100));
    return 'restarted';
  }
  if (!warnedStale) {
    warnedStale = true;
    process.stderr.write('zrun: the background daemon is older than this zrun and agents are still attached. Close them, then run "zrun daemon stop" to pick up the update.\n');
  }
  return 'ok';
}

/** Start the daemon in the background if it is not already running (or replace one left over from an older build). */
export async function ensureDaemon(socket?: string): Promise<void> {
  if (await daemonAlive(socket)) {
    if ((await handleStaleDaemon(socket)) === 'ok') return;
  }
  const child = spawn(process.execPath, [cliEntry(), 'daemon', 'run'], {
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, ...(socket ? { ZRUN_SOCKET: socket } : {}) },
  });
  child.unref();
  for (let i = 0; i < 50; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (await daemonAlive(socket)) return;
  }
  throw new Error('could not start the zrun daemon');
}
