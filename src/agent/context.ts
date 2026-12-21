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

/** Returns the messages to send. Stage 1 stubs old tool output; stage 2 replaces the old history with the ledger. */
export function applyContext(messages: Message[], policy: ContextPolicy, notes: string[] = []): { messages: Message[]; stage: 0 | 1 | 2 } {
  if (estimateTokens(messages) <= policy.softTokens) return { messages, stage: 0 };
  const cut = tailStart(messages, policy.keepRecent);
  const stub = policy.stubChars ?? 160;
  const stubbed = messages.map((m, i) => (i < cut && m.role === 'tool' && m.text.length > stub ? { ...m, text: `[output elided: ${m.text.length} chars from ${m.name}]` } : m));
  if (estimateTokens(stubbed) <= policy.softTokens) return { messages: stubbed, stage: 1 };
  const head = messages[0]!;
  const ledger: Message = { role: 'user', text: buildLedger(messages.slice(1, cut), notes) };
  // keep roles alternating for providers that require it: task (user), ledger folded into the first user message
  const folded: Message = head.role === 'user' ? { role: 'user', text: `${head.text}\n\n${ledger.text}` } : head;
  return { messages: [folded, ...messages.slice(cut)], stage: 2 };
}
