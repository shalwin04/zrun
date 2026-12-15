import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { daemonAlive } from './daemon/client.js';
import { globalConfigPath, loadConfig, projectConfigPath } from './core/config.js';
import { dataDir, projectRoot, socketPath } from './core/paths.js';
import { removeBlock } from './handoff/managed-block.js';
import { TmuxEngine } from './term/tmux.js';
import { tmuxSocket } from './core/paths.js';

export interface Check {
  name: string;
  status: 'ok' | 'warn' | 'fail';
  detail: string;
}

/** Oldest Claude Code we have tested; older ones can drop a prompt pasted into a pane. */
export const MIN_CLAUDE = [2, 1, 345] as const;

/** The first x.y.z in a version string, or null. */
export function parseVersion(text: string): number[] | null {
  const m = text.match(/(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

export function olderThan(v: number[], min: readonly number[]): boolean {
  for (let i = 0; i < 3; i++) if (v[i] !== min[i]) return (v[i] ?? 0) < (min[i] ?? 0);
  return false;
}

function run(cmd: string, args: string[]): { ok: boolean; out: string } {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 5000 });
  return { ok: r.status === 0, out: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim() };
}

/** Files in the project that still carry a zrun managed block (a run that did not clean up). */
export function staleBlocks(root: string): string[] {
  return ['CLAUDE.md', 'AGENTS.md']
    .map((f) => path.join(root, f))
    .filter((f) => {
      try {
        return fs.readFileSync(f, 'utf8').includes('<!-- zrun:begin');
      } catch {
        return false;
      }
    });
}

export function removeStaleBlocks(root: string): string[] {
  const done: string[] = [];
  for (const f of staleBlocks(root)) {
    fs.writeFileSync(f, removeBlock(fs.readFileSync(f, 'utf8')));
    done.push(f);
  }
  return done;
}

export async function doctor(cwd: string): Promise<Check[]> {
  const out: Check[] = [];
  const add = (name: string, status: Check['status'], detail: string) => out.push({ name, status, detail });
  const root = projectRoot(cwd);

  const major = Number(process.versions.node.split('.')[0]);
  add('node', major >= 20 ? 'ok' : 'fail', `v${process.versions.node}${major >= 20 ? '' : ' (zrun needs 20 or newer)'}`);

  const git = run('git', ['--version']);
  add('git', git.ok ? 'ok' : 'fail', git.ok ? git.out : 'not installed (needed for review diffs and handoff)');
  if (git.ok) {
    const inRepo = run('git', ['-C', root, 'rev-parse', '--git-dir']);
    add('project', inRepo.ok ? 'ok' : 'warn', inRepo.ok ? `git repository at ${root}` : `${root} is not a git repository: review diffs and handoff git state are unavailable`);
  }

  const tmux = new TmuxEngine(tmuxSocket()).available();
  add('tmux', tmux.ok ? 'ok' : 'warn', tmux.ok ? run('tmux', ['-V']).out : `${tmux.reason} (zrun term needs tmux 3.2+; zrun run works without it)`);

  const claude = run('claude', ['--version']);
  if (!claude.ok) add('claude', 'warn', 'not found on PATH');
  else {
    const help = run('claude', ['--help']).out;
    const missing = ['--settings', '--mcp-config', '--append-system-prompt'].filter((f) => !help.includes(f));
    const ver = parseVersion(claude.out);
    const old = ver !== null && olderThan(ver, MIN_CLAUDE);
    const minText = MIN_CLAUDE.join('.');
    add(
      'claude',
      missing.length ? 'fail' : old ? 'warn' : 'ok',
      missing.length
        ? `${claude.out}: lacks ${missing.join(', ')}`
        : old
          ? `${claude.out}: older than ${minText}, which zrun is tested with; older versions may drop pasted prompts. Update Claude Code.`
          : `${claude.out} (supports the flags zrun uses)`,
    );
  }
  const codex = run('codex', ['--version']);
  add('codex', codex.ok ? 'ok' : 'warn', codex.ok ? `${codex.out}: hooks, MCP tools and handoff (trust the zrun hooks once with /hooks)` : 'not found on PATH');

  const dir = dataDir();
  const mode = fs.statSync(dir).mode & 0o077;
  add('data directory', mode === 0 ? 'ok' : 'fail', mode === 0 ? `${dir} (owner only)` : `${dir} is readable by other users`);
  add('daemon', 'ok', (await daemonAlive()) ? `running (${socketPath()})` : 'not running (starts on demand)');

  for (const [label, file] of [['global config', globalConfigPath()], ['project config', projectConfigPath(cwd)]] as const) {
    if (!fs.existsSync(file)) continue;
    try {
      JSON.parse(fs.readFileSync(file, 'utf8'));
      add(label, 'ok', file);
    } catch {
      add(label, 'warn', `${file} is not valid JSON and is ignored`);
    }
  }
  const cfg = loadConfig(cwd);
  add('review', 'ok', `mode ${cfg.review.mode}, reviewer ${cfg.review.reviewer}, strictness ${cfg.review.strictness}`);

  const stale = staleBlocks(root);
  add('instruction files', stale.length ? 'warn' : 'ok', stale.length ? `zrun block left in ${stale.map((f) => path.basename(f)).join(', ')} (run "zrun uninstall --blocks")` : 'no leftover zrun blocks');
  return out;
}

export function renderChecks(checks: Check[]): string {
  const mark = { ok: 'ok  ', warn: 'warn', fail: 'FAIL' };
  return checks.map((c) => `  ${mark[c.status]}  ${c.name}: ${c.detail}`).join('\n');
}
