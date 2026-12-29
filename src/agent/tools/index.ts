import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { makeShellTools } from './shell.js';
import type { Sandbox } from '../sandbox/index.js';
import type { Tool } from '../core/types.js';
import { parsePlan, renderPlan, type PlanItem } from '../core/resume.js';

/** Resolve a path inside the root. Anything that escapes the root (including via symlink) is refused. */
export function safePath(root: string, p: unknown, allowOutside = false): string {
  if (typeof p !== 'string' || !p) throw new Error('path is required');
  const abs = path.resolve(root, p);
  if (allowOutside) return abs;
  const realRoot = fs.realpathSync(root);
  let probe = abs;
  while (!fs.existsSync(probe)) probe = path.dirname(probe);
  const real = path.join(fs.realpathSync(probe), path.relative(probe, abs));
  if (real !== realRoot && !real.startsWith(realRoot + path.sep)) throw new Error(`path "${p}" is outside the workspace`);
  return abs;
}

export const lineHash = (s: string): string => crypto.createHash('sha1').update(s).digest('hex').slice(0, 4);

const str = (a: Record<string, unknown>, k: string): string => {
  const v = a[k];
  if (typeof v !== 'string') throw new Error(`${k} must be a string`);
  return v;
};

export const readTool: Tool = {
  name: 'read',
  readOnly: true,
  description: 'Read a file; each line is prefixed "N|". Use start/end for a range. Pass hashes:true to get "N#hash|" prefixes, only needed for the edit tool (replace and write need no hashes).',
  schema: { type: 'object', properties: { path: { type: 'string' }, start: { type: 'number' }, end: { type: 'number' }, hashes: { type: 'boolean' } }, required: ['path'] },
  async run(a, ctx) {
    const lines = fs.readFileSync(safePath(ctx.root, a.path, ctx.allowOutside), 'utf8').split('\n');
    const s = Math.max(1, Number(a.start ?? 1));
    const e = Math.min(lines.length, Number(a.end ?? lines.length));
    if (s > e) return { text: `empty range: start ${s} is after end ${e} (file has ${lines.length} lines)`, isError: true };
    const h = a.hashes === true;
    return { text: lines.slice(s - 1, e).map((l, i) => `${s + i}${h ? `#${lineHash(l)}` : ''}|${l}`).join('\n') };
  },
};

/** Create a file, or replace one wholesale. Cheaper and safer than a shell heredoc (no quoting). */
export const writeTool: Tool = {
  name: 'write',
  description: 'Create a file with the given content, or overwrite it completely. Parent folders are created. For a change to part of an existing file use replace or edit.',
  schema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] },
  async run(a, ctx) {
    const file = safePath(ctx.root, a.path, ctx.allowOutside);
    const content = str(a, 'content');
    const existed = fs.existsSync(file);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return { text: `${existed ? 'overwrote' : 'created'} ${a.path} (${content.split('\n').length} lines)` };
  },
};

/** Exact text replacement: no line numbers or hashes. Must match once unless replace_all. */
export const replaceTool: Tool = {
  name: 'replace',
  description: 'In a file, replace old_text (exact, including whitespace) with new_text. old_text must match exactly once, so include enough surrounding lines; pass replace_all:true to change every match.',
  schema: { type: 'object', properties: { path: { type: 'string' }, old_text: { type: 'string' }, new_text: { type: 'string' }, replace_all: { type: 'boolean' } }, required: ['path', 'old_text', 'new_text'] },
  async run(a, ctx) {
    const file = safePath(ctx.root, a.path, ctx.allowOutside);
    const body = fs.readFileSync(file, 'utf8');
    const old = str(a, 'old_text');
    const next = str(a, 'new_text');
    if (!old) return { text: 'old_text is empty; use write to create or overwrite a file', isError: true };
    const n = body.split(old).length - 1;
    if (n === 0) return { text: 'old_text was not found. It must match exactly, including indentation; read the file again and copy the lines.', isError: true };
    if (n > 1 && a.replace_all !== true) return { text: `old_text matches ${n} places; add surrounding lines to make it unique, or pass replace_all:true`, isError: true };
    fs.writeFileSync(file, a.replace_all === true ? body.split(old).join(next) : body.replace(old, () => next));
    return { text: `replaced ${a.replace_all === true ? n : 1} place(s) in ${a.path}` };
  },
};

