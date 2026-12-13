import { execFileSync } from 'node:child_process';

export interface LiveState {
  branch: string | null;
  changed: string[];
  diffStat: string;
  recentCommits: string[];
}

function git(root: string, args: string[]): string | null {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).trim();
  } catch {
    return null;
  }
}

/** Mechanical facts about the working tree. Empty when the project is not a git repo. */
export function liveState(root: string): LiveState {
  const status = git(root, ['status', '--porcelain']);
  return {
    branch: git(root, ['rev-parse', '--abbrev-ref', 'HEAD']),
    changed: status ? status.split('\n').slice(0, 30) : [],
    diffStat: (git(root, ['diff', '--stat', 'HEAD']) ?? '').split('\n').slice(-12).join('\n'),
    recentCommits: (git(root, ['log', '--oneline', '-5']) ?? '').split('\n').filter(Boolean),
  };
}
