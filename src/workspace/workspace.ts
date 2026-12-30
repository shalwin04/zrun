import { crossImports, symbolOverlap } from './symbols.js';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { renderFailures, runChecks, type CheckResult } from '../harness/checks.js';
import { loadHarness, type CheckSpec } from '../harness/policy.js';

/**
 * Workspaces: one git worktree per builder, on its own branch (zrun/<name>), next to the repo in
 * <repo>-workspaces/<name>. Claims only apply inside a workspace; workspaces are reconciled by `integrate`,
 * which merges into the base branch on a scratch worktree, runs the project checks on the merged result,
 * and only then moves the base branch. A failure leaves the base untouched. Nothing is ever pushed.
 */
const git = (cwd: string, args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const tryGit = (cwd: string, args: string[]): { ok: boolean; out: string } => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  return { ok: r.status === 0, out: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim() };
};

export const workspacesDir = (main: string): string => `${main}-workspaces`;
export const branchOf = (name: string): string => `zrun/${name}`;
export const validName = (name: string): boolean => /^[a-z0-9][a-z0-9._-]{0,40}$/.test(name);

export interface WorkspaceInfo {
  name: string;
  dir: string;
  branch: string;
  dirty: boolean;
  /** Commits on the workspace branch that the base does not have. */
  ahead: number;
}

/** Files a workspace has changed and not landed yet: committed on its branch since the base, plus uncommitted. Paths are relative to the repo root. */
export function pendingFiles(main: string, w: WorkspaceInfo): string[] {
  const base = currentBranch(main);
  const files = new Set<string>();
  if (base && w.ahead) for (const f of tryGit(main, ['diff', '--name-only', `${base}...${w.branch}`]).out.split('\n')) if (f) files.add(f);
  for (const l of tryGit(w.dir, ['status', '--porcelain']).out.split('\n')) {
    const f = l.slice(3).replace(/^"|"$/g, '').split(' -> ').pop();
    if (f) files.add(f);
  }
  return [...files];
}

export function currentBranch(main: string): string | undefined {
  const r = tryGit(main, ['symbolic-ref', '--short', 'HEAD']);
  return r.ok ? r.out : undefined;
}

/** Installed dependencies are not in git, so a fresh worktree has none. These top-level folders are linked from the main checkout. */
const DEP_DIRS = ['node_modules', '.venv', 'venv'];

/**
 * Link the main checkout's installed dependencies into a worktree, so project checks and agents can run there. The links are
 * added to the repository's local exclude file first: a .gitignore rule written as "node_modules/" does not match a symlink,
 * and a linked folder must never be committed or end up in a turn snapshot.
 */
export function linkDependencies(main: string, dir: string): string[] {
  const linked: string[] = [];
  const present = DEP_DIRS.filter((d) => fs.existsSync(path.join(main, d)) && !fs.existsSync(path.join(dir, d)));
  if (!present.length) return linked;
  const common = tryGit(main, ['rev-parse', '--git-common-dir']);
  if (common.ok) {
    try {
      const exclude = path.join(path.resolve(main, common.out), 'info', 'exclude');
      fs.mkdirSync(path.dirname(exclude), { recursive: true });
      const have = fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf8') : '';
      const add = present.filter((d) => !have.split('\n').includes(`/${d}`));
      if (add.length) fs.appendFileSync(exclude, `${have && !have.endsWith('\n') ? '\n' : ''}# zrun: dependency folders linked into workspaces\n${add.map((d) => `/${d}`).join('\n')}\n`);
    } catch {
      return linked; // without the exclude entry a link could be committed: do not link
    }
  }
  for (const d of present) {
    try {
      fs.symlinkSync(path.join(main, d), path.join(dir, d), 'dir');
      linked.push(d);
    } catch {
      /* best effort */
    }
  }
  return linked;
}

/** A worktree needs something to branch from. */
export const hasCommits = (main: string): boolean => tryGit(main, ['rev-parse', '--verify', '--quiet', 'HEAD']).ok;

