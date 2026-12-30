/** Provider-neutral conversation format. Adapters translate to and from each provider's wire format. */

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
  /** Provider-specific data that must go back unchanged on the next turn (e.g. Gemini's thought signature). Opaque to the loop. */
  meta?: Record<string, unknown>;
}

export type Message =
  | { role: 'user'; text: string }
  | { role: 'assistant'; text?: string; calls?: ToolCall[] }
  | { role: 'tool'; callId: string; name: string; text: string; isError?: boolean };

export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema for the arguments. */
  schema: Record<string, unknown>;
}

export interface ProviderRequest {
  system: string;
  messages: Message[];
  tools: ToolSpec[];
}

export interface ProviderResponse {
  text?: string;
  calls: ToolCall[];
  usage: Usage;
  /** tool_use = the model wants tools run; end = it considers itself done; length = cut off. */
  stop: 'tool_use' | 'end' | 'length';
}

/** What a streaming provider reports while a reply is still arriving. */
export type Delta = { kind: 'text'; text: string } | { kind: 'call'; name: string } | { kind: 'retry'; reason: string };

export interface Provider {
  name: string;
  complete(req: ProviderRequest, signal?: AbortSignal, onDelta?: (d: Delta) => void): Promise<ProviderResponse>;
}

export interface ToolContext {
  /** Project (or workspace) root; tools never touch paths outside it. */
  root: string;
  /** Let file tools reach any path (only for throwaway containers such as benchmark sandboxes). */
  allowOutside?: boolean;
  signal?: AbortSignal;
  /** Wall-clock time (epoch ms) after which the run is out of time; long-running tools stay inside it. */
  deadline?: number;
  /** Set by the permission layer when this call was approved to go beyond the default sandbox policy. */
  grant?: import('../sandbox/spec.js').Grant;
}

export interface ToolResult {
  text: string;
  isError?: boolean;
  /** Model usage the tool spent itself (a sub-agent); the loop adds it to the run's budget. */
  usage?: Usage;
  /** Model calls the tool made (counted toward the call budget). */
  calls?: number;
}

export interface Tool extends ToolSpec {
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult>;
  /** The tool enforces its own timeout (and cleans up after it), so the loop does not cut it off. */
  selfTimed?: boolean;
  /** Changes nothing: calls to read-only tools in one response may run at the same time. */
  readOnly?: boolean;
  /** Works somewhere of its own (e.g. a separate worktree): calls in one response may run at the same time as other parallel tools. */
  parallel?: boolean;
  /** Called once when the run ends: stop anything the tool left running. */
  dispose?(): void;
}

/** How a run ended. Every run ends in exactly one of these (they are shown on the board and in receipts). */
export type Ending = 'passed' | 'done' | 'budget-out' | 'stuck' | 'gated-out' | 'aborted' | 'error';

export const zeroUsage = (): Usage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

export const totalTokens = (u: Usage): number => u.input + u.output + u.cacheRead + u.cacheWrite;

/** Dollars per million tokens. Supplied by the user: prices change and a stale built-in table would be wrong without saying so. */
export interface Price {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}

export function costOf(u: Usage, p: Price): number {
  return (u.input * p.input + u.output * p.output + u.cacheRead * (p.cacheRead ?? p.input) + u.cacheWrite * (p.cacheWrite ?? p.input)) / 1_000_000;
}

/** Parse "in,out[,cacheRead[,cacheWrite]]" (dollars per million tokens). */
export function parsePrice(s: string): Price | string {
  const n = s.split(',').map((x) => Number(x.trim()));
  if (n.length < 2 || n.length > 4 || n.some((x) => !Number.isFinite(x) || x < 0)) return 'price must be "in,out[,cacheRead[,cacheWrite]]" in dollars per million tokens';
  return { input: n[0]!, output: n[1]!, cacheRead: n[2], cacheWrite: n[3] };
}
