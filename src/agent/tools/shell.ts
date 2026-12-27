import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Sandbox } from '../sandbox/index.js';
import type { Tool, ToolContext, ToolResult } from '../core/types.js';

const DEFAULT_TIMEOUT_S = 120;
const MAX_TIMEOUT_S = 1800;
const MAX_JOBS = 8;
/** Characters of a command's output kept at each end while it runs (a runaway command cannot fill memory). */
const KEEP = 1_000_000;
const JOB_TAIL = 4000;

/** Commands that change the project's dependencies or leave the project: refused unless the run is inside a throwaway container. */
export const INSTALL_RE = /(^|[;&|\s])(npm|pnpm|yarn|bun)\s+(install|i|add|remove|uninstall|update|upgrade)\b|\bpip3?\s+install\b|\bgem\s+install\b|\bbrew\s+(install|uninstall)\b|\bsudo\b/;

const str = (a: Record<string, unknown>, k: string): string => {
  const v = a[k];
  if (typeof v !== 'string' || !v) throw new Error(`${k} is required`);
  return v;
};

const num = (a: Record<string, unknown>, k: string, fallback: number, max: number): number => {
  const v = a[k];
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.min(v, max) : fallback;
};

class Collector {
  private head = '';
  private tail = '';
  private dropped = 0;
  push(s: string): void {
    if (this.head.length < KEEP) {
      const room = KEEP - this.head.length;
      this.head += s.slice(0, room);
      s = s.slice(room);
    }
    if (s) {
      this.tail += s;
      if (this.tail.length > KEEP) {
        this.dropped += this.tail.length - KEEP;
        this.tail = this.tail.slice(-KEEP);
      }
    }
  }
  text(): string {
    return this.dropped ? `${this.head}\n[... ${this.dropped} characters not kept ...]\n${this.tail}` : this.head + this.tail;
  }
}

/** Signal the whole process group: the shell and everything it started. */
function killGroup(p: ChildProcess, sig: NodeJS.Signals): void {
  if (!p.pid) return;
  try {
    process.kill(-p.pid, sig);
  } catch {
    try {
      p.kill(sig);
    } catch {
      // already gone
    }
  }
}

/** Every command we started that is still alive. Children run in their own process group, so a terminal Ctrl-C never reaches them: we clean up ourselves. */
const live = new Set<ChildProcess>();
let exitHook = false;

function track(p: ChildProcess): void {
  live.add(p);
  p.once('exit', () => live.delete(p));
  if (!exitHook) {
    exitHook = true;
    process.on('exit', () => killAllChildren());
  }
}

/** Kill every command still running (used on force-quit and at process exit). */
export function killAllChildren(): void {
  for (const p of live) killGroup(p, 'SIGKILL');
  live.clear();
}

/** Stop a process group politely, then for certain. */
function stopGroup(p: ChildProcess): void {
  killGroup(p, 'SIGTERM');
  setTimeout(() => killGroup(p, 'SIGKILL'), 2000).unref();
}

/** What to spawn for a command: plain bash, or the sandbox's wrapper around it. */
function plan(command: string, ctx: ToolContext, sandbox?: Sandbox): { file: string; args: string[]; env: NodeJS.ProcessEnv } {
  if (!sandbox) return { file: 'bash', args: ['-c', command], env: process.env };
  const w = sandbox.wrap(command, ctx.root, ctx.grant);
  return { file: w.file, args: w.args, env: { ...process.env, ...w.env } };
}

function runForeground(command: string, ctx: ToolContext, timeoutS: number, sandbox?: Sandbox): Promise<ToolResult> {
  return new Promise((resolve) => {
    const w = plan(command, ctx, sandbox);
    const p = spawn(w.file, w.args, { cwd: ctx.root, env: w.env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    track(p);
    const out = new Collector();
    let timedOut = false;
    let done = false;
    let limit = timeoutS * 1000;
    if (ctx.deadline) limit = Math.min(limit, Math.max(1000, ctx.deadline - Date.now()));
    const timer = setTimeout(() => {
      timedOut = true;
      stopGroup(p);
    }, limit);
    const onAbort = () => killGroup(p, 'SIGKILL');
    ctx.signal?.addEventListener('abort', onAbort, { once: true });
    const finish = (code: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      ctx.signal?.removeEventListener('abort', onAbort);
      p.stdout?.destroy();
      p.stderr?.destroy();
      if (timedOut) {
        const s = Math.round(limit / 1000);
        resolve({
          text: `${out.text()}\n[timed out after ${s}s and was stopped. For long work, run it with background:true and check it with the job tool, or pass a larger timeout_seconds (max ${MAX_TIMEOUT_S}).]`,
          isError: true,
        });
      } else resolve({ text: `${out.text()}\n[exit ${code}]`, isError: code !== 0 });
    };
    p.stdout?.on('data', (d) => out.push(String(d)));
    p.stderr?.on('data', (d) => out.push(String(d)));
    // 'close' waits for every holder of the pipes, so a command that starts a background process would hang us: use 'exit' and a short drain.
    p.once('exit', (code) => setTimeout(() => finish(code), 100).unref());
    p.once('close', (code) => finish(code));
    p.once('error', (e) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ text: String(e), isError: true });
    });
  });
}

interface Job {
  id: string;
  command: string;
  child: ChildProcess;
  file: string;
  started: number;
  ended?: number;
  code?: number | null;
}