export function createWorkspace(main: string, name: string): { dir: string; branch: string; created: boolean } {
  if (!validName(name)) throw new Error(`workspace names are lowercase letters, digits, "-", "_" or "." (got "${name}")`);
  const dir = path.join(workspacesDir(main), name);
  const branch = branchOf(name);
  if (fs.existsSync(path.join(dir, '.git'))) {
    linkDependencies(main, dir);
    return { dir, branch, created: false };
  }
  if (!hasCommits(main)) throw new Error('workspaces branch from your latest commit, and this repository has none yet. Make a first commit (git add -A && git commit -m init), then try again');
  fs.mkdirSync(workspacesDir(main), { recursive: true });
  const exists = tryGit(main, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).ok;
  const r = tryGit(main, exists ? ['worktree', 'add', dir, branch] : ['worktree', 'add', '-b', branch, dir, 'HEAD']);
  if (!r.ok) throw new Error(`could not create the workspace: ${r.out}`);
  linkDependencies(main, dir);
  return { dir, branch, created: true };
}

export function listWorkspaces(main: string): WorkspaceInfo[] {
  const base = currentBranch(main);
  const out: WorkspaceInfo[] = [];
  const raw = tryGit(main, ['worktree', 'list', '--porcelain']);
  if (!raw.ok) return out;
  for (const block of raw.out.split('\n\n')) {
    const dir = /^worktree (.+)$/m.exec(block)?.[1];
    const branch = /^branch refs\/heads\/(.+)$/m.exec(block)?.[1];
    if (!dir || !branch || !branch.startsWith('zrun/') || !dir.startsWith(workspacesDir(main))) continue;
    const dirty = tryGit(dir, ['status', '--porcelain']).out.length > 0;
    const ahead = base ? Number(tryGit(main, ['rev-list', '--count', `${base}..${branch}`]).out) || 0 : 0;
    out.push({ name: branch.slice(5), dir, branch, dirty, ahead });
  }
  return out;
}

export function removeWorkspace(main: string, name: string, force: boolean): { removed: boolean; reason?: string } {
  const ws = listWorkspaces(main).find((w) => w.name === name);
  if (!ws) return { removed: false, reason: `no workspace called "${name}"` };
  if (!force && ws.dirty) return { removed: false, reason: 'it has uncommitted changes (commit or integrate them, or pass --force)' };
  if (!force && ws.ahead > 0) return { removed: false, reason: `it has ${ws.ahead} commit(s) that are not integrated (run "zrun integrate ${name}", or pass --force)` };
  const r = tryGit(main, ['worktree', 'remove', ...(force ? ['--force'] : []), ws.dir]);
  if (!r.ok) return { removed: false, reason: r.out };
  tryGit(main, ['branch', force ? '-D' : '-d', ws.branch]);
  return { removed: true };
}

export interface IntegrateResult {
  ok: boolean;
  /** What happened, step by step, for the developer. */
  steps: string[];
  /** Files both sides changed since they diverged: a hint of where semantic conflicts hide. */
  overlap: string[];
  /** Symbols (functions, classes) both sides changed in the same file, and imports across the two sides' changes. */
  symbolOverlap: { file: string; symbols: string[] }[];
  crossImports: string[];
  lockfileConflicts: string[];
  unreadableOverlap?: string[];
  conflicts: string[];
  failedChecks: string[];
  /** Checks that fail on the merged result but already fail on the base branch: not caused by this merge. */
  preexisting: string[];
  /** Auto mode only: why a human should look before this lands (the change was verified but not merged). */
  needsHuman: string[];
  mergedCommit?: string;
  base?: string;
}

/**
 * Merge a workspace into the base branch (the branch checked out in the main checkout). The merge and the checks happen on a
 * scratch worktree; the base branch only moves, by fast-forward, when everything passed. `dryRun` stops before moving it.
 */
