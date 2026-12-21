/** Provider-neutral conversation format. Adapters translate to and from each provider's wire format. */

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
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

export interface Provider {
  name: string;
  complete(req: ProviderRequest, signal?: AbortSignal): Promise<ProviderResponse>;
}

export interface ToolContext {
  /** Project (or workspace) root; tools never touch paths outside it. */
  root: string;
  signal?: AbortSignal;
}

export interface ToolResult {
  text: string;
  isError?: boolean;
}

export interface Tool extends ToolSpec {
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult>;
}

/** How a run ended. Every run ends in exactly one of these (they are shown on the board and in receipts). */
export type Ending = 'passed' | 'done' | 'budget-out' | 'stuck' | 'gated-out' | 'aborted' | 'error';

export const zeroUsage = (): Usage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

export const totalTokens = (u: Usage): number => u.input + u.output + u.cacheRead + u.cacheWrite;
