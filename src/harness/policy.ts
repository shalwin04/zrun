import fs from 'node:fs';
import path from 'node:path';

/**
 * The harness policy: what the developer (and the team, via a committed file) requires of every agent.
 * Enforced by hooks and the daemon, never just suggested in a prompt.
 *   .zrun/harness.json  checked in, shared: checks, protected paths, limits, command guard
 *   .zrun/task.json     local, per task: goal, allowed paths, done criteria, budgets
 */
export interface CheckSpec {
  name: string;
  run: string;
  /** turn = before an agent may finish a turn; commit = before `git commit`; both (default). */
  on?: 'turn' | 'commit' | 'both';
  timeoutSec?: number;
}

export interface TaskContract {
  goal: string;
  /** Agents may only edit paths matching these globs. Empty or missing = anywhere (except protected paths). */
  allowedPaths?: string[];
  /** Plain-language done criteria shown to the agent. */
  done?: string[];
  maxTurns?: number;
  maxMinutes?: number;
}

export interface HarnessPolicy {
  checks: CheckSpec[];
  /** How many times a failing check may send the agent back before the developer is told instead. */
  gateRetries: number;
  protectedPaths: string[];
  /** Where a tester may write test files. Anything else is refused for it. */
  testPaths: string[];
  /** Refuse destructive shell commands (force push, reset --hard, rm -rf of broad paths...). */
  guardDestructive: boolean;
  /** Extra command patterns (regular expressions) to refuse. */
  blockedCommands: string[];
  maxTurns?: number;
  maxMinutes?: number;
  /** Spend cap per builder session, helpers' work on its changes included (estimates from the transcripts). */
  maxUsd?: number;
  maxTokens?: number;
  /** Command that runs the tests (used to check the tester's new tests fail without the change). Defaults to the check named like "test". */
  testCommand?: string;
  task?: TaskContract;
}

export const DEFAULT_POLICY: HarnessPolicy = {
  checks: [],
  gateRetries: 2,
  protectedPaths: [],
  testPaths: ['test/**', 'tests/**', '__tests__/**', '**/__tests__/**', '**/*.test.*', '**/*.spec.*', '**/test_*.py', '**/*_test.py', '**/*_test.go'],
  guardDestructive: true,
  blockedCommands: [],
};

export const policyPath = (root: string) => path.join(root, '.zrun', 'harness.json');
export const taskPath = (root: string) => path.join(root, '.zrun', 'task.json');

function readJson(file: string): any {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.length > 0) : []);
const posInt = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : undefined);

export function sanitizePolicy(raw: any): HarnessPolicy {
  const p: HarnessPolicy = { ...DEFAULT_POLICY, checks: [], protectedPaths: [], blockedCommands: [], testPaths: [...DEFAULT_POLICY.testPaths] };
  if (!raw || typeof raw !== 'object') return p;
  if (Array.isArray(raw.checks)) {
    for (const c of raw.checks) {
      if (!c || typeof c.name !== 'string' || !c.name.trim() || typeof c.run !== 'string' || !c.run.trim()) continue;
      const on = c.on === 'turn' || c.on === 'commit' || c.on === 'both' ? c.on : 'both';
      p.checks.push({ name: c.name, run: c.run, on, timeoutSec: posInt(c.timeoutSec) ?? 120 });
    }
  }
  p.gateRetries = typeof raw.gateRetries === 'number' && raw.gateRetries >= 0 ? Math.min(10, Math.floor(raw.gateRetries)) : p.gateRetries;
  p.protectedPaths = strs(raw.protectedPaths);
  const tp = strs(raw.testPaths);
  if (tp.length) p.testPaths = tp;
  p.guardDestructive = raw.guardDestructive !== false;
  p.blockedCommands = strs(raw.blockedCommands);
  p.maxTurns = posInt(raw.maxTurns);
  p.maxMinutes = posInt(raw.maxMinutes);
  p.maxUsd = typeof raw.maxUsd === 'number' && raw.maxUsd > 0 ? raw.maxUsd : undefined;
  p.maxTokens = posInt(raw.maxTokens);
  p.testCommand = typeof raw.testCommand === 'string' && raw.testCommand.trim() ? raw.testCommand.trim() : undefined;
  return p;
}

