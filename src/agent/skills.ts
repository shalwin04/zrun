import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Tool } from './core/types.js';

export interface Skill {
  name: string;
  description: string;
  /** Absolute path of the folder holding SKILL.md. */
  dir: string;
  /** Where it came from, for display. */
  source: string;
}

/** A SKILL.md starts with a small front-matter block (name, description). Handles plain, quoted, and `>` / `|` block values. */
export function parseSkillFile(text: string): { name?: string; description?: string; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) return { body: text };
  const fm: Record<string, string> = {};
  const lines = m[1]!.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z_-]+):\s*(.*)$/.exec(lines[i]!);
    if (!kv) continue;
    let v = kv[2]!.trim();
    if (/^[>|][+-]?$/.test(v)) {
      const parts: string[] = [];
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1]!)) parts.push(lines[++i]!.trim());
      v = parts.join(' ');
    } else v = v.replace(/^(['"])(.*)\1$/, '$2');
    fm[kv[1]!.toLowerCase()] = v;
  }
  return { name: fm.name, description: fm.description, body: m[2]! };
}

/** Skill folders searched, nearest first: project, then home. `.claude/skills` is read too so existing skills work. */
export function skillRoots(root: string, home = os.homedir()): Array<{ dir: string; source: string }> {
  return [
    { dir: path.join(root, '.zrun', 'skills'), source: 'project' },
    { dir: path.join(root, '.claude', 'skills'), source: 'project (.claude)' },
    { dir: path.join(home, '.zrun', 'skills'), source: 'user' },
    { dir: path.join(home, '.claude', 'skills'), source: 'user (.claude)' },
  ];
}

export function discoverSkills(roots: Array<{ dir: string; source: string }>): Skill[] {
  const found = new Map<string, Skill>();
  for (const r of roots) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(r.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!e.isDirectory() && !e.isSymbolicLink()) continue;
      const dir = path.join(r.dir, e.name);
      let text: string;
      try {
        text = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8');
      } catch {
        continue;
      }
      const f = parseSkillFile(text);
      const name = (f.name || e.name).trim();
      if (!f.description || found.has(name)) continue; // nearer roots win; a skill with no description cannot be matched to a task
      found.set(name, { name, description: f.description.trim(), dir, source: r.source });
    }
  }
  return [...found.values()];
}

const MAX_SKILLS = 30;

/** The short list that goes into the system prompt: names and one-line descriptions only. Bodies are loaded on demand. */
export function skillsPrompt(skills: Skill[]): string {
  if (!skills.length) return '';
  const shown = skills.slice(0, MAX_SKILLS);
  const lines = shown.map((s) => `- ${s.name}: ${s.description.replace(/\s+/g, ' ').slice(0, 200)}`);
  return `Skills are available: short guides for particular kinds of work. When the task matches one, load it with the skill tool before starting, and follow it.\n${lines.join('\n')}${skills.length > shown.length ? `\n(${skills.length - shown.length} more not listed)` : ''}`;
}

const MAX_BODY = 20_000;

export function skillTool(skills: Skill[]): Tool {
  const by = new Map(skills.map((s) => [s.name, s]));
  return {
    name: 'skill',
    readOnly: true,
    description: 'Load a skill by name: returns its instructions and the files bundled with it. Pass file to read one of those files.',
    schema: { type: 'object', properties: { name: { type: 'string' }, file: { type: 'string' } }, required: ['name'] },
    async run(a) {
      const s = by.get(String(a.name ?? ''));
      if (!s) return { text: `no skill "${String(a.name)}". Available: ${[...by.keys()].join(', ') || 'none'}`, isError: true };
      if (typeof a.file === 'string' && a.file) {
        const abs = path.resolve(s.dir, a.file);
        let real: string;
        try {
          real = fs.realpathSync(abs);
        } catch {
          return { text: `no file "${a.file}" in skill ${s.name}`, isError: true };
        }
        const base = fs.realpathSync(s.dir);
        if (real !== base && !real.startsWith(base + path.sep)) return { text: 'that file is outside the skill folder', isError: true };
        const t = fs.readFileSync(real, 'utf8');
        return { text: t.length > MAX_BODY ? `${t.slice(0, MAX_BODY)}\n[cut: ${t.length} chars]` : t };
      }
      const body = parseSkillFile(fs.readFileSync(path.join(s.dir, 'SKILL.md'), 'utf8')).body.trim();
      const files = listFiles(s.dir).filter((f) => f !== 'SKILL.md');
      return { text: `${body.length > MAX_BODY ? `${body.slice(0, MAX_BODY)}\n[cut: ${body.length} chars]` : body}${files.length ? `\n\nBundled files (read with skill {name:"${s.name}", file:"<path>"}; scripts can be run with bash from ${s.dir}):\n${files.slice(0, 40).join('\n')}` : ''}` };
    },
  };
}

function listFiles(dir: string, rel = '', depth = 0): string[] {
  if (depth > 3) return [];
  const out: string[] = [];
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const r = path.join(rel, e.name);
    if (e.isDirectory()) out.push(...listFiles(dir, r, depth + 1));
    else out.push(r);
  }
  return out.sort();
}
