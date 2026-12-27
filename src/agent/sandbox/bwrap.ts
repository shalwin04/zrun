import fs from 'node:fs';
import type { SandboxPlan, SandboxSpec } from './spec.js';

/** Linux: bubblewrap. The whole filesystem is visible read-only; the project and the listed folders are writable; denied paths are hidden. */
export function bwrapPlan(spec: SandboxSpec, env: Record<string, string>): SandboxPlan {
  const args = ['--die-with-parent', '--new-session', '--unshare-pid', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp'];
  for (const p of [spec.cwd, ...spec.writable]) if (fs.existsSync(p)) args.push('--bind', p, p);
  for (const p of spec.denyRead) {
    if (!fs.existsSync(p)) continue;
    if (fs.statSync(p).isDirectory()) args.push('--tmpfs', p);
    else args.push('--ro-bind', '/dev/null', p);
  }
  // no network namespace sharing unless the call is approved: the command sees no interfaces at all
  if (spec.network !== 'open') args.push('--unshare-net');
  args.push('--chdir', spec.cwd, '--', 'bash', '-c', spec.command);
  return { file: 'bwrap', args, env };
}
