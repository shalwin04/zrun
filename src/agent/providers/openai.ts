import { postJson, type HttpOptions } from './http.js';
import type { Message, Provider, ProviderRequest, ProviderResponse } from '../core/types.js';

export interface OpenAIOptions extends HttpOptions {
  apiKey?: string;
  model: string;
  /** Any OpenAI-compatible base URL: OpenAI, OpenRouter, Gemini's compat endpoint, Ollama, vLLM, llama.cpp. */
  baseUrl?: string;
  maxTokens?: number;
}

type Obj = Record<string, unknown>;

export function toOpenAIMessages(system: string, messages: Message[]): Obj[] {
  const out: Obj[] = [{ role: 'system', content: system }];
  for (const m of messages) {
    if (m.role === 'user') out.push({ role: 'user', content: m.text });
    else if (m.role === 'assistant')
      out.push({
        role: 'assistant',
        content: m.text ?? null,
        ...(m.calls?.length ? { tool_calls: m.calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) }, ...(c.meta?.extra_content ? { extra_content: c.meta.extra_content } : {}) })) } : {}),
      });
    else out.push({ role: 'tool', tool_call_id: m.callId, content: m.text });
  }
  return out;
}

export function openaiProvider(o: OpenAIOptions): Provider {
  const base = (o.baseUrl ?? 'https://api.openai.com/v1').replace(/\/$/, '');
  return {
    name: `openai:${o.model}`,
    async complete(req: ProviderRequest, signal?: AbortSignal): Promise<ProviderResponse> {
      const body: Obj = {
        model: o.model,
        messages: toOpenAIMessages(req.system, req.messages),
        ...(req.tools.length ? { tools: req.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.schema } })) } : {}),
        ...(o.maxTokens ? { max_tokens: o.maxTokens } : {}),
      };
      const r = (await postJson(`${base}/chat/completions`, o.apiKey ? { authorization: `Bearer ${o.apiKey}` } : {}, body, signal, o)) as {
        choices?: Array<{ message?: { content?: string | null; tool_calls?: Array<{ id: string; function: { name: string; arguments: string }; extra_content?: unknown }> }; finish_reason?: string }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
      };
      const ch = r.choices?.[0];
      if (!ch?.message) throw new Error('provider returned no choices');
      const calls = (ch.message.tool_calls ?? []).map((c) => {
        let args: Record<string, unknown> = {};
        try {
          args = JSON.parse(c.function.arguments || '{}');
        } catch {
          args = { _unparsed: c.function.arguments };
        }
        return { id: c.id, name: c.function.name, args, ...(c.extra_content ? { meta: { extra_content: c.extra_content } } : {}) };
      });
      const cached = r.usage?.prompt_tokens_details?.cached_tokens ?? 0;
      return {
        text: ch.message.content || undefined,
        calls,
        usage: { input: Math.max(0, (r.usage?.prompt_tokens ?? 0) - cached), output: r.usage?.completion_tokens ?? 0, cacheRead: cached, cacheWrite: 0 },
        stop: calls.length ? 'tool_use' : ch.finish_reason === 'length' ? 'length' : 'end',
      };
    },
  };
}
