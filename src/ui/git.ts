import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const run = (cwd: string, cmd: string, args: string[], timeout = 15_000): { ok: boolean; out: string; err: string } => {
  try {
    return { ok: true, out: execFileSync(cmd, args, { cwd, encoding: 'utf8', timeout, maxBuffer: 20 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }), err: '' };
  } catch (e) {
    const x = e as { stdout?: string; stderr?: string; message: string };
    return { ok: false, out: String(x.stdout ?? ''), err: String(x.stderr ?? x.message) };
  }
};
export const git = (cwd: string, args: string[], timeout?: number) => run(cwd, 'git', args, timeout);

export interface FileChange {
  path: string;
  /** M modified, A added, D deleted, R renamed, ? untracked */
  status: string;
  additions: number;
  deletions: number;
  untracked?: boolean;
}

export interface RepoStatus {
  branch: string;
  base?: string;
  upstream?: string;
  ahead: number;
  behind: number;
  dirty: number;
  files: FileChange[];
  /** Commits on this branch that the base does not have. */
  commitsAhead: number;
}

/** The branch changes are measured against: origin's default, else main/master. */
export function baseBranch(cwd: string): string | undefined {
  const head = git(cwd, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
  if (head.ok && head.out.trim()) return head.out.trim();
  for (const b of ['main', 'master', 'origin/main', 'origin/master']) if (git(cwd, ['rev-parse', '--verify', '--quiet', b]).ok) return b;
  return undefined;
}

export function status(cwd: string): RepoStatus | { error: string } {
  const br = git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (!br.ok) return { error: br.err.trim() || 'not a git repository' };
  const branch = br.out.trim();
  const up = git(cwd, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']);
  const upstream = up.ok ? up.out.trim() : undefined;
  let ahead = 0;
  let behind = 0;
  if (upstream) {
    const c = git(cwd, ['rev-list', '--left-right', '--count', `HEAD...${upstream}`]);
    if (c.ok) [ahead, behind] = c.out.trim().split(/\s+/).map(Number) as [number, number];
  }
  const base = baseBranch(cwd);
  let mergeBase: string | undefined;
  let commitsAhead = 0;
  if (base) {
    const mb = git(cwd, ['merge-base', 'HEAD', base]);
    if (mb.ok) mergeBase = mb.out.trim();
    const n = git(cwd, ['rev-list', '--count', `${base}..HEAD`]);
    if (n.ok) commitsAhead = Number(n.out.trim()) || 0;
  }
  const files = changes(cwd, mergeBase ?? 'HEAD');
  const dirty = git(cwd, ['status', '--porcelain']).out.split('\n').filter(Boolean).length;
  return { branch, base, upstream, ahead, behind, dirty, files, commitsAhead };
}

/** Files changed in the working tree versus `since` (committed, staged, unstaged) plus untracked files. */
export function changes(cwd: string, since: string): FileChange[] {
  const out = new Map<string, FileChange>();
  const ns = git(cwd, ['diff', '--numstat', '--no-renames', since]).out;
  const st = git(cwd, ['diff', '--name-status', '--no-renames', since]).out;
  const kind = new Map<string, string>();
  for (const l of st.split('\n').filter(Boolean)) {
    const [s, ...p] = l.split('\t');
    kind.set(p.join('\t'), s![0]!);
  }
  for (const l of ns.split('\n').filter(Boolean)) {
    const [a, d, ...p] = l.split('\t');
    const file = p.join('\t');
    out.set(file, { path: file, status: kind.get(file) ?? 'M', additions: a === '-' ? 0 : Number(a), deletions: d === '-' ? 0 : Number(d) });
  }
  for (const f of git(cwd, ['ls-files', '--others', '--exclude-standard']).out.split('\n').filter(Boolean)) {
    let lines = 0;
    try {
      const body = fs.readFileSync(path.join(cwd, f), 'utf8');
      lines = body.split('\n').length - (body.endsWith('\n') ? 1 : 0);
    } catch {
      /* binary or unreadable */
    }
    out.set(f, { path: f, status: '?', additions: lines, deletions: 0, untracked: true });
  }
  return [...out.values()].sort((a, b) => a.path.localeCompare(b.path));
}

/** The patch for one file, against the merge base (untracked files show as all-added). */
export function filePatch(cwd: string, file: string, since: string): string {
  if (file.startsWith('-') || file.includes('\0')) return '';
  const tracked = git(cwd, ['ls-files', '--error-unmatch', '--', file]).ok || git(cwd, ['diff', '--name-only', since, '--', file]).out.trim() !== '';
  if (tracked) return git(cwd, ['diff', '--no-renames', since, '--', file]).out;
  const abs = path.join(cwd, file);
  const r = run(cwd, 'git', ['diff', '--no-index', '--', '/dev/null', abs]);
  return r.out; // --no-index exits 1 when files differ, which run() reports as !ok but with the output
}

export function mergeBaseOf(cwd: string): string {
  const base = baseBranch(cwd);
  if (base) {
    const mb = git(cwd, ['merge-base', 'HEAD', base]);
    if (mb.ok) return mb.out.trim();
  }
  return 'HEAD';
}

export function commit(cwd: string, message: string, all = true): { ok: boolean; sha?: string; error?: string } {
  if (!message.trim()) return { ok: false, error: 'a commit message is required' };
  if (all) {
    const a = git(cwd, ['add', '-A']);
    if (!a.ok) return { ok: false, error: a.err.trim() };
  }
  const c = git(cwd, ['commit', '-m', message], 60_000);
  if (!c.ok) return { ok: false, error: (c.err || c.out).trim().split('\n').slice(-3).join('\n') };
  return { ok: true, sha: git(cwd, ['rev-parse', '--short', 'HEAD']).out.trim() };
}

/** Push the current branch (sets the upstream the first time). Only ever called from an explicit user action. */
export function push(cwd: string): { ok: boolean; error?: string; output?: string } {
  const branch = git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']).out.trim();
  const hasUp = git(cwd, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']).ok;
  const r = git(cwd, hasUp ? ['push'] : ['push', '-u', 'origin', branch], 120_000);
  return r.ok ? { ok: true, output: (r.err + r.out).trim() } : { ok: false, error: r.err.trim().split('\n').slice(-4).join('\n') };
}

export const ghAvailable = (): boolean => run(process.cwd(), 'gh', ['--version']).ok;

export interface PrInfo {
  number: number;
  url: string;
  state: string;
  title: string;
  isDraft?: boolean;
  checks?: string;
}

export function prForBranch(cwd: string): PrInfo | undefined {
  const r = run(cwd, 'gh', ['pr', 'view', '--json', 'number,url,state,title,isDraft,statusCheckRollup'], 20_000);
  if (!r.ok) return undefined;
  try {
    const j = JSON.parse(r.out) as { number: number; url: string; state: string; title: string; isDraft?: boolean; statusCheckRollup?: Array<{ conclusion?: string; status?: string }> };
    const rollup = j.statusCheckRollup ?? [];
    const failed = rollup.filter((c) => c.conclusion === 'FAILURE').length;
    const pending = rollup.filter((c) => c.status !== 'COMPLETED').length;
    return { number: j.number, url: j.url, state: j.state, title: j.title, isDraft: j.isDraft, checks: rollup.length ? (failed ? `${failed} failing` : pending ? `${pending} running` : 'passing') : undefined };
  } catch {
    return undefined;
  }
}

export function createPr(cwd: string, o: { title: string; body: string; draft?: boolean; base?: string }): { ok: boolean; url?: string; error?: string } {
  if (!o.title.trim()) return { ok: false, error: 'a title is required' };
  const args = ['pr', 'create', '--title', o.title, '--body', o.body, ...(o.draft ? ['--draft'] : []), ...(o.base ? ['--base', o.base.replace(/^origin\//, '')] : [])];
  const r = run(cwd, 'gh', args, 60_000);
  if (!r.ok) return { ok: false, error: (r.err || r.out).trim().split('\n').slice(-3).join('\n') };
  return { ok: true, url: r.out.trim().split('\n').pop() };
}
