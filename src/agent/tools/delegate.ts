import { runLoop } from '../core/loop.js';
import type { Hooks } from '../core/permissions.js';
import type { AgentEvent, EventSink } from '../core/log.js';
import { zeroUsage, type Provider, type Tool } from '../core/types.js';
import { findTool, grepTool, readTool } from './index.js';

export const HELPER_SYSTEM = `You are a research helper for a coding agent. You can only read: find, grep, read. Answer the question you are given from what is in the files, not from memory.
Be efficient: search first, read only what you need, and batch independent lookups in one response.
Finish with a short answer (under 300 words): the facts, with file paths and line numbers, and nothing else. If you could not find it, say what you searched.`;

export interface DelegateOptions {
  provider: Provider;
  root: string;
  extraTools?: Tool[];
  hooks?: Hooks;
  ask?: (q: { kind: string; reason: string; summary: string }) => Promise<boolean>;
  signal?: AbortSignal;
  log?: EventSink;
  allowOutside?: boolean;
  /** Most model calls one helper may make. */
  maxCalls?: number;
}

let counter = 0;
const MAX_ANSWER = 3000;

/**
 * Hand a question to a helper that can only read. It runs its own conversation, so the files it opens never enter this one:
 * only its short answer does. Its model calls count against the same budget. Helpers do not start helpers.
 */
export function delegateTool(o: DelegateOptions): Tool {
  const limit = o.maxCalls ?? 20;
  return {
    name: 'delegate',
    readOnly: true,
    selfTimed: true,
    description: 'Ask a read-only helper to investigate and report back, instead of reading many files yourself. Good for "where is X handled", "how does module Y work", "which files use Z". It cannot edit or run commands. Several delegate calls in one response run at the same time. Give it a precise question.',
    schema: { type: 'object', properties: { question: { type: 'string' }, max_calls: { type: 'number' } }, required: ['question'] },
    async run(a, ctx) {
      const question = typeof a.question === 'string' ? a.question.trim() : '';
      if (!question) return { text: 'question is required', isError: true };
      const id = `h${++counter}`;
      const tools = [readTool, findTool, grepTool, ...(o.extraTools ?? [])];
      const sink: EventSink | undefined = o.log && ((event: AgentEvent) => o.log!({ kind: 'sub', n: 0, agent: id, event }));
      const r = await runLoop({
        provider: o.provider,
        tools,
        system: HELPER_SYSTEM,
        task: question,
        root: o.root,
        allowOutside: o.allowOutside,
        budget: { maxCalls: Math.min(limit, Math.max(1, Number(a.max_calls ?? limit))), maxMs: ctx.deadline ? Math.max(1000, ctx.deadline - Date.now()) : undefined },
        hooks: o.hooks,
        ask: o.ask,
        signal: o.signal ?? ctx.signal,
        log: sink,
        similarRetries: false,
      });
      const answer = [...r.messages].reverse().find((m) => m.role === 'assistant' && m.text)?.text?.trim() ?? '';
      const text = answer.length > MAX_ANSWER ? `${answer.slice(0, MAX_ANSWER)}\n[cut]` : answer;
      const note = `[helper ${id}: ${r.calls} calls, ${r.ending}${r.reason ? ` (${r.reason})` : ''}]`;
      if (!text) return { text: `${note} it returned no answer; ask a narrower question or look yourself.`, isError: true, usage: r.usage ?? zeroUsage(), calls: r.calls };
      return { text: `${text}\n${note}`, usage: r.usage, calls: r.calls };
    },
  };
}