/**
 * Edit by line range with a hash check: the model names the lines it saw (with their hashes) and the edit applies only if the file
 * still has those exact lines. A stale or misremembered view fails loudly instead of corrupting the file.
 */
export const editTool: Tool = {
  name: 'edit',
  description: 'Replace lines start..end (1-based, inclusive) with new text. Read the file with hashes:true first and pass the hashes of the first and last line; the edit is refused if they no longer match. To insert, use start=end+1 with hash of the line before as startHash.',
  schema: {
    type: 'object',
    properties: { path: { type: 'string' }, start: { type: 'number' }, end: { type: 'number' }, startHash: { type: 'string' }, endHash: { type: 'string' }, text: { type: 'string' } },
    required: ['path', 'start', 'end', 'startHash', 'endHash', 'text'],
  },
  async run(a, ctx) {
    const file = safePath(ctx.root, a.path, ctx.allowOutside);
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    const s = Number(a.start);
    const e = Number(a.end);
    if (!Number.isInteger(s) || !Number.isInteger(e) || s < 1 || e < s - 1 || e > lines.length) return { text: `bad range ${s}..${e} (file has ${lines.length} lines)`, isError: true };
    const insert = e === s - 1;
    const first = insert ? lines[s - 2] : lines[s - 1];
    const last = insert ? first : lines[e - 1];
    if (first === undefined || last === undefined || lineHash(first) !== a.startHash || lineHash(last) !== (insert ? a.startHash : a.endHash))
      return { text: 'the file changed since you read it (line hashes do not match); read it again', isError: true };
    const repl = str(a, 'text').split('\n');
    lines.splice(s - 1, insert ? 0 : e - s + 1, ...repl);
    fs.writeFileSync(file, lines.join('\n'));
    return { text: `edited ${a.path}: ${insert ? 'inserted' : 'replaced'} ${repl.length} line(s)` };
  },
};

/** Directories that are build output, caches or dependencies: never useful to search, and large. */
export const SKIP_DIRS = new Set(['.git', 'node_modules', '.next', 'dist', 'build', 'out', 'coverage', '.turbo', '.cache', '__pycache__', '.venv', 'venv', 'target', '.pytest_cache', '.DS_Store']);

const walk = (dir: string, out: string[], root: string): void => {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(ent.name)) continue;
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(p, out, root);
    else if (ent.isFile()) out.push(path.relative(root, p));
  }
};

const LINE_MAX = 300;
const clip = (l: string): string => (l.length > LINE_MAX ? `${l.slice(0, LINE_MAX)}... (${l.length} chars)` : l);

/** "*.ts", "src/**\/*.js" style globs (no braces) as a RegExp over a relative path. */
function globRe(g: string): RegExp {
  const re = g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*\/?/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]').replace(/\u0000/g, '(?:.*/)?');
  return new RegExp(g.includes('/') ? `^${re}$` : `(^|/)${re}$`);
}

function listFiles(ctx: { root: string; allowOutside?: boolean }, sub: unknown): { files: string[]; base: string } {
  const base = typeof sub === 'string' && sub ? safePath(ctx.root, sub, ctx.allowOutside) : ctx.root;
  const all: string[] = [];
  walk(base, all, ctx.root);
  return { files: all.sort(), base };
}

export const findTool: Tool = {
  name: 'find',
  readOnly: true,
  description: 'List files whose path contains `contains` (empty = all). Optional: path (folder to look in), glob (e.g. "*.ts"), limit (default 500). Skips build output and dependency directories (.git, node_modules, .next, dist, build...).',
  schema: { type: 'object', properties: { contains: { type: 'string' }, path: { type: 'string' }, glob: { type: 'string' }, limit: { type: 'number' } } },
  async run(a, ctx) {
    const { files } = listFiles(ctx, a.path);
    const q = typeof a.contains === 'string' ? a.contains : '';
    const g = typeof a.glob === 'string' && a.glob ? globRe(a.glob) : undefined;
    const hit = files.filter((f) => f.includes(q) && (!g || g.test(f)));
    const limit = Math.max(1, Number(a.limit ?? 500));
    const shown = hit.slice(0, limit);
    return { text: shown.length ? `${shown.join('\n')}${hit.length > limit ? `\n[${hit.length - limit} more not shown; narrow with path, glob or contains]` : ''}` : '(no files)' };
  },
};

