import { capOutput } from './caps.js';
import type { AgentEvent } from './log.js';
import type { Message, ToolCall } from './types.js';

export type PlanStatus = 'todo' | 'doing' | 'done';
export interface PlanItem {
  text: string;
  status: PlanStatus;
}

export const renderPlan = (plan: PlanItem[]): string[] => (plan.length ? ['Plan:', ...plan.map((p) => `  [${p.status}] ${p.text}`)] : []);

/** What a log needs to be picked up again: the conversation, the notes saved, and the plan as last written. */
export interface ResumeState {
  task: string;
  messages: Message[];
  notes: string[];
  plan: PlanItem[];
}

export const VERIFY_TEXT_MARK = 'verify the work from the outside';

/** Parse a plan argument leniently; returns undefined when it is not a usable list. */
export function parsePlan(items: unknown): PlanItem[] | undefined {
  if (!Array.isArray(items)) return undefined;
  const out: PlanItem[] = [];
  for (const it of items) {
    if (typeof it === 'string') out.push({ text: it, status: 'todo' });
    else if (it && typeof it === 'object' && typeof (it as { text?: unknown }).text === 'string') {
      const st = (it as { status?: unknown }).status;
      out.push({ text: (it as { text: string }).text, status: st === 'doing' || st === 'done' ? st : 'todo' });
    } else return undefined;
  }
  return out;
}

/**
 * Rebuild a run from its event log. The log is written one line per event as the run goes, so it survives a crash:
 * a call whose result never arrived (the run was killed while the tool ran) is closed with an "interrupted" result.
 */
export function stateFromLog(events: AgentEvent[], verifyPrompt: string, cap = 8000): ResumeState | string {
  const start = events.find((e): e is Extract<AgentEvent, { kind: 'start' }> => e.kind === 'start');
  if (!start) return 'this log has no start record (it was recorded by an older version), so it cannot be resumed';
  const messages: Message[] = [{ role: 'user', text: start.task }];
  const notes: string[] = [];
  let plan: PlanItem[] = [];
  let pending: ToolCall[] = [];
  const close = () => {
    for (const c of pending) messages.push({ role: 'tool', callId: c.id, name: c.name, text: 'interrupted: the run stopped before this call finished. Run it again if it is still needed.', isError: true });
    pending = [];
  };
  for (const e of events) {
    if (e.kind === 'response') {
      close();
      messages.push({ role: 'assistant', text: e.response.text, calls: e.response.calls.length ? e.response.calls : undefined });
      pending = [...e.response.calls];
    } else if (e.kind === 'tool') {
      pending = pending.filter((c) => c.id !== e.call.id);
      messages.push({ role: 'tool', callId: e.call.id, name: e.call.name, text: e.text, isError: e.isError });
      if (!e.isError && e.call.name === 'note' && typeof e.call.args.text === 'string') notes.push(e.call.args.text);
      if (!e.isError && e.call.name === 'todo') plan = parsePlan(e.call.args.items) ?? plan;
    } else if (e.kind === 'start' && e !== start) {
      // a later turn of a chat
      close();
      messages.push({ role: 'user', text: e.task });
    } else if (e.kind === 'verify') {
      close();
      messages.push({ role: 'user', text: verifyPrompt });
    } else if (e.kind === 'gate' && !e.ok) {
      close();
      messages.push({ role: 'user', text: `The contract is not satisfied yet:\n${capOutput(e.text ?? '', cap)}` });
    }
  }
  close();
  return { task: start.task, messages, notes, plan };
}
