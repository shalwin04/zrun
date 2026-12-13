import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { dataDir } from '../core/paths.js';

export interface Proc {
  pid: number;
  ppid: number;
  command: string;
}

export interface Leftover extends Proc {
  ports: number[];
  agent: string;
  cwd: string;
  at: number;
}

/** All processes, via `ps` (works on macOS and Linux). */
export function snapshot(): Proc[] {
  try {
    const out = execFileSync('ps', ['-A', '-o', 'pid=,ppid=,command='], { encoding: 'utf8', timeout: 4000, maxBuffer: 16 * 1024 * 1024 });
    return out
      .split('\n')
      .map((l) => l.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/))
      .filter((m): m is RegExpMatchArray => !!m)
      .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3]! }));
  } catch {
    return [];
  }
}

/** Every process below `root` in the process tree (children, grandchildren, ...). */
export function descendants(root: number, procs: Proc[]): Proc[] {
  const kids = new Map<number, Proc[]>();
  for (const p of procs) kids.set(p.ppid, [...(kids.get(p.ppid) ?? []), p]);
  const out: Proc[] = [];
  const stack = [root];
  while (stack.length) {
    for (const c of kids.get(stack.pop()!) ?? []) {
      out.push(c);
      stack.push(c.pid);
    }
  }
  return out;
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  // a zombie still answers signal 0; ask ps for its state
  try {
    const st = execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000 }).trim();
    return st !== '' && !st.startsWith('Z');
  } catch {
    return false;
  }
}

/** TCP ports these processes are listening on. Best effort: needs lsof. */
export function listeningPorts(pids: number[]): Map<number, number[]> {
  const ports = new Map<number, number[]>();
  if (!pids.length) return ports;
  try {
    const out = execFileSync('lsof', ['-nP', '-a', '-iTCP', '-sTCP:LISTEN', '-p', pids.join(','), '-Fpn'], { encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'] });
    let cur = 0;
    for (const line of out.split('\n')) {
      if (line.startsWith('p')) cur = Number(line.slice(1));
      else if (line.startsWith('n')) {
        const port = Number(line.match(/:(\d+)$/)?.[1]);
        if (port) ports.set(cur, [...(ports.get(cur) ?? []), port]);
      }
    }
  } catch {
    /* lsof missing or nothing listening */
  }
  return ports;
}

/**
 * Remembers everything an agent starts (shells, dev servers, watchers) while it runs,
 * so what outlives the agent can be found and stopped afterwards.
 */
export class ChildTracker {
  private seen = new Map<number, Proc>();

  constructor(
    private root: number,
    private ignore: (command: string) => boolean,
  ) {}

  poll(): void {
    for (const p of descendants(this.root, snapshot())) {
      if (!this.ignore(p.command)) this.seen.set(p.pid, p);
    }
  }

  /** Tracked processes that are still running, with the ports they listen on. */
  leftovers(agent: string, cwd: string): Leftover[] {
    const alive = [...this.seen.values()].filter((p) => isAlive(p.pid));
    const ports = listeningPorts(alive.map((p) => p.pid));
    return alive.map((p) => ({ ...p, ports: ports.get(p.pid) ?? [], agent, cwd, at: Date.now() }));
  }
}

/** Stop processes politely, then forcefully. Returns the pids that were running. */
export async function stopProcs(pids: number[]): Promise<number[]> {
  const live = pids.filter(isAlive);
  for (const pid of live) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      /* gone */
    }
  }
  await new Promise((r) => setTimeout(r, 1500));
  for (const pid of live.filter(isAlive)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* gone */
    }
  }
  return live;
}

// ---- registry of leftovers the developer chose not to stop yet ---------------------------------

const registryFile = () => path.join(dataDir(), 'leftovers.json');

export function readLeftovers(): Leftover[] {
  try {
    return (JSON.parse(fs.readFileSync(registryFile(), 'utf8')) as Leftover[]).filter((l) => isAlive(l.pid));
  } catch {
    return [];
  }
}

export function saveLeftovers(items: Leftover[]): void {
  const merged = new Map<number, Leftover>();
  for (const l of [...readLeftovers(), ...items]) merged.set(l.pid, l);
  fs.mkdirSync(path.dirname(registryFile()), { recursive: true, mode: 0o700 });
  fs.writeFileSync(registryFile(), JSON.stringify([...merged.values()]), { mode: 0o600 });
}

export function describe(l: Leftover): string {
  const cmd = l.command.length > 70 ? `${l.command.slice(0, 69)}…` : l.command;
  return `pid ${l.pid}${l.ports.length ? `  port ${l.ports.join(',')}` : ''}  ${cmd}`;
}
