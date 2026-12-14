import fs from 'node:fs';
import path from 'node:path';
import { dataDir } from '../core/paths.js';

/**
 * Append-only run log: one JSON line per thing the harness saw or decided. It is the evidence behind
 * "zrun report": which agent, how many tries, what was blocked, what review found.
 * Local only, under the zrun data directory (never in the repo).
 */
export type RunEvent =
  | { t: number; kind: 'session'; agent: string; role: string; label: string }
  | { t: number; kind: 'turn_start'; label: string; task: string }
  | { t: number; kind: 'turn_end'; label: string; ms: number; files: number; lines: number }
  | { t: number; kind: 'gate'; label: string; failed: string[]; attempt: number; giveUp: boolean }
  | { t: number; kind: 'review'; builder: string; reviewer: string; verdict: 'approve' | 'changes'; round: number; blockers: number; warnings: number; nits: number; sent: number }
  | { t: number; kind: 'block'; label: string; what: 'edit' | 'command' | 'budget' | 'claim' | 'commit'; reason: string }
  | { t: number; kind: 'stuck'; builder: string; stage: 'tests' | 'review'; round: number }
  | { t: number; kind: 'stage'; builder: string; stage: 'tests' | 'review'; ms: number }
  | { t: number; kind: 'weak_tests'; builder: string }
  | { t: number; kind: 'interrupted'; label: string; why: 'interrupt' | 'exit' }
  | { t: number; kind: 'disagree'; builder: string; why: string; crossFamily: boolean }
  | { t: number; kind: 'slow'; method: string; ms: number }
  | { t: number; kind: 'tests'; builder: string; verdict: 'pass' | 'fail' | 'skip'; round: number; files: number; failures: number }
  | { t: number; kind: 'checkpoint'; label: string; id: string }
  | { t: number; kind: 'limit'; label: string }
  | { t: number; kind: 'usage'; label: string; role: string; for?: string; model: string; calls: number; input: number; cacheWrite: number; cacheRead: number; output: number; prefix: number; usd: number };

export type NewRunEvent = RunEvent extends infer E ? (E extends { t: number } ? Omit<E, 't'> : never) : never;

const MAX_BYTES = 5 * 1024 * 1024;

export function runLogPath(projectId: string): string {
  const d = path.join(dataDir(), 'projects', projectId);
  fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  return path.join(d, 'runlog.jsonl');
}

/** Never throws: logging must not break an agent. Rolls the file over once it is large. */
export function logEvent(projectId: string, ev: NewRunEvent, now = Date.now()): void {
  try {
    const file = runLogPath(projectId);
    try {
      if (fs.statSync(file).size > MAX_BYTES) fs.renameSync(file, `${file}.1`);
    } catch {
      /* no file yet */
    }
    fs.appendFileSync(file, JSON.stringify({ t: now, ...ev }) + '\n', { mode: 0o600 });
  } catch {
    /* best effort */
  }
}

export function readEvents(projectId: string, sinceMs = 0): RunEvent[] {
  const out: RunEvent[] = [];
  const file = runLogPath(projectId);
  for (const f of [`${file}.1`, file]) {
    let text = '';
    try {
      text = fs.readFileSync(f, 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split('\n')) {
      if (!line) continue;
      try {
        const e = JSON.parse(line) as RunEvent;
        if (e.t >= sinceMs) out.push(e);
      } catch {
        /* skip a torn line */
      }
    }
  }
  return out;
}
