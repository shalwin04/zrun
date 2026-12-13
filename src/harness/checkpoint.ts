import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { snapshotTree } from '../review/snapshot.js';

const REF = 'refs/zrun/ckpt';

function git(root: string, args: string[], env: NodeJS.ProcessEnv = process.env, input?: string): string | null {
  try {
    return execFileSync('git', args, { cwd: root, env, input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'], timeout: 15_000, maxBuffer: 32 * 1024 * 1024 });
  } catch {
    return null;
  }
}

export interface Checkpoint {
  id: string;
  at: number;
  label: string;
  note: string;
  tree: string;
}

/**
 * Pin a tree so git never garbage-collects it: a parentless commit under refs/zrun/ckpt.
 * The developer's branches, index and stash are untouched.
 */
export function createCheckpoint(root: string, tree: string, label: string, note: string): Checkpoint | null {
  const at = Date.now();
  const msg = JSON.stringify({ label, note: note.slice(0, 200) });
  const env = { ...process.env, GIT_AUTHOR_NAME: 'zrun', GIT_AUTHOR_EMAIL: 'zrun@localhost', GIT_COMMITTER_NAME: 'zrun', GIT_COMMITTER_EMAIL: 'zrun@localhost' };
  const commit = git(root, ['commit-tree', tree, '-m', msg], env)?.trim();
  if (!commit) return null;
  const id = `${at.toString(36)}-${commit.slice(0, 6)}`;
  if (git(root, ['update-ref', `${REF}/${id}`, commit]) === null) return null;
  return { id, at, label, note, tree };
}

export function listCheckpoints(root: string, limit = 30): Checkpoint[] {
  const out = git(root, ['for-each-ref', '--sort=-creatordate', `--count=${limit}`, '--format=%(refname:short)%09%(objectname)%09%(creatordate:unix)%09%(contents:subject)%09%(tree)', REF]);
  if (!out) return [];
  return out
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const [ref = '', , ts = '0', subject = '{}', tree = ''] = l.split('\t');
      let meta: { label?: string; note?: string } = {};
      try {
        meta = JSON.parse(subject);
      } catch {
        /* keep empty */
      }
      return { id: ref.replace(/^zrun\/ckpt\//, '').replace(/^refs\/zrun\/ckpt\//, ''), at: Number(ts) * 1000, label: meta.label ?? '', note: meta.note ?? '', tree };
    });
}

export interface RewindPlan {
  checkpoint: Checkpoint;
  restore: string[];
  remove: string[];
}

/** What rewinding to a checkpoint would change in the working tree right now. */
export function planRewind(root: string, idOrPrefix: string): RewindPlan | { error: string } {
  const all = listCheckpoints(root, 500);
  const hits = all.filter((c) => c.id === idOrPrefix || c.id.startsWith(idOrPrefix));
  if (hits.length === 0) return { error: `no checkpoint "${idOrPrefix}" (see "zrun checkpoints")` };
  if (hits.length > 1) return { error: `"${idOrPrefix}" matches ${hits.length} checkpoints; use more characters` };
  const checkpoint = hits[0]!;
  const now = snapshotTree(root);
  if (!now) return { error: 'this project is not a git repository' };
  const lines = (git(root, ['diff', '--name-status', '--no-renames', checkpoint.tree, now]) ?? '').split('\n').filter(Boolean);
  const restore: string[] = [];
  const remove: string[] = [];
  for (const l of lines) {
    const [st, ...rest] = l.split('\t');
    const f = rest.join('\t');
    if (!f) continue;
    if (st === 'A') remove.push(f); // exists now, did not then
    else restore.push(f); // modified or deleted since
  }
  return { checkpoint, restore, remove };
}

/** Put the files back. A safety checkpoint of the current state is taken first, so a rewind can itself be undone. */
export function applyRewind(root: string, plan: RewindPlan): { safety: Checkpoint | null } {
  const now = snapshotTree(root);
  const safety = now ? createCheckpoint(root, now, 'pre-rewind', `before rewinding to ${plan.checkpoint.id}`) : null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zrun-rw-'));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: path.join(dir, 'index') };
    git(root, ['read-tree', plan.checkpoint.tree], env);
    if (plan.restore.length) git(root, ['checkout-index', '-f', '-z', '--stdin'], env, plan.restore.join('\0') + '\0');
    for (const f of plan.remove) fs.rmSync(path.join(root, f), { force: true });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return { safety };
}
