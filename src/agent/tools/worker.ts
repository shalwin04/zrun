import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { inScope, parseScope, resolveScope, scopesOverlap } from '../../core/scope.js';
import { linkDependencies } from '../../workspace/workspace.js';
import { runLoop } from '../core/loop.js';
import type { AgentEvent, EventSink } from '../core/log.js';
import { chainHooks, type Hooks } from '../core/permissions.js';
import { zeroUsage, type Provider, type Tool } from '../core/types.js';
import { editTool, findTool, grepTool, makeShellTools, readTool, replaceTool, writeTool } from './index.js';
import type { Sandbox } from '../sandbox/index.js';

export const WORKER_SYSTEM = `You are a worker for a coding agent. You were given one task and a scope: the files and folders you may change. You work in a copy of the project (a git worktree) that nobody else touches.
- Change only files inside your scope. An edit outside it is refused, and a change outside it by any other means (a shell command) stops your work from being merged.
- Read what you need, make the change, and check it with the project's own commands when there are any.
- Be efficient: batch independent lookups in one response, and do not wander into other parts of the project.
Finish with a short report (under 200 words): what you changed, which files, and anything the parent needs to know. If you could not finish, say exactly what is missing.`;

export interface WorkerOptions {
  provider: Provider;
  /** The project the parent works in (any directory inside a git repository). */
  root: string;
  sandbox?: Sandbox;
  hooks?: Hooks;
  ask?: (q: { kind: string; reason: string; summary: string }) => Promise<boolean>;
  signal?: AbortSignal;
  log?: EventSink;
  allowOutside?: boolean;
  /** Most model calls one worker may make. */
  maxCalls?: number;
  /** Most workers at the same time. */
  maxWorkers?: number;
  /** The contract: given the worker's directory, the gate that must pass before its work is merged. */
  gate?: (dir: string) => () => Promise<string | null>;
  extraTools?: Tool[];
}

const git = (cwd: string, args: string[]) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  return { ok: r.status === 0, out: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim() };
};

let counter = 0;
/** Scopes of the workers running right now, per repository. */
const active = new Map<string, Map<string, string[]>>();
/** Merges into one checkout happen one at a time. */
const lanes = new Map<string, Promise<unknown>>();
const inLane = <T>(repo: string, f: () => Promise<T>): Promise<T> => {
  const next = (lanes.get(repo) ?? Promise.resolve()).then(f, f);
  lanes.set(repo, next.catch(() => undefined));
  return next;
};

const MAX_REPORT = 2500;

/** Questions from parallel workers reach the user one at a time. */
const serial = (ask: WorkerOptions['ask']): WorkerOptions['ask'] => {
  if (!ask) return ask;
  let tail: Promise<unknown> = Promise.resolve();
  return (q) => {
    const r = tail.then(() => ask(q));
    tail = r.catch(() => undefined);
    return r;
  };
};

/**
 * Hand a piece of the task to a worker that may edit. It gets its own git worktree (a branch of its own, from the last commit)
 * and a scope, runs its own conversation, and when its contract passes and it stayed inside its scope its commit is merged into
 * the checkout the parent works in. Anything else leaves the branch for you to look at. Workers do not start workers.
 */
