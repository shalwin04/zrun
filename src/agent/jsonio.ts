import readline from 'node:readline';
import type { Readable } from 'node:stream';
import type { AgentEvent } from './core/log.js';
import type { Usage } from './core/types.js';

/** Version of the `--json` protocol. Additive changes keep the number; a breaking change raises it. */
export const PROTOCOL_VERSION = 1;

/**
 * Events written to stdout, one JSON object per line. Everything a wrapper needs to show a run and to answer its questions.
 *   hello, note, text, tool_start, tool, usage, context, permission_request, permission_result, helper, end, error
 */
export type OutEvent = { type: string; [k: string]: unknown };

/**
 * Lines read from stdin:
 *   {"type":"permission","id":"p1","answer":"yes"|"always"|"no"}   answer to a permission_request
 *   {"type":"message","text":"..."}                                   a new instruction, delivered before the next model call
 *   {"type":"abort"}                                                  stop cleanly
 * When stdin closes, every open and future question counts as "no".
 */
export interface JsonIo {
  emit(ev: OutEvent): void;
  ask(q: { kind: string; reason: string; summary: string }): Promise<boolean>;
  /** Messages the wrapper sent since the last call. */
  inbox(): string[];
  /** Feed a log event; emits the matching protocol event. */
  fromLog(e: AgentEvent): void;
  close(): void;
}

export function createJsonIo(write: (s: string) => void, input: Readable | undefined, onAbort: () => void): JsonIo {
  const emit = (ev: OutEvent) => write(JSON.stringify(ev) + '\n');
  const waiting = new Map<string, (answer: string) => void>();
  const queue: string[] = [];
  const always = new Set<string>();
  let closed = !input;
  let n = 0;
  const rl = input ? readline.createInterface({ input, terminal: false }) : undefined;
  rl?.on('line', (line) => {
    let m: { type?: string; id?: string; answer?: string; text?: string };
    try {
      m = JSON.parse(line);
    } catch {
      return emit({ type: 'note', text: `ignored a line on stdin that is not JSON` });
    }
    if (m.type === 'permission' && m.id && waiting.has(m.id)) waiting.get(m.id)!(String(m.answer ?? 'no'));
    else if (m.type === 'message' && typeof m.text === 'string' && m.text.trim()) queue.push(m.text.trim());
    else if (m.type === 'abort') onAbort();
  });
  rl?.on('close', () => {
    closed = true;
    for (const f of [...waiting.values()]) f('no');
  });
  const usageOf = (u: Usage) => ({ input: u.input, output: u.output, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite });
  return {
    emit,
    ask(q) {
      if (always.has(q.kind)) return Promise.resolve(true);
      if (closed) return Promise.resolve(false);
      const id = `p${++n}`;
      emit({ type: 'permission_request', id, ...q });
      return new Promise((resolve) => {
        waiting.set(id, (answer) => {
          waiting.delete(id);
          if (answer === 'always') always.add(q.kind);
          resolve(answer === 'yes' || answer === 'always');
        });
      });
    },
    inbox() {
      return queue.splice(0, queue.length);
    },
    fromLog(e) {
      if (e.kind === 'tool') emit({ type: 'tool', id: e.call.id, name: e.call.name, args: e.call.args, text: e.text, isError: e.isError === true, ms: e.ms });
      else if (e.kind === 'response') emit({ type: 'usage', n: e.n, ...usageOf(e.response.usage), calls: e.response.calls.length });
      else if (e.kind === 'context') emit({ type: 'context', n: e.n, stage: e.stage });
      else if (e.kind === 'permission') emit({ type: 'permission_result', n: e.n, tool: e.tool, summary: e.summary, outcome: e.outcome, reason: e.reason });
      else if (e.kind === 'sub' && e.event.kind === 'end') emit({ type: 'helper', agent: e.agent, ending: e.event.ending, calls: e.event.calls });
    },
    close() {
      rl?.close();
    },
  };
}