const fmtSecs = (ms: number): string => `${Math.round(ms / 1000)}s`;

function tailOf(file: string, n: number): string {
  try {
    const size = fs.statSync(file).size;
    const fd = fs.openSync(file, 'r');
    try {
      const len = Math.min(size, n);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      return (size > n ? `[... earlier output not shown ...]\n` : '') + buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

const bashSpec = {
  name: 'bash',
  description:
    `Run a shell command in the workspace. Output is combined stdout and stderr, with the exit code. A command is stopped after timeout_seconds (default ${DEFAULT_TIMEOUT_S}, max ${MAX_TIMEOUT_S}). ` +
    'For anything that may take longer (installs, builds, big test suites) pass a larger timeout_seconds, or pass background:true to start it and return at once, then check on it with the job tool instead of polling with sleep.',
  schema: {
    type: 'object',
    properties: {
      command: { type: 'string' },
      timeout_seconds: { type: 'number', description: `Stop the command after this many seconds (default ${DEFAULT_TIMEOUT_S}, max ${MAX_TIMEOUT_S}).` },
      background: { type: 'boolean', description: 'Start the command and return a job id immediately.' },
    },
    required: ['command'],
  },
};

const jobSpec = {
  name: 'job',
  description:
    'Check on a command started with bash background:true. With an id: shows whether it is running or how it exited, plus the end of its output; wait_seconds waits for it to finish (up to that long) before answering; kill:true stops it. Without an id: lists the jobs.',
  schema: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      wait_seconds: { type: 'number', description: 'Wait up to this many seconds for the job to finish.' },
      kill: { type: 'boolean' },
    },
  },
};

/** The bash tool and its companion job tool share one registry of background jobs. */
export function makeShellTools(guardInstalls: boolean, sandbox?: Sandbox): Tool[] {
  const jobs = new Map<string, Job>();
  let dir: string | undefined;
  let counter = 0;

  const running = (j: Job) => j.ended === undefined;

  const startJob = (command: string, ctx: ToolContext): ToolResult => {
    if ([...jobs.values()].filter(running).length >= MAX_JOBS) return { text: `refused: ${MAX_JOBS} background jobs are already running. Stop one with job {id, kill:true}.`, isError: true };
    dir ??= fs.mkdtempSync(path.join(os.tmpdir(), 'zrun-jobs-'));
    const id = `j${++counter}`;
    const file = path.join(dir, `${id}.log`);
    const fd = fs.openSync(file, 'a');
    const w = plan(command, ctx, sandbox);
    const child = spawn(w.file, w.args, { cwd: ctx.root, env: w.env, stdio: ['ignore', fd, fd], detached: true });
    track(child);
    fs.closeSync(fd);
    child.unref();
    const job: Job = { id, command, child, file, started: Date.now() };
    child.once('exit', (code) => {
      job.ended = Date.now();
      job.code = code;
    });
    child.once('error', () => {
      job.ended = Date.now();
      job.code = -1;
    });
    jobs.set(id, job);
    return { text: `started job ${id}. Check it with job {id:"${id}", wait_seconds:30}.` };
  };

  const describe = (j: Job): string =>
    running(j) ? `${j.id}: running for ${fmtSecs(Date.now() - j.started)} · ${j.command.slice(0, 100)}` : `${j.id}: exited ${j.code} after ${fmtSecs(j.ended! - j.started)} · ${j.command.slice(0, 100)}`;

  const bash: Tool = {
    ...bashSpec,
    selfTimed: true,
    async run(a, ctx) {
      const command = str(a, 'command');
      if (guardInstalls && INSTALL_RE.test(command))
        return { text: `refused: "${command.slice(0, 80)}" changes dependencies or needs elevated rights. Work with what is installed, or tell the user what to install.`, isError: true };
      if (a['background'] === true) return startJob(command, ctx);
      return runForeground(command, ctx, num(a, 'timeout_seconds', DEFAULT_TIMEOUT_S, MAX_TIMEOUT_S), sandbox);
    },
  };

  const job: Tool = {
    ...jobSpec,
    selfTimed: true,
    async run(a, ctx) {
      const id = typeof a['id'] === 'string' ? a['id'] : '';
      if (!id) return { text: jobs.size ? [...jobs.values()].map(describe).join('\n') : 'no background jobs' };
      const j = jobs.get(id);
      if (!j) return { text: `no job "${id}". Jobs: ${[...jobs.keys()].join(', ') || 'none'}`, isError: true };
      if (a['kill'] === true && running(j)) {
        stopGroup(j.child);
        const until = Date.now() + 3000;
        while (running(j) && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
      } else {
        let waitMs = num(a, 'wait_seconds', 0, 600) * 1000;
        if (ctx.deadline) waitMs = Math.min(waitMs, Math.max(0, ctx.deadline - Date.now() - 1000));
        const until = Date.now() + waitMs;
        while (running(j) && Date.now() < until && !ctx.signal?.aborted) await new Promise((r) => setTimeout(r, 200));
      }
      const tail = tailOf(j.file, JOB_TAIL);
      return { text: `${describe(j)}\n${tail}`.trimEnd(), isError: !running(j) && j.code !== 0 };
    },
    dispose() {
      for (const j of jobs.values()) if (running(j)) killGroup(j.child, 'SIGKILL');
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    },
  };

  return [bash, job];
}
