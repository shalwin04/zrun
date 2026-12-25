import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import type { Tool, ToolContext } from '../core/types.js';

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
  description: 'Read a file. Each line is prefixed "N#hash|" so edits can name lines safely. Use start/end to read a range.',
  schema: { type: 'object', properties: { path: { type: 'string' }, start: { type: 'number' }, end: { type: 'number' } }, required: ['path'] },
  async run(a, ctx) {
    const lines = fs.readFileSync(safePath(ctx.root, a.path, ctx.allowOutside), 'utf8').split('\n');
    const s = Math.max(1, Number(a.start ?? 1));
    const e = Math.min(lines.length, Number(a.end ?? lines.length));
    if (s > e) return { text: `empty range: start ${s} is after end ${e} (file has ${lines.length} lines)`, isError: true };
    return { text: lines.slice(s - 1, e).map((l, i) => `${s + i}#${lineHash(l)}|${l}`).join('\n') };
  },
};

/**
 * Edit by line range with a hash check: the model names the lines it saw (with their hashes) and the edit applies only if the file
 * still has those exact lines. A stale or misremembered view fails loudly instead of corrupting the file.
 */
export const editTool: Tool = {
  name: 'edit',
  description: 'Replace lines start..end (1-based, inclusive) with new text. Pass the hashes of the first and last line as shown by read; the edit is refused if they no longer match. To insert, use start=end+1 with hash of the line before as startHash.',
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

export const findTool: Tool = {
  name: 'find',
  description: 'List files whose path contains the given substring (empty = all files). Skips build output and dependency directories (.git, node_modules, .next, dist, build...).',
  schema: { type: 'object', properties: { contains: { type: 'string' } } },
  async run(a, ctx) {
    const all: string[] = [];
    walk(ctx.root, all, ctx.root);
    const q = typeof a.contains === 'string' ? a.contains : '';
    return { text: all.filter((f) => f.includes(q)).sort().join('\n') || '(no files)' };
  },
};

export const grepTool: Tool = {
  name: 'grep',
  description: 'Search file contents with a JavaScript regular expression. Returns path:line:text.',
  schema: { type: 'object', properties: { pattern: { type: 'string' } }, required: ['pattern'] },
  async run(a, ctx) {
    const re = new RegExp(str(a, 'pattern'));
    const all: string[] = [];
    walk(ctx.root, all, ctx.root);
    const hits: string[] = [];
    for (const f of all.sort()) {
      let body: string;
      try {
        body = fs.readFileSync(path.join(ctx.root, f), 'utf8');
      } catch {
        continue;
      }
      if (body.includes('\0')) continue;
      body.split('\n').forEach((l, i) => {
        if (re.test(l)) hits.push(`${f}:${i + 1}:${l}`);
      });
    }
    return { text: hits.join('\n') || '(no matches)' };
  },
};

/** Commands that change the project's dependencies or leave the project: refused unless the run is inside a throwaway container. */
const INSTALL_RE = /(^|[;&|\s])(npm|pnpm|yarn|bun)\s+(install|i|add|remove|uninstall|update|upgrade)\b|\bpip3?\s+install\b|\bgem\s+install\b|\bbrew\s+(install|uninstall)\b|\bsudo\b/;

export function makeBashTool(guardInstalls: boolean): Tool {
  return {
    ...bashBase,
    async run(a, ctx) {
      const command = str(a, 'command');
      if (guardInstalls && INSTALL_RE.test(command))
        return { text: `refused: "${command.slice(0, 80)}" changes dependencies or needs elevated rights. Work with what is installed, or tell the user what to install.`, isError: true };
      return bashBase.run(a, ctx);
    },
  };
}

const bashBase: Tool = {
  name: 'bash',
  description: 'Run a shell command in the workspace. Output is combined stdout and stderr, with the exit code.',
  schema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
  async run(a, ctx: ToolContext) {
    const command = str(a, 'command');
    return new Promise((resolve) => {
      const p = spawn('bash', ['-c', command], { cwd: ctx.root, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', (d) => (out += d));
      ctx.signal?.addEventListener('abort', () => p.kill('SIGKILL'), { once: true });
      p.on('close', (code) => resolve({ text: `${out}\n[exit ${code}]`, isError: code !== 0 }));
      p.on('error', (e) => resolve({ text: String(e), isError: true }));
    });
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

export const bashTool: Tool = makeBashTool(false);

export const defaultTools = (notes: string[] = [], o: { guardInstalls?: boolean } = {}): Tool[] => [readTool, editTool, findTool, grepTool, o.guardInstalls ? makeBashTool(true) : bashTool, noteTool(notes)];