export function sanitizeTask(raw: any): TaskContract | undefined {
  if (!raw || typeof raw.goal !== 'string' || !raw.goal.trim()) return undefined;
  return { goal: raw.goal.trim(), allowedPaths: strs(raw.allowedPaths), done: strs(raw.done), maxTurns: posInt(raw.maxTurns), maxMinutes: posInt(raw.maxMinutes) };
}

/** Project policy plus the current task contract. The task can only narrow what the policy allows. */
export function loadHarness(root: string): HarnessPolicy {
  const p = sanitizePolicy(readJson(policyPath(root)));
  const task = sanitizeTask(readJson(taskPath(root)));
  if (task) {
    p.task = task;
    p.maxTurns = Math.min(p.maxTurns ?? Infinity, task.maxTurns ?? Infinity);
    p.maxMinutes = Math.min(p.maxMinutes ?? Infinity, task.maxMinutes ?? Infinity);
    if (p.maxTurns === Infinity) p.maxTurns = undefined;
    if (p.maxMinutes === Infinity) p.maxMinutes = undefined;
  }
  return p;
}

/** Glob to regular expression: ** crosses folders, * and ? stay inside one. A trailing / means "everything under". */
export function globToRegExp(glob: string): RegExp {
  let g = glob.replace(/^\.\//, '');
  if (g.endsWith('/')) g += '**';
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i]!;
    if (c === '*') {
      if (g[i + 1] === '*') {
        i++;
        if (g[i + 1] === '/') {
          i++;
          re += '(?:.*/)?';
        } else re += '.*';
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

export const matchesAny = (globs: string[], rel: string) => globs.some((g) => globToRegExp(g).test(rel));

export interface Verdict {
  allow: boolean;
  reason?: string;
}

/** May an agent edit this project-relative path under the policy and task contract? */
export function checkPath(policy: HarnessPolicy, rel: string): Verdict {
  if (matchesAny(policy.protectedPaths, rel)) {
    return { allow: false, reason: `${rel} is a protected path in .zrun/harness.json. Do not change it; tell the developer what change you need and why.` };
  }
  const allowed = policy.task?.allowedPaths ?? [];
  if (allowed.length && !matchesAny(allowed, rel)) {
    return { allow: false, reason: `${rel} is outside this task's allowed paths (${allowed.join(', ')}). Stay in scope, or ask the developer to widen it with "zrun task --allow".` };
  }
  return { allow: true };
}

const DESTRUCTIVE: { re: RegExp; why: string }[] = [
  { re: /\bgit\s+push\b[^;&|\n]*(\s--force(?![-\w])|\s-f(\s|$)|\s\+\S)/, why: 'force-pushing can destroy other people\'s commits' },
  { re: /\bgit\s+reset\s+--hard\b/, why: 'reset --hard throws away uncommitted work' },
  { re: /\bgit\s+clean\b[^;&|\n]*\s-\w*f/, why: 'git clean -f deletes untracked files for good' },
  { re: /\bgit\s+(checkout|restore)\s+(--\s+)?(\S+\s+)?\.(\s|$)/, why: 'this discards every uncommitted change in the tree' },
  { re: /\brm\s+(-\w+\s+)*-\w*[rR]\w*\s+(-\w+\s+)*(\/|~|\$HOME|\*|\.)(\s|$)/, why: 'recursive delete of a broad path' },
  { re: /\bgit\s+branch\s+-D\b/, why: 'force-deleting a branch can lose commits' },
  { re: /\bsudo\b/, why: 'agents do not run commands as root' },
  { re: /\b(curl|wget)\b[^|;\n]*\|\s*(sudo\s+)?(ba|z|da)?sh\b/, why: 'piping a download into a shell runs unreviewed code' },
  { re: /\bchmod\s+(-\w+\s+)*-?\w*R\w*\s+0?777\b|\bchmod\s+(-R\s+)?0?777\s+\//, why: 'world-writable permissions on a broad path' },
  { re: /\b(mkfs|dd\s+[^;\n]*of=\/dev\/|>\s*\/dev\/(sd|nvme|disk))/, why: 'writing to a disk device' },
  { re: /\b(npm|pnpm|yarn)\s+publish\b|\bcargo\s+publish\b|\btwine\s+upload\b/, why: 'publishing a package is a release decision for the developer' },
  { re: /\b(terraform\s+(destroy|apply)|kubectl\s+delete|docker\s+system\s+prune|helm\s+uninstall)\b/, why: 'this changes or destroys infrastructure' },
  { re: /\b(drop|truncate)\s+(table|database|schema)\b/i, why: 'dropping data' },
  { re: /(\.ssh\/(id_|config)|\.aws\/credentials|\.netrc|\.npmrc|\.config\/gh\/hosts)/, why: 'this reads or sends credentials; agents must not touch them' },
];

/** May an agent run this shell command? */
export function checkCommand(policy: HarnessPolicy, command: string): Verdict {
  if (policy.guardDestructive) {
    for (const d of DESTRUCTIVE) {
      if (d.re.test(command)) return { allow: false, reason: `blocked by the harness: ${d.why}. If this is really needed, ask the developer to run it.` };
    }
  }
  for (const src of policy.blockedCommands) {
    try {
      if (new RegExp(src).test(command)) return { allow: false, reason: `blocked by the harness: this command matches a blocked pattern in .zrun/harness.json (${src}).` };
    } catch {
      /* ignore a bad pattern rather than break the agent */
    }
  }
  return { allow: true };
}

/** Is the session past its turn or time budget? */
export function checkBudget(policy: HarnessPolicy, turns: number, startedAt: number, now = Date.now(), spent?: { usd: number; tokens: number }): Verdict {
  if (spent && ((policy.maxUsd && spent.usd > policy.maxUsd) || (policy.maxTokens && spent.tokens > policy.maxTokens))) {
    return { allow: false, reason: `spend budget used up (about $${spent.usd.toFixed(2)} of ${policy.maxUsd ? '$' + policy.maxUsd : policy.maxTokens + ' tokens'}, helpers included). Stop editing, summarise where things stand with update_state, and let the developer decide whether to continue.` };
  }
  if (policy.maxTurns && turns > policy.maxTurns) {
    return { allow: false, reason: `turn budget used up (${policy.maxTurns} turns). Stop editing, summarise where things stand with update_state, and let the developer decide whether to continue.` };
  }
  if (policy.maxMinutes && now - startedAt > policy.maxMinutes * 60_000) {
    return { allow: false, reason: `time budget used up (${policy.maxMinutes} minutes). Stop editing, summarise where things stand with update_state, and let the developer decide whether to continue.` };
  }
  return { allow: true };
}

/** What the agent is told about its task contract, appended to the prompt context. */
export function renderContract(policy: HarnessPolicy): string[] {
  const t = policy.task;
  const lines: string[] = [];
  if (t) {
    lines.push(`zrun task contract: ${t.goal}`);
    if (t.allowedPaths?.length) lines.push(`- Edit only: ${t.allowedPaths.join(', ')}`);
    if (t.done?.length) lines.push(`- Done when: ${t.done.join('; ')}`);
  }
  if (policy.protectedPaths.length) lines.push(`- Never edit: ${policy.protectedPaths.join(', ')}`);
  const turn = policy.checks.filter((c) => c.on !== 'commit');
  if (turn.length) lines.push(`- Before you finish, these must pass (checked automatically): ${turn.map((c) => c.name).join(', ')}`);
  if (policy.maxTurns) lines.push(`- Budget: ${policy.maxTurns} turns`);
  return lines;
}
