import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { selfArgv } from '../core/paths.js';

export type RunState = 'starting' | 'running' | 'waiting' | 'passed' | 'done' | 'stuck' | 'budget-out' | 'gated-out' | 'aborted' | 'error' | 'lost';
const FINAL: RunState[] = ['passed', 'done', 'stuck', 'budget-out', 'gated-out', 'aborted', 'error', 'lost'];
export const isFinal = (s: RunState): boolean => FINAL.includes(s);

export interface RunEvent {
  type: string;
  [k: string]: unknown;
}

export interface RunInfo {
  id: string;
  project: string;
  /** Folder the run works in (a workspace or the project itself). */
  cwd: string;
  workspace?: string;
  task: string;
  args: string[];
  state: RunState;
  started: number;
  ended?: number;
  calls: number;
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
  cost?: number;
  /** Open permission question, if the run is waiting. */
  waitingFor?: { id: string; kind: string; reason: string; summary: string };
  ending?: string;
  reason?: string;
  log?: string;
}

export interface StartOptions {
  project: string;
  cwd: string;
  workspace?: string;
  task: string;
  /** Extra flags for `zrun code` (model, budgets, --allow ...). `--json` and `--zrun` are always added. */
  args?: string[];
  /** Test hook: the command to run instead of zrun itself. */
  command?: [string, string[]];
}

/**
 * Starts `zrun code --json --zrun` processes, keeps their events, and lets a UI answer their questions. Runs belong to this server
 * process: if it restarts, unfinished runs are marked lost (and can be resumed from their log).
 */
export class RunManager extends EventEmitter {
  private runs = new Map<string, { info: RunInfo; events: RunEvent[]; child?: ChildProcess }>();
  private file: string;

  constructor(private dir: string) {
    super();
    fs.mkdirSync(path.join(dir, 'events'), { recursive: true });
    this.file = path.join(dir, 'runs.json');
    this.load();
  }

  private load(): void {
    let list: RunInfo[] = [];
    try {
      list = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {
      return;
    }
    for (const info of list) {
      if (!isFinal(info.state)) {
        info.state = 'lost';
        info.waitingFor = undefined;
        info.ended ??= Date.now();
      }
      let events: RunEvent[] = [];
      try {
        events = fs.readFileSync(this.eventsFile(info.id), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
      } catch {
        /* no events kept */
      }
      this.runs.set(info.id, { info, events });
    }
  }

  private save(): void {
    try {
      fs.writeFileSync(this.file, JSON.stringify([...this.runs.values()].map((r) => r.info)), { mode: 0o600 });
    } catch {
      /* the UI keeps working from memory */
    }
  }

  private eventsFile = (id: string) => path.join(this.dir, 'events', `${id}.jsonl`);

  list(): RunInfo[] {
    return [...this.runs.values()].map((r) => r.info).sort((a, b) => b.started - a.started);
  }

  get(id: string): RunInfo | undefined {
    return this.runs.get(id)?.info;
  }

  events(id: string, from = 0): RunEvent[] {
    return (this.runs.get(id)?.events ?? []).slice(from);
  }

  start(o: StartOptions): RunInfo {
    const id = crypto.randomBytes(5).toString('hex');
    const extra = o.args ?? [];
    const [self, selfArgs] = o.command ?? selfArgv();
    const argv = o.command ? o.command[1] : [...selfArgs, 'code', '--json', '--zrun', ...extra, o.task];
    const info: RunInfo = { id, project: o.project, cwd: o.cwd, workspace: o.workspace, task: o.task, args: extra, state: 'starting', started: Date.now(), calls: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
    const rec: { info: RunInfo; events: RunEvent[]; child?: ChildProcess } = { info, events: [] };
    this.runs.set(id, rec);
    const child = spawn(self, argv, { cwd: o.cwd, stdio: ['pipe', 'pipe', 'pipe'], env: process.env });
    rec.child = child;
    let buf = '';
    child.stdout!.on('data', (d) => {
      buf += String(d);
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        this.ingest(rec, line);
      }
    });
    let err = '';
    child.stderr!.on('data', (d) => (err = (err + String(d)).slice(-2000)));
    child.stdin!.on('error', () => {});
    child.on('error', (e) => this.finish(rec, 'error', String(e)));
    child.on('close', (code) => {
      if (!isFinal(info.state)) this.finish(rec, 'error', `the run process exited (${code})${err.trim() ? `: ${err.trim().split('\n').pop()}` : ''}`);
      rec.child = undefined;
    });
    this.save();
    this.emit('run', info);
    return info;
  }

  private ingest(rec: { info: RunInfo; events: RunEvent[] }, line: string): void {
    let ev: RunEvent;
    try {
      ev = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof ev.type !== 'string') return;
    const info = rec.info;
    rec.events.push(ev);
    try {
      fs.appendFileSync(this.eventsFile(info.id), line + '\n');
    } catch {
      /* in memory is enough */
    }
    if (ev.type === 'hello' && info.state === 'starting') info.state = 'running';
    else if (ev.type === 'usage') {
      info.calls += 1;
      for (const k of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) info.tokens[k] += Number(ev[k] ?? 0);
    } else if (ev.type === 'permission_request') {
      info.state = 'waiting';
      info.waitingFor = { id: String(ev.id), kind: String(ev.kind), reason: String(ev.reason), summary: String(ev.summary) };
    } else if (ev.type === 'permission_result' || ev.type === 'tool') {
      if (info.state === 'waiting') {
        info.state = 'running';
        info.waitingFor = undefined;
      }
    } else if (ev.type === 'end') {
      info.ending = String(ev.ending);
      info.reason = ev.reason ? String(ev.reason) : undefined;
      info.log = ev.log ? String(ev.log) : undefined;
      if (typeof ev.cost === 'number') info.cost = ev.cost;
      this.finish(rec, (FINAL.includes(info.ending as RunState) ? info.ending : 'error') as RunState);
    }
    this.save();
    this.emit('event', info.id, ev, rec.events.length - 1);
  }

  private finish(rec: { info: RunInfo; events: RunEvent[] }, state: RunState, reason?: string): void {
    if (isFinal(rec.info.state) && rec.info.state !== state) return;
    rec.info.state = state;
    rec.info.waitingFor = undefined;
    rec.info.ended = Date.now();
    if (reason) {
      rec.info.reason = reason;
      const ev = { type: 'error', message: reason };
      rec.events.push(ev);
      this.emit('event', rec.info.id, ev, rec.events.length - 1);
    }
    this.save();
    this.emit('run', rec.info);
  }

  private send(id: string, msg: object): boolean {
    const child = this.runs.get(id)?.child;
    if (!child || !child.stdin || child.stdin.destroyed) return false;
    child.stdin.write(JSON.stringify(msg) + '\n');
    return true;
  }

  /** Answer the open permission question. */
  answer(id: string, permId: string, answer: 'yes' | 'always' | 'no'): boolean {
    const info = this.runs.get(id)?.info;
    if (!info || info.waitingFor?.id !== permId) return false;
    return this.send(id, { type: 'permission', id: permId, answer });
  }

  message(id: string, text: string): boolean {
    return this.send(id, { type: 'message', text });
  }

  abort(id: string): boolean {
    return this.send(id, { type: 'abort' });
  }

  /** Stop every running child (server shutdown). */
  closeAll(): void {
    for (const r of this.runs.values()) {
      try {
        r.child?.kill('SIGTERM');
      } catch {
        /* gone */
      }
    }
  }
}
