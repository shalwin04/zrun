import { postJson, type HttpOptions } from './http.js';
import type { Message, Provider, ProviderRequest, ProviderResponse } from '../core/types.js';

export interface AnthropicOptions extends HttpOptions {
  apiKey: string;
  model: string;
  baseUrl?: string;
  maxTokens?: number;
  /** Mark the system prompt, tools and the latest turns as cacheable (default on). The cached prefix is what keeps long runs cheap. */
  cache?: boolean;
}

type Block = Record<string, unknown>;

/** Translate the neutral conversation into Anthropic Messages format. Consecutive tool results merge into one user turn. */
export function toAnthropicMessages(messages: Message[], cache: boolean): Array<{ role: string; content: Block[] }> {
  const out: Array<{ role: string; content: Block[] }> = [];
  const push = (role: string, b: Block) => {
    const last = out[out.length - 1];
    if (last && last.role === role) last.content.push(b);
    else out.push({ role, content: [b] });
  };
  for (const m of messages) {
    if (m.role === 'user') push('user', { type: 'text', text: m.text });
    else if (m.role === 'assistant') {
      if (m.text) push('assistant', { type: 'text', text: m.text });
      for (const c of m.calls ?? []) push('assistant', { type: 'tool_use', id: c.id, name: c.name, input: c.args });
    } else push('user', { type: 'tool_result', tool_use_id: m.callId, content: m.text, ...(m.isError ? { is_error: true } : {}) });
  }
  if (cache && out.length) {
    const last = out[out.length - 1]!;
    const b = last.content[last.content.length - 1]!;
    b.cache_control = { type: 'ephemeral' };
  }
  return out;
}

export function anthropicProvider(o: AnthropicOptions): Provider {
  const cache = o.cache ?? true;
  return {
    name: `anthropic:${o.model}`,
    async complete(req: ProviderRequest, signal?: AbortSignal): Promise<ProviderResponse> {
      const tools = req.tools.map((t, i) => ({
        name: t.name,
        description: t.description,
        input_schema: t.schema,
        ...(cache && i === req.tools.length - 1 ? { cache_control: { type: 'ephemeral' } } : {}),
      }));
      const body = {
        model: o.model,
        max_tokens: o.maxTokens ?? 8192,
        system: [{ type: 'text', text: req.system, ...(cache ? { cache_control: { type: 'ephemeral' } } : {}) }],
        tools,
        messages: toAnthropicMessages(req.messages, cache),
      };
      const r = (await postJson(`${o.baseUrl ?? 'https://api.anthropic.com'}/v1/messages`, { 'x-api-key': o.apiKey, 'anthropic-version': '2023-06-01' }, body, signal, o)) as {
        content?: Block[];
        stop_reason?: string;
        usage?: Record<string, number>;
      };
      const content = r.content ?? [];
      const text = content.filter((b) => b.type === 'text').map((b) => String(b.text)).join('') || undefined;
      const calls = content.filter((b) => b.type === 'tool_use').map((b) => ({ id: String(b.id), name: String(b.name), args: (b.input ?? {}) as Record<string, unknown> }));
      const u = r.usage ?? {};
      return {
        text,
        calls,
        usage: { input: u.input_tokens ?? 0, output: u.output_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0 },
        stop: calls.length ? 'tool_use' : r.stop_reason === 'max_tokens' ? 'length' : 'end',
      };
    },
  };
}
