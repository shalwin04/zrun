import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { patternMatches } from '../core/coordinator.js';
import type { BoardClaim } from './types.js';

export interface FileRow {
  path: string;
  name: string;
  depth: number;
  dir: boolean;
  /** git status letter for a file (M, A, ?, D) or the number of changed files under a folder. */
  status?: string;
  changed: number;
  holder?: string;
  open?: boolean;
}

const SKIP = new Set(['node_modules', '.git', 'dist', 'build', '.next', '.turbo', 'target', '__pycache__', '.venv']);
const MAX_FILES = 4000;

function git(root: string, args: string[]): string | null {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 8000, maxBuffer: 16 * 1024 * 1024 });
  } catch {
    return null;
  }
}

function walk(root: string, rel = '', depth = 0, acc: string[] = []): string[] {
  if (depth > 4 || acc.length > MAX_FILES) return acc;
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const e of entries) {
    if (SKIP.has(e.name) || (e.name.startsWith('.') && e.name !== '.zrun' && e.isDirectory())) continue;
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) walk(root, r, depth + 1, acc);
    else acc.push(r);
  }
  return acc;
}

/** Files of a working folder (tracked and untracked, ignore rules applied; plain walk outside git) and their change state. */
export function listFiles(root: string): { files: string[]; status: Map<string, string> } {
  const status = new Map<string, string>();
  const tracked = git(root, ['ls-files', '-co', '--exclude-standard']);
  const files = tracked === null ? walk(root) : tracked.split('\n').filter(Boolean).slice(0, MAX_FILES);
  const st = git(root, ['status', '--porcelain', '-uall']);
  if (st) {
    for (const line of st.split('\n')) {
      if (line.length < 4) continue;
      const code = line.slice(0, 2).trim() || '?';
      const f = line.slice(3).replace(/^"|"$/g, '').split(' -> ').pop()!;
      status.set(f, code === '??' ? '?' : code[0]!);
    }
  }
  return { files, status };
}

/** Flatten a file list into visible tree rows. Folders in `open` are expanded; changed files are always reachable. */
export function buildRows(files: string[], status: Map<string, string>, claims: BoardClaim[], open: Set<string>): FileRow[] {
  type Node = { name: string; path: string; dir: boolean; kids: Map<string, Node>; changed: number };
  const rootNode: Node = { name: '', path: '', dir: true, kids: new Map(), changed: 0 };
  const all = new Set(files);
  for (const f of status.keys()) all.add(f); // deleted files still show
  for (const f of all) {
    const parts = f.split('/');
    let n = rootNode;
    parts.forEach((part, i) => {
      const p = parts.slice(0, i + 1).join('/');
      let k = n.kids.get(part);
      if (!k) n.kids.set(part, (k = { name: part, path: p, dir: i < parts.length - 1, kids: new Map(), changed: 0 }));
      if (status.has(f)) k.changed++;
      n = k;
    });
  }
  const holderOf = (rel: string, dir: boolean) => claims.find((c) => patternMatches(c.pattern, dir ? `${rel}/` : rel) || (dir && c.pattern.startsWith(`${rel}/`)))?.owner;
  const rows: FileRow[] = [];
  const visit = (n: Node, depth: number) => {
    const kids = [...n.kids.values()].sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
    for (const k of kids) {
      const isOpen = k.dir && open.has(k.path);
      rows.push({ path: k.path, name: k.name, depth, dir: k.dir, status: k.dir ? undefined : status.get(k.path), changed: k.changed, holder: holderOf(k.path, k.dir), open: isOpen });
      if (isOpen) visit(k, depth + 1);
    }
  };
  visit(rootNode, 0);
  return rows;
}
