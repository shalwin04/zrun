import fs from 'node:fs';
import path from 'node:path';
import { dataDir, projectRoot } from './paths.js';

export type ReviewMode = 'off' | 'manual' | 'turn' | 'commit';

export interface ReviewConfig {
  mode: ReviewMode;
  /** "same" = fresh session of the builder's agent. "other" is reserved until Codex hooks are verified. */
  reviewer: 'same' | 'other';
  strictness: 'blockers' | 'warnings' | 'all';
  minLines: number;
  maxRounds: number;
  maxPerHour: number;
  commitGate: 'warn' | 'block';
  wake: 'paste' | 'next-prompt';
  pane: 'on-demand' | 'keep';
  risk: 'auto' | 'off';
  /** Model for the reviewer session (claude --model value: an alias such as sonnet or haiku, or a full name). Empty = Claude Code's default. */
  model: string;
}

export interface TesterConfig {
  /** off = no tester; auto = after the checks pass, a tester writes and runs new tests before review. */
  mode: 'off' | 'auto';
  /** How many times failing tests may send the builder back before the developer decides. */
  maxRounds: number;
  /** Model for the tester session, as review.model. */
  model: string;
}

export interface HelpersConfig {
  /** on = reviewer and tester sessions load only zrun's own MCP server (not your other MCP servers), which shrinks the prompt every call re-sends. off = they load everything you have configured. */
  lean: 'on' | 'off';
  /** lean = reviewer and tester load a small set of built-in tools (the reviewer: Read, Grep, Glob, Bash; the tester also Edit and Write) instead of every built-in tool, which shortens the prompt each call re-sends. default = Claude Code's full set. */
  tools: 'default' | 'lean';
}

export interface NotifyConfig {
  /** off = never; attention = when something needs you (waiting, gate gave up, round limit, usage limit); all = also when a change passes every stage. */
  mode: 'off' | 'attention' | 'all';
}

export interface WorkspaceConfig {
  /** auto = builders started together, or joining a shared tree, get their own workspace; always = every builder; never = shared tree with claims only. */
  mode: 'auto' | 'always' | 'never';
  /** auto = a workspace whose change passed its gates is merged into the base branch by itself (simple changes only); suggest = the board says it is ready; manual = only "zrun integrate". */
  integrate: 'auto' | 'suggest' | 'manual';
  /** With 2+ workspaces running, review every turn and hold commits (autonomy "gated") unless you chose something stronger. auto = on. */
  gate: 'auto' | 'off';
  /** auto = when a builder starts a turn in a clean workspace, what the base branch gained since is merged in first (and the agent is told). */
  sync: 'auto' | 'off';
  /** A change bigger than this (files or changed lines), or touching files the base also changed, is left for a human. */
  maxFiles: number;
  maxLines: number;
}

export interface Config {
  review: ReviewConfig;
  tester: TesterConfig;
  helpers: HelpersConfig;
  notify: NotifyConfig;
  workspace: WorkspaceConfig;
}

export const DEFAULT_CONFIG: Config = {
  review: {
    mode: 'manual',
    reviewer: 'same',
    strictness: 'blockers',
    minLines: 10,
    maxRounds: 2,
    maxPerHour: 6,
    commitGate: 'warn',
    wake: 'paste',
    pane: 'on-demand',
    risk: 'auto',
    model: '',
  },
  tester: { mode: 'off', maxRounds: 2, model: '' },
  helpers: { lean: 'on', tools: 'default' },
  notify: { mode: 'attention' },
  workspace: { mode: 'auto', integrate: 'auto', gate: 'auto', sync: 'auto', maxFiles: 12, maxLines: 400 },
};

const ENUMS: Record<string, readonly string[]> = {
  'review.mode': ['off', 'manual', 'turn', 'commit'],
  'review.reviewer': ['same', 'other'],
  'review.strictness': ['blockers', 'warnings', 'all'],
  'review.commitGate': ['warn', 'block'],
  'review.wake': ['paste', 'next-prompt'],
  'review.pane': ['on-demand', 'keep'],
  'review.risk': ['auto', 'off'],
  'tester.mode': ['off', 'auto'],
  'helpers.lean': ['on', 'off'],
  'helpers.tools': ['default', 'lean'],
  'notify.mode': ['off', 'attention', 'all'],
  'workspace.mode': ['auto', 'always', 'never'],
  'workspace.integrate': ['auto', 'suggest', 'manual'],
  'workspace.gate': ['auto', 'off'],
  'workspace.sync': ['auto', 'off'],
};
const NUMBERS: Record<string, [number, number]> = {
  'review.minLines': [0, 10_000],
  'review.maxRounds': [1, 10],
  'review.maxPerHour': [1, 1000],
  'tester.maxRounds': [1, 5],
  'workspace.maxFiles': [1, 1000],
  'workspace.maxLines': [1, 100000],
};

