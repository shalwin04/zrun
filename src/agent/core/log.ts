import fs from 'node:fs';
import crypto from 'node:crypto';
import type { Ending, Message, ProviderRequest, ProviderResponse, ToolCall, Usage } from './types.js';

/** One line of a run's event log. The log is the whole run: enough to replay it without calling a model. */
export type AgentEvent =
  | { kind: 'start'; task: string; resumedFrom?: string }
  | { kind: 'request'; n: number; hash: string; messages: number; est?: number; chars?: Breakdown }
  | { kind: 'response'; n: number; response: ProviderResponse }
  | { kind: 'tool'; n: number; call: ToolCall; text: string; isError?: boolean; ms: number }
  | { kind: 'context'; n: number; stage: 1 | 2 | 3; messages: number }
  | { kind: 'permission'; n: number; tool: string; summary: string; outcome: 'allowed' | 'denied' | 'asked-yes' | 'asked-no' | 'ask-unavailable'; reason?: string }
  | { kind: 'sub'; n: number; agent: string; event: AgentEvent }
  | { kind: 'verify'; n: number }
  | { kind: 'gate'; n: number; ok: boolean; text?: string }
  | { kind: 'end'; ending: Ending; usage: Usage; calls: number; reason?: string };

export type EventSink = (ev: AgentEvent) => void;

export function jsonlSink(file: string): EventSink {
  fs.mkdirSync(file.slice(0, Math.max(0, file.lastIndexOf('/'))) || '.', { recursive: true });
  return (ev) => fs.appendFileSync(file, JSON.stringify(ev) + '\n');
}

export function readEvents(file: string): AgentEvent[] {
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as AgentEvent);
}

/** Stable fingerprint of what was sent to the model, so a replay can tell when the conversation diverged. */
/** Where the characters of one request go. Signatures (provider metadata on calls) are counted apart because the provider bills them but the text does not show them. */
export interface Breakdown {
  system: number;
  tools: number;
  task: number;
  /** assistant text */
  assistant: number;
  /** arguments of tool calls */
  callArgs: number;
  /** provider metadata on calls (Gemini thought signatures) */
  signatures: number;
  /** tool results */
  results: number;
  /** user messages after the first (gate failures, verify, ledger notes) */
  followUps: number;
}

export function breakdown(req: ProviderRequest): Breakdown {
  const b: Breakdown = { system: req.system.length, tools: JSON.stringify(req.tools).length, task: 0, assistant: 0, callArgs: 0, signatures: 0, results: 0, followUps: 0 };
  req.messages.forEach((m, i) => {
    if (m.role === 'user') {
      if (i === 0) b.task += m.text.length;
      else b.followUps += m.text.length;
    } else if (m.role === 'tool') b.results += m.text.length;
    else {
      b.assistant += m.text?.length ?? 0;
      for (const c of m.calls ?? []) {
        b.callArgs += JSON.stringify(c.args).length + c.name.length;
        if (c.meta) b.signatures += JSON.stringify(c.meta).length;
      }
    }
  });
  return b;
}

export function requestHash(req: ProviderRequest): string {
  const h = crypto.createHash('sha256');
  h.update(req.system);
  h.update(JSON.stringify(req.tools));
  for (const m of req.messages as Message[]) h.update(JSON.stringify(m));
  return h.digest('hex').slice(0, 16);
}
