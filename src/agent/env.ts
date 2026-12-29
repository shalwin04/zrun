import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SKIP_DIRS } from './tools/index.js';

/**
 * What the model would otherwise spend its first calls finding out: the machine, which tools exist (with versions),
 * and what is in the project. Gathered once before the run, in one bounded shell call, and sent in the first message.
 */

const PROBES: Array<[string, string]> = [
  ['node', '--version'],
  ['npm', '--version'],
  ['pnpm', '--version'],
  ['yarn', '--version'],
  ['python3', '--version'],
  ['pip3', '--version'],
  ['uv', '--version'],
  ['git', '--version'],
  ['go', 'version'],
  ['cargo', '--version'],
  ['rustc', '--version'],
  ['java', '-version'],
  ['ruby', '--version'],
  ['R', '--version'],
  ['Rscript', '--version'],
  ['gcc', '--version'],
  ['make', '--version'],
  ['cmake', '--version'],
  ['curl', '--version'],
  ['jq', '--version'],
  ['docker', '--version'],
  ['sqlite3', '--version'],
  ['apt-get', '--version'],
  ['sudo', '--version'],
];

const MAX_ENTRIES = 40;

function sh(script: string, cwd: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve) => {
    execFile('bash', ['-c', script], { cwd, timeout: timeoutMs, maxBuffer: 1_000_000 }, (_e, stdout) => resolve(String(stdout ?? '')));
  });
}

/** One line per tool that is installed, "name: first line of its version output"; tools that are missing are listed once at the end. */
async function toolLines(cwd: string): Promise<{ present: string[]; missing: string[] }> {
  // macOS has no `timeout`: use timeout or gtimeout when present, else run the probe directly (the whole call is bounded anyway).
  const guard = 'if command -v timeout >/dev/null 2>&1; then _t() { timeout 3 "$@"; }; elif command -v gtimeout >/dev/null 2>&1; then _t() { gtimeout 3 "$@"; }; else _t() { "$@"; }; fi';
  const script = [guard, ...PROBES.map(([c, flag]) => `if command -v ${c} >/dev/null 2>&1; then echo "+ ${c}: $(_t ${c} ${flag} 2>&1 | grep -v '^Picked up' | head -1)"; else echo "- ${c}"; fi`)].join('\n');
  const out = await sh(script, cwd, 20_000);
  const present: string[] = [];
  const missing: string[] = [];
  for (const line of out.split('\n')) {
    if (line.startsWith('+ ')) present.push(line.slice(2).trim().slice(0, 100));
    else if (line.startsWith('- ')) missing.push(line.slice(2).trim());
  }
  return { present, missing };
}

function listProject(root: string): string {
  let names: string[] = [];
  try {
    names = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((e) => !SKIP_DIRS.has(e.name) && !e.name.startsWith('.git'))
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
      .sort();
  } catch {
    return '(unreadable)';
  }
  if (!names.length) return '(empty)';
  const shown = names.slice(0, MAX_ENTRIES).join('  ');
  return names.length > MAX_ENTRIES ? `${shown}  ... and ${names.length - MAX_ENTRIES} more` : shown;
}

function packageScripts(root: string): string | undefined {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { scripts?: Record<string, string> };
    const names = Object.keys(pkg.scripts ?? {});
    return names.length ? names.join(', ') : 'none';
  } catch {
    return undefined;
  }
}

export async function snapshotEnv(root: string): Promise<string> {
  const lines: string[] = [];
  let user = '';
  try {
    user = os.userInfo().username;
  } catch {
    // not available in some containers
  }
  lines.push(`System: ${os.type()} ${os.release()} ${os.arch()}, user ${user || 'unknown'}${typeof process.getuid === 'function' && process.getuid() === 0 ? ' (root)' : ''}, shell ${process.env.SHELL ?? 'bash'}`);
  lines.push(`Working directory: ${root}`);
  lines.push(`Project files: ${listProject(root)}`);
  const scripts = packageScripts(root);
  if (scripts !== undefined) lines.push(`package.json scripts: ${scripts}`);
  const git = (await sh('git rev-parse --abbrev-ref HEAD 2>/dev/null && (git status --porcelain 2>/dev/null | wc -l)', root, 5000)).trim().split('\n');
  if (git.length === 2) lines.push(`Git: branch ${git[0]}, ${Number(git[1]) === 0 ? 'clean' : `${Number(git[1])} changed files`}`);
  const { present, missing } = await toolLines(root);
  if (present.length) lines.push(`Installed tools:\n${present.map((p) => `  ${p}`).join('\n')}`);
  if (missing.length) lines.push(`Not installed: ${missing.join(', ')}`);
  return lines.join('\n');
}

/** The snapshot as a block appended to the first message. */
export const envBlock = (snapshot: string): string => `Environment (gathered before the run; no need to rediscover it):\n${snapshot}`;
