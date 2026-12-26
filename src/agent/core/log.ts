import fs from 'node:fs';
import crypto from 'node:crypto';
import type { Ending, Message, ProviderRequest, ProviderResponse, ToolCall, Usage } from './types.js';

/** One line of a run's event log. The log is the whole run: enough to replay it without calling a model. */
export type AgentEvent =
  | { kind: 'request'; n: number; hash: string; messages: number; est?: number }
  | { kind: 'response'; n: number; response: ProviderResponse }
  | { kind: 'tool'; n: number; call: ToolCall; text: string; isError?: boolean; ms: number }
  | { kind: 'context'; n: number; stage: 1 | 2 | 3; messages: number }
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
export function requestHash(req: ProviderRequest): string {
  const h = crypto.createHash('sha256');
  h.update(req.system);
  h.update(JSON.stringify(req.tools));
  for (const m of req.messages as Message[]) h.update(JSON.stringify(m));
  return h.digest('hex').slice(0, 16);
}