export function integrate(main: string, name: string, opts: { commit?: boolean; dryRun?: boolean; auto?: { maxFiles: number; maxLines: number } } = {}): IntegrateResult {
  const res: IntegrateResult = { ok: false, steps: [], overlap: [], symbolOverlap: [], crossImports: [], lockfileConflicts: [], conflicts: [], failedChecks: [], preexisting: [], needsHuman: [] };
  const ws = listWorkspaces(main).find((w) => w.name === name);
  if (!ws) {
    res.steps.push(`no workspace called "${name}"`);
    return res;
  }
  const base = currentBranch(main);
  if (!base) {
    res.steps.push('the main checkout is not on a branch (detached HEAD): check out the branch to integrate into');
    return res;
  }
  res.base = base;
  if (ws.dirty) {
    if (!opts.commit) {
      res.steps.push(`workspace "${name}" has uncommitted changes: commit them, or run again with --commit to commit them as "zrun: ${name}"`);
      return res;
    }
    const c = tryGit(ws.dir, ['add', '-A']);
    const k = c.ok ? tryGit(ws.dir, ['commit', '-q', '-m', `zrun: ${name}`]) : c;
    if (!k.ok) {
      res.steps.push(`could not commit the workspace's changes: ${k.out}`);
      return res;
    }
    res.steps.push(`committed the workspace's changes on ${ws.branch}`);
  }
  if (!opts.dryRun && tryGit(main, ['status', '--porcelain', '--untracked-files=no']).out) {
    res.steps.push(`the main checkout (${base}) has uncommitted changes to tracked files: commit or stash them first, or use --check to only test the merge`);
    return res;
  }
  // where both sides touched the same files since they diverged
  const mb = tryGit(main, ['merge-base', base, ws.branch]);
  if (mb.ok) {
    const side = (ref: string) => new Set(tryGit(main, ['diff', '--name-only', `${mb.out}..${ref}`]).out.split('\n').filter(Boolean));
    const a = side(base);
    res.overlap = [...side(ws.branch)].filter((f) => a.has(f));
    const so = symbolOverlap(main, mb.out, base, ws.branch, res.overlap);
    res.symbolOverlap = so.shared;
    res.crossImports = crossImports(main, mb.out, base, ws.branch);
    res.unreadableOverlap = so.unknown;
  }
  if (tryGit(main, ['rev-list', '--count', `${base}..${ws.branch}`]).out === '0') {
    res.ok = true;
    res.steps.push(`nothing to integrate: ${ws.branch} has no commits that ${base} lacks`);
    return res;
  }
  if (opts.auto) {
    // simple enough to land unattended? otherwise it is verified but left for a human
    const stat = tryGit(main, ['diff', '--numstat', `${base}...${ws.branch}`]).out.split('\n').filter(Boolean).map((l) => l.split('\t'));
    // tests the tester wrote are checked by running them, so they do not count toward "too big to land unattended"
    const isTest = (f: string) => /(^|\/)(tests?|__tests__|spec)\/|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)test_[^/]*\.py$|_test\.(py|go)$/.test(f);
    const counted = stat.filter((r) => !isTest(r[2] ?? ''));
    const lines = counted.reduce((n, r) => n + (Number(r[0]) || 0) + (Number(r[1]) || 0), 0);
    if (counted.length > opts.auto.maxFiles) res.needsHuman.push(`touches ${counted.length} files (limit ${opts.auto.maxFiles})`);
    if (lines > opts.auto.maxLines) res.needsHuman.push(`changes ${lines} lines (limit ${opts.auto.maxLines})`);
    // both sides in one file is fine when they changed different functions and the merged checks pass; the same function, or a file we cannot read, needs a human
    if (res.symbolOverlap.length) res.needsHuman.push(`${base} also changed ${res.symbolOverlap.slice(0, 2).map((o) => `${o.file}${o.symbols[0] === '(top of file)' ? '' : ` (${o.symbols.slice(0, 2).join(', ')})`}`).join(', ')}`);
    if (res.unreadableOverlap?.length) res.needsHuman.push(`${base} also changed ${res.unreadableOverlap.slice(0, 3).join(', ')}`);
    if (res.needsHuman.length) opts = { ...opts, dryRun: true };
  }
  const scratch = path.join(workspacesDir(main), `.integrate-${name}-${Date.now().toString(36)}`);
  const cleanup = () => {
    tryGit(main, ['worktree', 'remove', '--force', scratch]);
    fs.rmSync(scratch, { recursive: true, force: true });
    tryGit(main, ['worktree', 'prune']);
  };
  try {
    const add = tryGit(main, ['worktree', 'add', '--detach', scratch, base]);
    if (!add.ok) {
      res.steps.push(`could not prepare a scratch worktree: ${add.out}`);
      return res;
    }
    // append-only files (changelogs, ignore lists) merge by keeping both sides' lines instead of conflicting
    const attrs = path.join(scratch, '.zrun-attributes');
    fs.writeFileSync(attrs, ['CHANGELOG* merge=union', 'CHANGES* merge=union', 'HISTORY* merge=union', '.gitignore merge=union', ''].join('\n'));
    const merge = tryGit(scratch, ['-c', `core.attributesFile=${attrs}`, '-c', 'user.name=zrun', '-c', 'user.email=zrun@localhost', 'merge', '--no-ff', '-m', `Integrate workspace ${name}`, ws.branch]);
    if (!merge.ok) {
      res.conflicts = tryGit(scratch, ['diff', '--name-only', '--diff-filter=U']).out.split('\n').filter(Boolean);
      tryGit(scratch, ['merge', '--abort']);
      res.lockfileConflicts = res.conflicts.filter((f) => /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|poetry\.lock|Pipfile\.lock|go\.sum)$/.test(f));
      res.steps.push(res.conflicts.length ? `merge conflict in ${res.conflicts.join(', ')}; ${base} is untouched` : `the merge failed: ${merge.out}`);
      if (res.lockfileConflicts.length) res.steps.push(`${res.lockfileConflicts.join(', ')} conflict: do not merge a lockfile by hand. Merge ${base} into the workspace, take either side, then reinstall to regenerate it`);
      return res;
    }
    res.steps.push(`merged ${ws.branch} into a scratch copy of ${base} without conflicts`);
    fs.rmSync(attrs, { force: true });
    if (res.overlap.length && !res.symbolOverlap.length) res.steps.push(`both sides changed ${res.overlap.slice(0, 3).join(', ')}, but different functions: the checks on the merged result decide`);
    if (res.crossImports.length) res.steps.push(`worth a look: ${res.crossImports.slice(0, 3).join('; ')}`);
    linkDependencies(main, scratch);
    const policy = loadHarness(main);
    if (policy.checks.length) {
      const results = runChecks(policy.checks, scratch);
      let bad = results.filter((r) => !r.ok);
      if (bad.length) {
        // a check that already fails on the base branch is not this merge's doing: only new failures block
        const pre = preexistingFailures(main, git(main, ['rev-parse', 'HEAD']), policy.checks, bad, [scratch]);
        res.preexisting = pre;
        bad = bad.filter((b) => !pre.includes(b.name));
      }
      if (res.preexisting.length) res.steps.push(`${res.preexisting.join(', ')} already fail${res.preexisting.length === 1 ? 's' : ''} on ${base}; not caused by this merge, so not blocking`);
      if (bad.length) {
        res.failedChecks = bad.map((b) => b.name);
        res.steps.push(`the merged result fails ${res.failedChecks.join(', ')}; ${base} is untouched`);
        res.steps.push(renderFailures(results, 1, 0, 'commit'));
        return res;
      }
      res.steps.push(`no new check failures on the merged result (${policy.checks.map((c) => c.name).join(', ')})`);
    } else {
      res.steps.push('no project checks are defined (zrun harness init), so only the textual merge was verified');
    }
    const merged = git(scratch, ['rev-parse', 'HEAD']);
    res.mergedCommit = merged;
    if (opts.dryRun) {
      res.ok = true;
      res.steps.push(res.needsHuman.length ? `needs your review (${res.needsHuman.join('; ')}): it merges cleanly and the checks pass, but ${base} was not moved. Land it with: zrun integrate ${name}` : `dry run: ${base} was not moved`);
      return res;
    }
    const ff = tryGit(main, ['merge', '--ff-only', merged]);
    if (!ff.ok) {
      res.steps.push(`${base} moved while integrating; run again (${ff.out.split('\n')[0]})`);
      return res;
    }
    res.ok = true;
    res.steps.push(`${base} now includes ${name} (${merged.slice(0, 7)}). Nothing was pushed.`);
    return res;
  } finally {
    cleanup();
  }
}


