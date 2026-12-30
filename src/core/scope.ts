import fs from 'node:fs';
import path from 'node:path';
import { normalizePattern, overlaps, patternMatches } from './coordinator.js';

/** "src/auth,tests/auth/**" or a list of them -> normalized patterns (a folder ends in /). Empty and duplicate entries are dropped. */
export function parseScope(input: string | string[]): string[] {
  const list = (Array.isArray(input) ? input : [input]).flatMap((s) => s.split(',')).map((s) => s.trim()).filter(Boolean);
  return [...new Set(list.map((p) => normalizePattern(p)))];
}

/** A path that is a folder on disk becomes "folder/", so it covers what is inside it (same rule as file claims). */
export function resolveScope(root: string, scope: string[]): string[] {
  return scope.map((p) => {
    if (p.endsWith('/')) return p;
    try {
      return fs.statSync(path.join(root, p)).isDirectory() ? `${p}/` : p;
    } catch {
      return p;
    }
  });
}

export function inScope(scope: string[], rel: string): boolean {
  return scope.some((p) => patternMatches(p, rel));
}

export function scopesOverlap(a: string[], b: string[]): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const x of a) for (const y of b) if (overlaps(x, y)) out.push([x, y]);
  return out;
}

export interface ScopeConflict {
  kind: 'scope' | 'editing' | 'unlanded';
  /** Who: an agent label, or a workspace name. */
  with: string;
  /** The file or pattern in the way. */
  path: string;
}

export const describeConflict = (c: ScopeConflict): string =>
  c.kind === 'scope' ? `${c.with} reserved ${c.path}` : c.kind === 'editing' ? `${c.with} is editing ${c.path}` : `workspace ${c.with} has changed ${c.path} and not landed it yet`;
