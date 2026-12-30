import readline from 'node:readline';
import type { Readable } from 'node:stream';

/**
 * Lines from the person, shared by everything that needs them during a chat: the prompt between turns,
 * messages typed while the agent works (steering), and answers to permission questions.
 */
export interface LineHub {
  /** The next line: one already waiting, or the next to arrive. null when input has ended. */
  next(): Promise<string | null>;
  /** The next line typed after this call. Lines that were already waiting are left for steering. null when input has ended. */
  fresh(): Promise<string | null>;
  /** Lines waiting now (typed while the agent was working), oldest first. */
  drain(): string[];
  close(): void;
}

export function lineHub(input: Readable): LineHub {
  const buf: string[] = [];
  let waiter: ((l: string | null) => void) | undefined;
  let closed = false;
  const rl = readline.createInterface({ input, terminal: false });
  rl.on('line', (l) => {
    if (waiter) {
      const w = waiter;
      waiter = undefined;
      w(l);
    } else buf.push(l);
  });
  rl.on('close', () => {
    closed = true;
    const w = waiter;
    waiter = undefined;
    w?.(null);
  });
  const wait = () => new Promise<string | null>((resolve) => (closed ? resolve(null) : (waiter = resolve)));
  return {
    next: () => (buf.length ? Promise.resolve(buf.shift()!) : wait()),
    fresh: () => wait(),
    drain: () => buf.splice(0),
    close: () => rl.close(),
  };
}

/** Ask a permission question through the hub. "a" approves that kind for the rest of the chat. */
export function hubAsker(hub: LineHub, err: (s: string) => void) {
  const always = new Set<string>();
  return async (q: { kind: string; reason: string; summary: string }): Promise<boolean> => {
    if (always.has(q.kind)) return true;
    err(`\n? ${q.summary}\n  ${q.reason}\n  [y]es / [a]lways ${q.kind} this chat / [n]o: `);
    const l = await hub.fresh();
    const t = (l ?? '').trim().toLowerCase();
    if (t === 'a' || t === 'always') always.add(q.kind);
    return t === 'y' || t === 'yes' || t === 'a' || t === 'always';
  };
}

export const CHAT_HELP = `commands: /help  /new (forget the conversation)  /model <name>  /provider <name> [model]  /price in,out  /cost  /log  /exit
while the agent works: type to add a message it reads at its next step; /stop stops the turn; Ctrl-C stops the turn (at the prompt it exits)\n`;

/** What a line typed while the agent works means: a message for it, or /stop. Blank lines are dropped. */
export function steerLines(lines: string[], stop: () => void): string[] {
  const out: string[] = [];
  for (const l of lines) {
    const t = l.trim();
    if (!t) continue;
    if (t === '/stop') stop();
    else out.push(t);
  }
  return out;
}
