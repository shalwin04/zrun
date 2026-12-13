import { spawnSync } from 'node:child_process';
import type { CheckSpec } from './policy.js';

export interface CheckResult {
  name: string;
  ok: boolean;
  ms: number;
  /** Tail of the combined output: the part that explains a failure. */
  output: string;
  timedOut?: boolean;
}

const TAIL = 3000;

export function runCheck(spec: CheckSpec, cwd: string): CheckResult {
  const t0 = Date.now();
  const r = spawnSync('/bin/sh', ['-c', spec.run], {
    cwd,
    encoding: 'utf8',
    timeout: (spec.timeoutSec ?? 120) * 1000,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, CI: '1', FORCE_COLOR: '0' },
  });
  const timedOut = r.error && (r.error as NodeJS.ErrnoException).code === 'ETIMEDOUT';
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim();
  return {
    name: spec.name,
    ok: r.status === 0 && !r.error,
    ms: Date.now() - t0,
    output: out.length > TAIL ? `…${out.slice(-TAIL)}` : out,
    timedOut: timedOut || undefined,
  };
}

export function runChecks(specs: CheckSpec[], cwd: string): CheckResult[] {
  return specs.map((s) => runCheck(s, cwd));
}

/** The message an agent gets when checks fail: what ran, what broke, and what to do. */
export function renderFailures(results: CheckResult[], attempt: number, max: number, where: 'turn' | 'commit'): string {
  const bad = results.filter((r) => !r.ok);
  const lines = [`zrun: verification failed (${bad.map((b) => b.name).join(', ')}). ${where === 'commit' ? 'Fix this before committing.' : 'You are not done yet: fix this, then finish again.'}`];
  for (const b of bad) {
    lines.push(`--- ${b.name}${b.timedOut ? ' (timed out)' : ''} ---`, b.output || '(no output)');
  }
  if (where === 'turn') lines.push(`(attempt ${attempt} of ${max + 1}; after that the developer is told instead)`);
  return lines.join('\n');
}
