import type { SandboxPlan, SandboxSpec } from './spec.js';

const q = (s: string): string => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/** macOS sandbox profile: everything allowed except writes outside the allowed folders, reads of denied paths, and network beyond the policy. */
export function seatbeltProfile(spec: SandboxSpec): string {
  const lines = ['(version 1)', '(allow default)', '(deny file-write*)'];
  const writable = [spec.cwd, ...spec.writable];
  lines.push(`(allow file-write* ${writable.map((p) => `(subpath ${q(p)})`).join(' ')} (literal "/dev/null") (literal "/dev/tty") (regex #"^/dev/ttys[0-9]+$") (literal "/dev/dtracehelper"))`);
  for (const p of spec.denyRead) lines.push(`(deny file-read* (subpath ${q(p)}))`);
  if (spec.network === 'none') lines.push('(deny network*)');
  else if (spec.network === 'proxy') {
    // only the local proxy is reachable; sockets between local processes still work
    lines.push('(deny network*)', `(allow network-outbound (remote ip ${q(`localhost:${spec.proxyPort ?? 0}`)}))`, '(allow network* (local unix-socket))', '(allow network* (remote unix-socket))');
  }
  return lines.join('\n');
}

export function seatbeltPlan(spec: SandboxSpec, env: Record<string, string>): SandboxPlan {
  return { file: '/usr/bin/sandbox-exec', args: ['-p', seatbeltProfile(spec), 'bash', '-c', spec.command], env };
}