export const grepTool: Tool = {
  name: 'grep',
  readOnly: true,
  description: 'Search file contents with a JavaScript regular expression. Returns path:line:text. Optional: path (folder), glob (e.g. "*.ts"), context (lines around each match), max_results (default 100), files_only (just file names), ignore_case.',
  schema: { type: 'object', properties: { pattern: { type: 'string' }, path: { type: 'string' }, glob: { type: 'string' }, context: { type: 'number' }, max_results: { type: 'number' }, files_only: { type: 'boolean' }, ignore_case: { type: 'boolean' } }, required: ['pattern'] },
  async run(a, ctx) {
    const re = new RegExp(str(a, 'pattern'), a.ignore_case === true ? 'i' : '');
    const { files } = listFiles(ctx, a.path);
    const g = typeof a.glob === 'string' && a.glob ? globRe(a.glob) : undefined;
    const ctxN = Math.min(10, Math.max(0, Number(a.context ?? 0)));
    const max = Math.max(1, Number(a.max_results ?? 100));
    const out: string[] = [];
    let matches = 0;
    let more = 0;
    for (const f of files) {
      if (g && !g.test(f)) continue;
      let body: string;
      try {
        body = fs.readFileSync(path.join(ctx.root, f), 'utf8');
      } catch {
        continue;
      }
      if (body.includes('\0')) continue;
      const lines = body.split('\n');
      let fileHit = false;
      for (let i = 0; i < lines.length; i++) {
        if (!re.test(lines[i]!)) continue;
        if (matches >= max) {
          more++;
          continue;
        }
        matches++;
        if (a.files_only === true) {
          if (!fileHit) out.push(f);
          fileHit = true;
          break;
        }
        for (let k = Math.max(0, i - ctxN); k <= Math.min(lines.length - 1, i + ctxN); k++) out.push(`${f}${k === i ? ':' : '-'}${k + 1}${k === i ? ':' : '-'}${clip(lines[k]!)}`);
        if (ctxN) out.push('--');
      }
    }
    if (!out.length) return { text: '(no matches)' };
    return { text: `${out.join('\n')}${more ? `\n[${more} more matches not shown; narrow with path, glob or a tighter pattern]` : ''}` };
  },
};

/** Working notes the loop keeps across compaction (stage 0: stored in memory only). */
export function noteTool(store: string[]): Tool {
  return {
    name: 'note',
    description: 'Save a short note to yourself (a decision, a finding, what is left). Notes survive context compaction.',
    schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    async run(a) {
      store.push(str(a, 'text'));
      return { text: `noted (${store.length})` };
    },
  };
}

export { makeShellTools } from './shell.js';

/** The model's own plan for a long task: it rewrites the whole list each time. Survives compaction and resume. */
export function todoTool(plan: PlanItem[]): Tool {
  return {
    name: 'todo',
    description: 'Write or update your plan for a multi-step task. Pass the full list each time: items:[{text, status:"todo"|"doing"|"done"}]. Keep one item "doing". Use it for tasks with more than a few steps; skip it for small ones.',
    schema: { type: 'object', properties: { items: { type: 'array', items: { type: 'object', properties: { text: { type: 'string' }, status: { type: 'string' } }, required: ['text'] } } }, required: ['items'] },
    async run(a) {
      const next = parsePlan(a.items);
      if (!next) return { text: 'items must be a list of {text, status} objects', isError: true };
      plan.splice(0, plan.length, ...next);
      return { text: renderPlan(plan).join('\n') || '(empty plan)' };
    },
  };
}

export const defaultTools = (notes: string[] = [], o: { guardInstalls?: boolean; plan?: PlanItem[]; sandbox?: Sandbox } = {}): Tool[] => [readTool, writeTool, replaceTool, editTool, findTool, grepTool, ...makeShellTools(o.guardInstalls === true, o.sandbox), noteTool(notes), todoTool(o.plan ?? [])];