/** Failure output with the parts that drift removed (directories, line numbers, code frames), so "the same failure" can be compared. */
export function normalizeFailure(out: string, dirs: string[]): string {
  let t = out;
  for (const d of dirs) if (d) t = t.split(d).join('<dir>');
  return t
    .split('\n')
    .filter((l) => !/^\s*>?\s*\d+\s*[|│]/.test(l))
    .join('\n')
    .replace(/\b\d+:\d+\b/g, 'L:C')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Which of these failing checks already fail on commit `sha` with the same output: not the change's doing. The commit is checked out in a
 * scratch worktree (dependencies linked); the result is cached per commit so a turn gate does not pay for it every time.
 */
export function preexistingFailures(main: string, sha: string, specs: CheckSpec[], failing: CheckResult[], dirs: string[] = []): string[] {
  const common = tryGit(main, ['rev-parse', '--git-common-dir']);
  const cacheFile = common.ok ? path.join(path.resolve(main, common.out), 'zrun-baseline.json') : '';
  let cache: { sha?: string; out?: Record<string, string | null> } = {};
  try {
    if (cacheFile) cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  } catch {
    cache = {};
  }
  const key = (c: CheckSpec) => `${c.name}\u0000${c.run}`;
  const out: Record<string, string | null> = cache.sha === sha ? { ...cache.out } : {};
  const need = specs.filter((c) => failing.some((f) => f.name === c.name) && !(key(c) in out));
  if (need.length) {
    const dir = path.join(workspacesDir(main), `.baseline-${Date.now().toString(36)}`);
    try {
      if (tryGit(main, ['worktree', 'add', '--detach', dir, sha]).ok) {
        linkDependencies(main, dir);
        for (const r of runChecks(need, dir)) {
          const spec = need.find((c) => c.name === r.name)!;
          out[key(spec)] = r.ok ? null : normalizeFailure(r.output, [dir]);
        }
      }
    } finally {
      tryGit(main, ['worktree', 'remove', '--force', dir]);
      fs.rmSync(dir, { recursive: true, force: true });
    }
    try {
      if (cacheFile) fs.writeFileSync(cacheFile, JSON.stringify({ sha, out }));
    } catch {
      /* cache is optional */
    }
  }
  return failing
    .filter((f) => {
      const spec = specs.find((c) => c.name === f.name);
      const base = spec ? out[key(spec)] : undefined;
      return typeof base === 'string' && base.length > 5 && base === normalizeFailure(f.output, dirs); // a failure with no real output says nothing about being "the same"
    })
    .map((f) => f.name);
}


export interface SyncResult {
  synced: boolean;
  /** Commits the base branch has that the workspace lacked. */
  behind: number;
  /** Files those commits changed. */
  files: string[];
  reason?: string;
}

/** How far the base branch has moved on since the workspace branched or last synced, and what it changed. */
export function behindBase(main: string, name: string): { behind: number; files: string[]; base?: string } {
  const base = currentBranch(main);
  const ws = listWorkspaces(main).find((w) => w.name === name);
  if (!base || !ws) return { behind: 0, files: [] };
  const behind = Number(tryGit(main, ['rev-list', '--count', `${ws.branch}..${base}`]).out) || 0;
  const mb = tryGit(main, ['merge-base', base, ws.branch]);
  const files = behind && mb.ok ? tryGit(main, ['diff', '--name-only', `${mb.out}..${base}`]).out.split('\n').filter(Boolean) : [];
  return { behind, files, base };
}

/** Bring the base branch's newer commits into a clean workspace, so the agent works on top of what has landed. A conflict is undone and reported. */
export function syncWorkspace(main: string, name: string): SyncResult {
  const ws = listWorkspaces(main).find((w) => w.name === name);
  const info = behindBase(main, name);
  if (!ws || !info.base) return { synced: false, behind: 0, files: [], reason: 'no such workspace or no base branch' };
  if (!info.behind) return { synced: false, behind: 0, files: [], reason: 'already up to date' };
  if (ws.dirty) return { synced: false, behind: info.behind, files: info.files, reason: 'the workspace has uncommitted changes' };
  const m = tryGit(ws.dir, ['-c', 'user.name=zrun', '-c', 'user.email=zrun@localhost', 'merge', '--no-edit', '-m', `Sync ${info.base} into ${name}`, info.base]);
  if (!m.ok) {
    tryGit(ws.dir, ['merge', '--abort']);
    return { synced: false, behind: info.behind, files: info.files, reason: 'merging it conflicts; the workspace was left as it was' };
  }
  return { synced: true, behind: info.behind, files: info.files };
}

/** Workspaces that are fully landed and clean, and that none of `inUse` names. Removes them unless `dryRun`. */
export function pruneWorkspaces(main: string, inUse: string[] = [], dryRun = false): string[] {
  const out: string[] = [];
  for (const w of listWorkspaces(main)) {
    if (w.dirty || w.ahead || inUse.includes(w.name)) continue;
    if (dryRun || removeWorkspace(main, w.name, false).removed) out.push(w.name);
  }
  return out;
}
