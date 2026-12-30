import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { Hooks } from './core/permissions.js';

/** A fast project check that reports problems without running tests: the type checker or compiler. Only commands that are already installed are picked. */
export function detectDiagnose(cwd: string): string | undefined {
  const has = (...p: string[]) => fs.existsSync(path.join(cwd, ...p));
  if (has('tsconfig.json') && has('node_modules', '.bin', 'tsc')) return 'node_modules/.bin/tsc --noEmit --pretty false';
  if (has('Cargo.toml')) return 'cargo check --quiet --message-format short';
  if (has('go.mod')) return 'go build ./...';
  if (has('pyrightconfig.json') && has('node_modules', '.bin', 'pyright')) return 'node_modules/.bin/pyright';
  return undefined;
}

export interface DiagnoseRun {
  code: number | null;
  out: string;
  timedOut: boolean;
  ms: number;
}

export function runDiagnose(cmd: string, cwd: string, timeoutMs: number): Promise<DiagnoseRun> {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const p = spawn('bash', ['-c', cmd], { cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let out = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(-p.pid!, 'SIGKILL'); } catch { p.kill('SIGKILL'); }
    }, timeoutMs);
    timer.unref();
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    const done = (code: number | null, extra = '') => {
      clearTimeout(timer);
      resolve({ code, out: out + extra, timedOut, ms: Date.now() - t0 });
    };
    p.on('error', (e) => done(1, String(e)));
    p.on('close', (code) => done(code));
  });
}

const ANSI = /\u001b\[[0-9;]*m/g;
/** A problem line with its numbers (line, column, counts) blanked, so a problem that only moved down the file still counts as the same problem. */
const key = (l: string) => l.replace(ANSI, '').replace(/\d+/g, '#').replace(/\s+/g, ' ').trim();
const problems = (out: string) => out.replace(ANSI, '').split('\n').map((l) => l.trimEnd()).filter((l) => l.trim() && /error|warning|✗|panic|cannot|undefined|not found|mismatch/i.test(l));

const SKIP = /\.(md|mdx|txt|rst|json|ya?ml|toml|lock|svg|png|jpe?g|gif|csv)$/i;

/**
 * After every successful file change, run a fast project check and show the model only the problems that were not there before the run.
 * One check at the start sets the baseline. A check slower than the limit switches the feature off for the rest of the run.
 */
export function diagnoseHooks(o: { cmd: string; cwd: string; timeoutMs?: number; run?: typeof runDiagnose; note?: (s: string) => void }): Hooks & { prime(): Promise<void>; enabled(): boolean } {
  const limit = o.timeoutMs ?? 30_000;
  const run = o.run ?? runDiagnose;
  let base = new Set<string>();
  let on = true;
  let reported = false;
  return {
    enabled: () => on,
    async prime() {
      const r = await run(o.cmd, o.cwd, limit);
      if (r.timedOut) {
        on = false;
        o.note?.(`diagnostics off: \`${o.cmd}\` took longer than ${Math.round(limit / 1000)}s\n`);
        return;
      }
      base = new Set(problems(r.out).map(key));
    },
    async afterTool(call, result) {
      if (!on || result.isError || !['write', 'replace', 'edit'].includes(call.name)) return;
      const p = typeof call.args.path === 'string' ? call.args.path : '';
      if (p && SKIP.test(p)) return;
      const r = await run(o.cmd, o.cwd, limit);
      if (r.timedOut) {
        on = false;
        o.note?.(`diagnostics off: \`${o.cmd}\` took longer than ${Math.round(limit / 1000)}s\n`);
        return { append: `(diagnostics switched off for this run: \`${o.cmd}\` is too slow to run after every edit)` };
      }
      const fresh = r.code === 0 ? [] : problems(r.out).filter((l) => !base.has(key(l)));
      if (!fresh.length) {
        if (!reported) return;
        reported = false;
        return { append: `diagnostics: \`${o.cmd}\` shows no new problems` };
      }
      reported = true;
      const shown = fresh.slice(0, 15).map((l) => l.slice(0, 240));
      return { append: `diagnostics: \`${o.cmd}\` reports ${fresh.length} new problem${fresh.length === 1 ? '' : 's'} after this change:\n${shown.join('\n')}${fresh.length > shown.length ? `\n… and ${fresh.length - shown.length} more` : ''}` };
    },
  };
}
