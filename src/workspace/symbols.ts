import { spawnSync } from 'node:child_process';
import path from 'node:path';

/**
 * Cheap symbol awareness for merges: which top-level functions, classes and methods did each side change? Two sides that edited
 * different symbols of one file merge cleanly and are usually fine; the same symbol edited twice, or a change next to an import
 * of a changed file, deserves a human look. Regex based on purpose: no parser dependencies, and a miss only means "ask a human".
 */
export interface Sym { name: string; start: number }

const JS_EXT = new Set(['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs']);
const PY_EXT = new Set(['.py']);
export const supported = (file: string) => JS_EXT.has(path.extname(file)) || PY_EXT.has(path.extname(file));

const JS_DECL = /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\*?\s+([A-Za-z_$][\w$]*)|class\s+([A-Za-z_$][\w$]*)|(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=|(?:interface|type|enum)\s+([A-Za-z_$][\w$]*))/;
const JS_METHOD = /^\s{2,}(?:public\s+|private\s+|protected\s+|static\s+|async\s+)*([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::[^{]+)?\{\s*$/;
const PY_DECL = /^\s*(?:async\s+)?(?:def|class)\s+([A-Za-z_]\w*)/;

export function symbolsOf(file: string, content: string): Sym[] {
  const py = PY_EXT.has(path.extname(file));
  const out: Sym[] = [];
  content.split('\n').forEach((line, i) => {
    const m = py ? PY_DECL.exec(line) : JS_DECL.exec(line) ?? (/^\s{2,}/.test(line) ? JS_METHOD.exec(line) : null);
    const name = m && (m[1] ?? m[2] ?? m[3] ?? m[4]);
    if (name && !['if', 'for', 'while', 'switch', 'catch', 'function', 'return'].includes(name)) out.push({ name, start: i + 1 });
  });
  return out;
}

/** The symbol a line belongs to: the nearest declaration above it, or null for the top of the file. */
export function symbolAt(syms: Sym[], line: number): string | null {
  let cur: string | null = null;
  for (const s of syms) if (s.start <= line) cur = s.name; else break;
  return cur;
}

const git = (cwd: string, args: string[]) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 20_000_000 });
  return r.status === 0 ? (r.stdout ?? '') : '';
};

/** Lines of the common ancestor that one side changed (hunk ranges from a zero-context diff). */
export function changedBaseLines(cwd: string, mb: string, ref: string, file: string): number[] {
  const out = git(cwd, ['diff', '-U0', `${mb}..${ref}`, '--', file]);
  const lines: number[] = [];
  for (const m of out.matchAll(/^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/gm)) {
    const a = Number(m[1]);
    const n = m[2] === undefined ? 1 : Number(m[2]);
    if (n === 0) lines.push(a); else for (let i = 0; i < n; i++) lines.push(a + i);
  }
  return lines;
}

export interface SymbolOverlap { file: string; symbols: string[] }

/** For files both sides changed: the symbols both touched, and the files whose language we cannot read. */
export function symbolOverlap(cwd: string, mb: string, base: string, branch: string, files: string[]): { shared: SymbolOverlap[]; unknown: string[] } {
  const shared: SymbolOverlap[] = [];
  const unknown: string[] = [];
  for (const f of files) {
    if (!supported(f)) { unknown.push(f); continue; }
    const syms = symbolsOf(f, git(cwd, ['show', `${mb}:${f}`]));
    const mine = new Set(changedBaseLines(cwd, mb, branch, f).map((l) => symbolAt(syms, l) ?? '(top of file)'));
    const theirs = new Set(changedBaseLines(cwd, mb, base, f).map((l) => symbolAt(syms, l) ?? '(top of file)'));
    const both = [...mine].filter((s) => theirs.has(s));
    if (both.length) shared.push({ file: f, symbols: both });
  }
  return { shared, unknown };
}

/** Files one side changed that import a file the other side changed (an API may have moved under them). */
export function crossImports(cwd: string, mb: string, base: string, branch: string): string[] {
  const names = (ref: string) => git(cwd, ['diff', '--name-only', `${mb}..${ref}`]).split('\n').filter(Boolean);
  const ours = names(branch);
  const theirs = names(base);
  const out: string[] = [];
  const check = (importers: string[], changed: string[], ref: string, who: string) => {
    for (const imp of importers.filter(supported)) {
      const text = git(cwd, ['show', `${ref}:${imp}`]);
      for (const c of changed) {
        if (c === imp) continue;
        const stem = path.basename(c, path.extname(c));
        if (new RegExp(`(?:from|require\\(|import)\\s*['"][^'"]*\\b${stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"]`).test(text) || (path.extname(imp) === '.py' && new RegExp(`(?:from|import)\\s+[\\w.]*\\b${stem}\\b`).test(text))) out.push(`${imp} (${who}) imports ${c}`);
      }
    }
  };
  check(ours, theirs, branch, 'workspace');
  check(theirs, ours, base, 'base');
  return out;
}