export function workerTool(o: WorkerOptions): Tool {
  const limit = o.maxCalls ?? 40;
  const maxWorkers = o.maxWorkers ?? 3;
  const ask = serial(o.ask);
  return {
    name: 'worker',
    parallel: true,
    selfTimed: true,
    description:
      'Give a self-contained piece of the task to a worker that edits files in a separate copy of the project and reports back; its work is merged here if it passes the checks and stays inside its scope. Use it to do independent parts at the same time (several worker calls in one response run in parallel, with scopes that do not overlap). It sees the last commit, not your uncommitted changes. Give it a precise task and a scope: the files or folders it may change.',
    schema: {
      type: 'object',
      properties: {
        task: { type: 'string' },
        scope: { type: 'array', items: { type: 'string' }, description: 'files or folders (ending in /) the worker may change' },
        max_calls: { type: 'number' },
      },
      required: ['task', 'scope'],
    },
    async run(a, ctx) {
      const task = typeof a.task === 'string' ? a.task.trim() : '';
      const rawScope = Array.isArray(a.scope) ? a.scope.filter((x): x is string => typeof x === 'string') : typeof a.scope === 'string' ? [a.scope] : [];
      if (!task) return { text: 'task is required', isError: true };
      const top = git(o.root, ['rev-parse', '--show-toplevel']);
      if (!top.ok) return { text: 'workers need a git repository: this directory is not in one', isError: true };
      const repo = fs.realpathSync(top.out);
      if (!git(repo, ['rev-parse', '--verify', '-q', 'HEAD']).ok) return { text: 'workers need at least one commit to start from', isError: true };
      const scope = resolveScope(repo, parseScope(rawScope));
      if (!scope.length) return { text: 'scope is required: the files or folders this worker may change', isError: true };
      const running = active.get(repo) ?? new Map<string, string[]>();
      active.set(repo, running);
      if (running.size >= maxWorkers) return { text: `${running.size} workers are already running (the most at once is ${maxWorkers}); do this part yourself or wait`, isError: true };
      for (const [other, theirs] of running) {
        const clash = scopesOverlap(scope, theirs);
        if (clash.length) return { text: `scope overlaps worker ${other} (${clash[0]![1]}): give workers scopes that do not overlap, or do the second part after the first finishes`, isError: true };
      }

      const id = `w${++counter}`;
      const branch = `zrun/worker-${id}-${Date.now().toString(36).slice(-4)}`;
      const dir = path.join(`${repo}-workers`, branch.slice('zrun/'.length));
      fs.mkdirSync(path.dirname(dir), { recursive: true });
      const add = git(repo, ['worktree', 'add', '-q', '-b', branch, dir, 'HEAD']);
      if (!add.ok) return { text: `could not create the worker's copy of the project: ${add.out}`, isError: true };
      running.set(id, scope);
      const sink: EventSink | undefined = o.log && ((event: AgentEvent) => o.log!({ kind: 'sub', n: 0, agent: id, event }));
      try {
        linkDependencies(repo, dir);
        const scopeHooks: Hooks = {
          async beforeTool(c) {
            if (['write', 'replace', 'edit'].includes(c.name) && typeof c.args.path === 'string') {
              const rel = path.relative(dir, path.resolve(dir, c.args.path)).split(path.sep).join('/');
              if (!inScope(scope, rel)) return { action: 'deny', reason: `${rel} is outside your scope (${scope.join(', ')}). Keep to it, and say in your report what else is needed` };
            }
            return { action: 'allow' };
          },
        };
        const tools = [readTool, writeTool, replaceTool, editTool, findTool, grepTool, ...makeShellTools(true, o.sandbox), ...(o.extraTools ?? [])];
        const r = await runLoop({
          provider: o.provider,
          tools,
          system: `${WORKER_SYSTEM}\n\nYour scope: ${scope.join(', ')}`,
          task,
          root: dir,
          allowOutside: o.allowOutside,
          budget: { maxCalls: Math.min(limit, Math.max(1, Number(a.max_calls ?? limit))), maxMs: ctx.deadline ? Math.max(1000, ctx.deadline - Date.now()) : undefined },
          hooks: chainHooks(scopeHooks, o.hooks),
          ask,
          gate: o.gate?.(dir),
          signal: o.signal ?? ctx.signal,
          log: sink,
          similarRetries: false,
        });
        const usage = r.usage ?? zeroUsage();
        const report = ([...r.messages].reverse().find((m) => m.role === 'assistant' && m.text)?.text ?? '').trim().slice(0, MAX_REPORT);
        const note = `[worker ${id}: ${r.calls} calls, ${r.ending}${r.reason ? ` (${r.reason})` : ''}]`;
        const keep = (why: string) => ({ text: `${why}\nThe worker's branch ${branch} is kept at ${dir} for you to look at.\n${report ? `${report}\n` : ''}${note}`, isError: true, usage, calls: r.calls });

        if (r.ending !== 'passed' && r.ending !== 'done') return keep(`Not merged: the worker did not finish (${r.ending}${r.reason ? `: ${r.reason}` : ''}).`);

        // what it changed, by any means; anything outside the scope stops the merge
        git(dir, ['add', '-A']);
        const changed = git(dir, ['diff', '--cached', '--name-only']).out.split('\n').filter(Boolean);
        if (!changed.length) {
          cleanup(repo, dir, branch);
          return { text: `${report || 'The worker made no changes.'}\nNo files changed, nothing to merge.\n${note}`, usage, calls: r.calls };
        }
        const outside = changed.filter((f) => !inScope(scope, f));
        if (outside.length) return keep(`Not merged: the worker changed files outside its scope (${scope.join(', ')}): ${outside.slice(0, 8).join(', ')}.`);

        const hasIdentity = git(dir, ['config', 'user.email']).ok;
        const msg = `worker ${id}: ${task.split('\n')[0]!.slice(0, 80)}`;
        const commit = git(dir, [...(hasIdentity ? [] : ['-c', 'user.name=zrun', '-c', 'user.email=zrun@localhost']), 'commit', '-q', '-m', msg]);
        if (!commit.ok) return keep(`Not merged: could not commit the worker's changes: ${commit.out}`);

        const merged = await inLane(repo, async () => {
          const m = git(o.root, [...(hasIdentity ? [] : ['-c', 'user.name=zrun', '-c', 'user.email=zrun@localhost']), 'merge', '--no-ff', '-m', msg, branch]);
          if (!m.ok) git(o.root, ['merge', '--abort']);
          return m;
        });
        if (!merged.ok) return keep(`Not merged: ${/conflict/i.test(merged.out) ? 'the merge conflicts with changes in your tree' : 'git refused the merge'}.\n${merged.out.slice(0, 600)}`);
        cleanup(repo, dir, branch);
        return { text: `Merged into your tree: ${changed.join(', ')}.\n${report}\n${note}`, usage, calls: r.calls };
      } finally {
        running.delete(id);
      }
    },
  };
}

function cleanup(repo: string, dir: string, branch: string): void {
  git(repo, ['worktree', 'remove', '--force', dir]);
  git(repo, ['branch', '-D', branch]);
}
