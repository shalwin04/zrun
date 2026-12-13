import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MAX_DIFF_BYTES = 60_000;

function git(root: string, args: string[], env: NodeJS.ProcessEnv = process.env): string | null {
  try {
    return execFileSync('git', args, {
      cwd: root,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 15_000,
      maxBuffer: 32 * 1024 * 1024,
    });
  } catch {
    return null;
  }
}

/**
 * A git tree object for the current working tree (tracked, modified and untracked files, ignore rules applied).
 * Built in a throwaway index, so the developer's index, branch and stash are never touched.
 * Returns null when the project is not a git repository.
 */
export function snapshotTree(root: string): string | null {
  if (git(root, ['rev-parse', '--git-dir']) === null) return null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zrun-idx-'));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: path.join(dir, 'index') };
    if (git(root, ['add', '-A', '--', '.'], env) === null) return null;
    const tree = git(root, ['write-tree'], env);
    return tree ? tree.trim() : null;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export interface TurnDiff {
  text: string;
  files: string[];
  changedLines: number;
  truncated: boolean;
}

/** Count added and removed lines in a unified diff. */
export function countChangedLines(diff: string): number {
  let n = 0;
  for (const line of diff.split('\n')) {
    if ((line.startsWith('+') && !line.startsWith('+++')) || (line.startsWith('-') && !line.startsWith('---'))) n++;
  }
  return n;
}

/** Unified diff between two snapshots, limited to the given files (project-relative or absolute). */
export function diffBetween(root: string, from: string, to: string, files: string[]): TurnDiff {
  const rel = [...new Set(files.map((f) => (path.isAbsolute(f) ? path.relative(root, f) : f)).filter((f) => f && !f.startsWith('..')))];
  if (!rel.length) return { text: '', files: [], changedLines: 0, truncated: false };
  const out = git(root, ['diff', '--no-color', '--no-ext-diff', '--unified=3', from, to, '--', ...rel]) ?? '';
  const changedLines = countChangedLines(out);
  const truncated = out.length > MAX_DIFF_BYTES;
  const names = (git(root, ['diff', '--name-only', from, to, '--', ...rel]) ?? '').split('\n').filter(Boolean);
  return {
    text: truncated ? `${out.slice(0, MAX_DIFF_BYTES)}\n[diff truncated: ${out.length - MAX_DIFF_BYTES} more characters]` : out,
    files: names,
    changedLines,
    truncated,
  };
}
