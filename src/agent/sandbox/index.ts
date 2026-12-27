import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { bwrapPlan } from './bwrap.js';
import { seatbeltPlan } from './seatbelt.js';
import { startProxy, type AllowProxy } from './proxy.js';
import type { Grant, SandboxMode, SandboxPlan, SandboxSpec } from './spec.js';
import { DEFAULT_HOSTS } from '../core/permissions.js';

export * from './spec.js';
export { seatbeltProfile } from './seatbelt.js';
export { bwrapPlan } from './bwrap.js';
export { startProxy } from './proxy.js';

export interface Sandbox {
  backend: 'seatbelt' | 'bwrap';
  /** One line for the user: what is confined and how the network is handled. */
  describe: string;
  /** What to run instead of `bash -c command`. */
  wrap(command: string, cwd: string, grant?: Grant): SandboxPlan;
  close(): void;
}

/** Which backend this machine can provide, or why none. */
export function detectBackend(platform = process.platform): { backend?: 'seatbelt' | 'bwrap'; why?: string } {
  if (platform === 'darwin') return fs.existsSync('/usr/bin/sandbox-exec') ? { backend: 'seatbelt' } : { why: 'sandbox-exec not found' };
  if (platform === 'linux') {
    const r = spawnSync('bwrap', ['--ro-bind', '/', '/', 'true'], { stdio: 'ignore' });
    if (r.error) return { why: 'bubblewrap (bwrap) is not installed' };
    if (r.status !== 0) return { why: 'bubblewrap cannot create a sandbox here (user namespaces may be disabled)' };
    return { backend: 'bwrap' };
  }
  return { why: `no sandbox backend for ${platform} yet` };
}

/** Folders tools commonly write to besides the project: temp and package caches. */
export function defaultWritable(): string[] {
  const home = os.homedir();
  const tmp = [os.tmpdir(), '/tmp', '/private/tmp', '/private/var/folders'];
  const caches = ['.npm', '.cache', '.pnpm-store', '.yarn', '.cargo', '.rustup', '.local/share', '.config/pnpm', 'Library/Caches'].map((p) => path.join(home, p));
  return [...tmp, ...caches].filter((p) => fs.existsSync(p));
}

/** Credentials that must not be readable from inside. */
export function defaultDenyRead(): string[] {
  const home = os.homedir();
  return ['.ssh', '.aws', '.gnupg', '.config/gcloud', '.azure', '.npmrc', '.netrc', '.docker/config.json'].map((p) => path.join(home, p)).filter((p) => fs.existsSync(p));
}

export interface SandboxOptions {
  mode: SandboxMode;
  hosts?: string[];
  platform?: NodeJS.Platform;
  /** Test hook. */
  backend?: 'seatbelt' | 'bwrap';
}

/** Build the sandbox for a run. `auto` degrades to none with a reason; `strict` refuses to run without one. */
export async function createSandbox(o: SandboxOptions): Promise<{ sandbox?: Sandbox; note: string; error?: string }> {
  if (o.mode === 'off') return { note: 'sandbox: off' };
  const det = o.backend ? { backend: o.backend } : detectBackend(o.platform);
  if (!det.backend) {
    if (o.mode === 'strict') return { note: '', error: `--sandbox strict: ${det.why}` };
    return { note: `sandbox: not available (${det.why}); commands run unconfined` };
  }
  const backend = det.backend;
  const writable = defaultWritable();
  const denyRead = defaultDenyRead();
  const allowed = [...DEFAULT_HOSTS, ...(o.hosts ?? []).filter((h) => h !== 'all')];
  const openAll = o.hosts?.includes('all') === true;
  // seatbelt can restrict the network to a local filtering proxy; bubblewrap here has no network at all unless a call is approved
  let proxy: AllowProxy | undefined;
  if (backend === 'seatbelt' && !openAll) proxy = await startProxy(allowed);
  const proxyEnv = (port: number): Record<string, string> => {
    const u = `http://127.0.0.1:${port}`;
    return { HTTP_PROXY: u, HTTPS_PROXY: u, http_proxy: u, https_proxy: u, NO_PROXY: 'localhost,127.0.0.1', no_proxy: 'localhost,127.0.0.1' };
  };
  return {
    note: `sandbox: ${backend === 'seatbelt' ? 'macOS Seatbelt' : 'bubblewrap'}; writes limited to the project and caches, credentials hidden, ${openAll ? 'network open' : backend === 'seatbelt' ? 'network only to package registries and git hosts' : 'no network (approved installs get it)'}`,
    sandbox: {
      backend,
      describe: backend,
      wrap(command, cwd, grant) {
        for (const h of grant?.hosts ?? []) proxy?.allow(h);
        const network: SandboxSpec['network'] = openAll || grant?.open ? 'open' : proxy ? 'proxy' : 'none';
        const spec: SandboxSpec = { v: 1, backend, cwd, writable, denyRead, network, proxyPort: proxy?.port, command };
        const env = network === 'proxy' && proxy ? proxyEnv(proxy.port) : {};
        return backend === 'seatbelt' ? seatbeltPlan(spec, env) : bwrapPlan(spec, env);
      },
      close: () => proxy?.close(),
    },
  };
}
