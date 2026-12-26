import type { Message } from './types.js';

export interface ContextPolicy {
  /** Estimated tokens above which the history is trimmed. Trimming is done in one step so the provider's prompt cache is rebuilt once, not every turn. */
  softTokens: number;
  /** Messages at the end that are never touched. */
  keepRecent: number;
  /** In stage 1, tool outputs older than the recent window are replaced by a one-line stub. */
  stubChars?: number;
}

export const estimateTokens = (messages: Message[]): number => {
  let n = 0;
  for (const m of messages) {
    if (m.role === 'user') n += m.text.length;
    else if (m.role === 'tool') n += m.text.length;
    else n += (m.text?.length ?? 0) + (m.calls ? JSON.stringify(m.calls).length : 0);
  }
  return Math.ceil(n / 4);
};

/** Index at which the kept tail starts: never splits an assistant tool call from its results. */
function tailStart(messages: Message[], keepRecent: number): number {
  let i = Math.max(1, messages.length - keepRecent);
  while (i < messages.length && messages[i]!.role === 'tool') i--;
  return Math.max(1, i);
}

/**
 * A deterministic ledger of what the old part of the run did: files read and edited, commands with their outcome, notes.
 * It is built from the tool calls themselves, not summarised by a model, so it costs nothing and cannot invent anything.
 */
export function buildLedger(old: Message[], notes: string[] = []): string {
  const read = new Set<string>();
  const edited = new Set<string>();
  const cmds: string[] = [];
  const results = new Map<string, { text: string; isError?: boolean }>();
  for (const m of old) if (m.role === 'tool') results.set(m.callId, m);
  for (const m of old) {
    if (m.role !== 'assistant') continue;
    // calls that were already turned into text by `textualize` still count
    for (const line of (m.text ?? '').split('\n')) {
      const t = /^- (read|edit|bash)\((.*)\) -> (ok|failed)(?: exit (\d+))?/.exec(line);
      if (!t) continue;
      const path = /(?:^| )path=(\S+)/.exec(t[2]!)?.[1];
      if (t[1] === 'read' && path) read.add(path);
      else if (t[1] === 'edit' && path && t[3] === 'ok') edited.add(path);
      else if (t[1] === 'bash') cmds.push(`${(/command=(.*)/.exec(t[2]!)?.[1] ?? '').slice(0, 100)} -> exit ${t[4] ?? '?'}`);
    }
    for (const c of m.calls ?? []) {
      const p = typeof c.args.path === 'string' ? c.args.path : '';
      if (c.name === 'read' && p) read.add(p);
      else if (c.name === 'edit' && p && !results.get(c.id)?.isError) edited.add(p);
      else if (c.name === 'bash') {
        const r = results.get(c.id);
        const exit = /\[exit (\d+)\]/.exec(r?.text ?? '')?.[1] ?? '?';
        cmds.push(`${String(c.args.command ?? '').slice(0, 100)} -> exit ${exit}`);
      }
    }
  }
  const lines = ['[Earlier work, condensed. Re-read files if you need their contents.]'];
  if (edited.size) lines.push(`Edited: ${[...edited].join(', ')}`);
  if (read.size) lines.push(`Read: ${[...read].join(', ')}`);
  if (cmds.length) lines.push(`Commands (${cmds.length}, last ${Math.min(8, cmds.length)}):`, ...cmds.slice(-8).map((c) => `  ${c}`));
  if (notes.length) lines.push('Notes:', ...notes.map((n) => `  - ${n}`));
  return lines.join('\n');
}

/** A call's arguments on one short line: big values (file bodies) are cut. */
function briefArgs(args: Record<string, unknown>, max = 120): string {
  const parts = Object.entries(args).map(([k, v]) => {
    const t = typeof v === 'string' ? v : JSON.stringify(v);
    return `${k}=${t.length > max ? `${t.slice(0, max).replace(/\s+/g, ' ')}... (${t.length} chars)` : t.replace(/\s+/g, ' ')}`;
  });
  return parts.join(' ');
}

/**
 * Old tool calls and their results become plain text. Besides the size saved, a call that is only text carries no provider
 * metadata: Gemini's thought signatures are several thousand characters per call and are only needed for recent calls.
 */
export function textualize(old: Message[]): Message[] {
  const results = new Map<string, { text: string; isError?: boolean }>();
  for (const m of old) if (m.role === 'tool') results.set(m.callId, m);
  const out: Message[] = [];
  for (const m of old) {
    if (m.role === 'tool') continue;
    if (m.role !== 'assistant' || !m.calls?.length) {
      out.push(m);
      continue;
    }
    const lines = m.calls.map((c) => {
      const r = results.get(c.id);
      const exit = /\[exit (\d+)\]/.exec(r?.text ?? '')?.[1];
      const first = (r?.text ?? '').trim().split('\n')[0]!.slice(0, 100);
      return `- ${c.name}(${briefArgs(c.args)}) -> ${r?.isError ? 'failed' : 'ok'}${exit !== undefined ? ` exit ${exit}` : ''}${first && exit === undefined ? `: ${first}` : ''}`;
    });
    out.push({ role: 'assistant', text: `${m.text ? `${m.text}\n` : ''}[tools run, output dropped]\n${lines.join('\n')}` });
  }
  return out;
}

export interface ReportedUsage {
  /** Prompt tokens the provider billed for the last request. */
  tokens: number;
  /** How many messages that request carried; later messages are added by estimate. */
  at: number;
}

/** Best guess of the next prompt size: the provider's own count of the last request plus an estimate of what was added since. */
export function effectiveTokens(messages: Message[], reported?: ReportedUsage): number {
  const est = estimateTokens(messages);
  if (!reported || reported.at > messages.length) return est;
  return Math.max(est, reported.tokens + estimateTokens(messages.slice(reported.at)));
}

/**
 * Returns the messages to send. Stage 1 stubs old tool output; stage 2 turns old calls into text (drops signatures and bulky
 * arguments); stage 3 replaces the old history with the ledger. The size is the provider's reported count when we have one,
 * because character counts cannot see what the provider adds (thought signatures, tool definitions).
 */
export function applyContext(messages: Message[], policy: ContextPolicy, notes: string[] = [], reported?: ReportedUsage): { messages: Message[]; stage: 0 | 1 | 2 | 3 } {
  const now = effectiveTokens(messages, reported);
  if (now <= policy.softTokens) return { messages, stage: 0 };
  const hidden = Math.max(0, now - estimateTokens(messages));
  const cut = tailStart(messages, policy.keepRecent);
  const stub = policy.stubChars ?? 160;
  const stubbed = messages.map((m, i) => (i < cut && m.role === 'tool' && m.text.length > stub ? { ...m, text: `[output elided: ${m.text.length} chars from ${m.name}]` } : m));
  if (estimateTokens(stubbed) + hidden <= policy.softTokens) return { messages: stubbed, stage: 1 };
  const head = messages[0]!;
  const plain = [head, ...textualize(messages.slice(1, cut)), ...messages.slice(cut)];
  // the hidden part was mostly attached to old calls, which are now text: count only the estimate
  if (estimateTokens(plain) <= policy.softTokens) return { messages: plain, stage: 2 };
  const ledger: Message = { role: 'user', text: buildLedger(messages.slice(1, cut), notes) };
  // keep roles alternating for providers that require it: task (user), ledger folded into the first user message
  const folded: Message = head.role === 'user' ? { role: 'user', text: `${head.text}\n\n${ledger.text}` } : head;
  return { messages: [folded, ...messages.slice(cut)], stage: 3 };
}