/** Free-text settings: a model name or alias passed to the agent's --model flag. Empty clears it. */
const STRINGS: Record<string, RegExp> = {
  'review.model': /^[A-Za-z0-9._:\-\[\]]{0,64}$/,
  'tester.model': /^[A-Za-z0-9._:\-\[\]]{0,64}$/,
};

export function configKeys(): string[] {
  return [...Object.keys(ENUMS), ...Object.keys(NUMBERS), ...Object.keys(STRINGS)];
}

export function globalConfigPath(): string {
  return path.join(dataDir(), 'config.json');
}

export function projectConfigPath(cwd: string): string {
  return path.join(projectRoot(cwd), '.zrun', 'config.json');
}

function readJson(p: string): any {
  try {
    const v = JSON.parse(fs.readFileSync(p, 'utf8'));
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

/** Keep only valid known keys; a bad value in a file is ignored, never fatal. */
export function sanitize(raw: any): Partial<Config> {
  const out: Record<string, any> = {};
  for (const section of ['review', 'tester', 'helpers', 'notify', 'workspace']) {
    const r = raw?.[section];
    if (!r || typeof r !== 'object') continue;
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(r)) {
      const key = `${section}.${k}`;
      if (ENUMS[key]?.includes(v as string)) clean[k] = v;
      else if (NUMBERS[key] && typeof v === 'number' && v >= NUMBERS[key][0] && v <= NUMBERS[key][1]) clean[k] = v;
      else if (STRINGS[key] && typeof v === 'string' && STRINGS[key].test(v)) clean[k] = v;
    }
    out[section] = clean;
  }
  return out as Partial<Config>;
}

function merge(base: Config, over: Partial<Config>): Config {
  return { review: { ...base.review, ...(over.review ?? {}) }, tester: { ...base.tester, ...(over.tester ?? {}) }, helpers: { ...base.helpers, ...(over.helpers ?? {}) }, notify: { ...base.notify, ...(over.notify ?? {}) }, workspace: { ...base.workspace, ...(over.workspace ?? {}) } };
}

/** Env overrides: ZRUN_REVIEW=off|manual|turn|commit */
function envOverride(env: NodeJS.ProcessEnv): Partial<Config> {
  return sanitize({ review: { mode: env.ZRUN_REVIEW } });
}

/** Precedence: env, project file, global file, defaults. (CLI flags are applied by callers.) */
export function loadConfig(cwd: string, env: NodeJS.ProcessEnv = process.env): Config {
  let c = merge(DEFAULT_CONFIG, sanitize(readJson(globalConfigPath())));
  c = merge(c, sanitize(readJson(projectConfigPath(cwd))));
  return merge(c, envOverride(env));
}

export function hasGlobalConfig(): boolean {
  return fs.existsSync(globalConfigPath());
}

export function parseValue(key: string, raw: string): string | number {
  if (ENUMS[key]) {
    if (!ENUMS[key].includes(raw)) throw new Error(`${key} must be one of: ${ENUMS[key].join(', ')}`);
    return raw;
  }
  if (NUMBERS[key]) {
    const n = Number(raw);
    const [lo, hi] = NUMBERS[key];
    if (!Number.isInteger(n) || n < lo || n > hi) throw new Error(`${key} must be a whole number from ${lo} to ${hi}`);
    return n;
  }
  if (STRINGS[key]) {
    if (!STRINGS[key].test(raw)) throw new Error(`${key} must be a model name or alias (letters, digits and . _ : - [ ]), or empty for the default`);
    return raw;
  }
  throw new Error(`unknown setting "${key}". Known: ${configKeys().join(', ')}`);
}

/** Write one setting to the global file, or to the project file with scope "project". */
export function setConfig(key: string, raw: string, scope: 'global' | 'project', cwd: string): void {
  const value = parseValue(key, raw);
  const file = scope === 'project' ? projectConfigPath(cwd) : globalConfigPath();
  const cur = readJson(file);
  const [section, name] = key.split('.') as [string, string];
  cur[section] = { ...(cur[section] ?? {}), [name]: value };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(cur, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

export function getConfigValue(c: Config, key: string): unknown {
  const [section, name] = key.split('.') as [string, string];
  return (c as any)[section]?.[name];
}
