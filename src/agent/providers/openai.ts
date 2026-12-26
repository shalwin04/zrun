import { postJson, postRaw, sse, withStreamRetry, type HttpOptions } from './http.js';
import type { Delta, Message, Provider, ProviderRequest, ProviderResponse, ToolCall } from '../core/types.js';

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
    async complete(req: ProviderRequest, signal?: AbortSignal, onDelta?: (d: Delta) => void): Promise<ProviderResponse> {
      const body: Obj = {
        model: o.model,
        messages: toOpenAIMessages(req.system, req.messages),
        ...(req.tools.length ? { tools: req.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.schema } })) } : {}),
        ...(o.maxTokens ? { max_tokens: o.maxTokens } : {}),
      };
      if (o.stream) return withStreamRetry(() => streamOnce(`${base}/chat/completions`, o.apiKey ? { authorization: `Bearer ${o.apiKey}` } : {}, { ...body, stream: true, stream_options: { include_usage: true } }, signal, o, onDelta), signal, 3, o.baseDelayMs ?? 1000);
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

interface PartialCall {
  id: string;
  name: string;
  args: string;
  extra?: unknown;
}

/** One streamed request, folded into the same ProviderResponse the non-streaming path returns. */
async function streamOnce(url: string, headers: Record<string, string>, body: Obj, signal: AbortSignal | undefined, o: HttpOptions, onDelta?: (d: Delta) => void): Promise<ProviderResponse> {
  const res = await postRaw(url, headers, body, signal, o);
  let text = '';
  const parts: PartialCall[] = [];
  let finish: string | undefined;
  let usage: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } } | undefined;
  for await (const ev of sse(res, signal, o.timeoutMs ?? 120_000)) {
    if (ev.data === '[DONE]') break;
    let j: { choices?: Array<{ delta?: { content?: string | null; tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string }; extra_content?: unknown }> }; finish_reason?: string | null }>; usage?: typeof usage; error?: { message?: string } };
    try {
      j = JSON.parse(ev.data);
    } catch {
      continue;
    }
    if (j.error) throw new Error(`stream error (fatal): ${j.error.message ?? ev.data.slice(0, 200)}`);
    if (j.usage) usage = j.usage;
    const ch = j.choices?.[0];
    if (!ch) continue;
    if (ch.delta?.content) {
      text += ch.delta.content;
      onDelta?.({ kind: 'text', text: ch.delta.content });
    }
    for (const tc of ch.delta?.tool_calls ?? []) {
      let idx = tc.index ?? parts.length - 1;
      // some compatible servers number every call 0: a new id means a new call
      if (tc.id && parts[idx] && parts[idx]!.id && parts[idx]!.id !== tc.id) idx = parts.length;
      if (idx < 0) idx = 0;
      let p = parts[idx];
      if (!p) {
        p = { id: tc.id ?? `call_${idx}`, name: '', args: '' };
        parts[idx] = p;
      }
      if (tc.id) p.id = tc.id;
      if (tc.function?.name) {
        if (!p.name) onDelta?.({ kind: 'call', name: tc.function.name });
        p.name += tc.function.name;
      }
      if (tc.function?.arguments) p.args += tc.function.arguments;
      if (tc.extra_content) p.extra = tc.extra_content;
    }
    if (ch.finish_reason) finish = ch.finish_reason;
  }
  if (!text && parts.filter(Boolean).length === 0 && !finish) throw new Error('stream ended with no content');
  const calls: ToolCall[] = parts.filter(Boolean).map((c) => {
    let args: Record<string, unknown> = {};
    try {
      args = JSON.parse(c.args || '{}');
    } catch {
      args = { _unparsed: c.args };
    }
    return { id: c.id, name: c.name, args, ...(c.extra ? { meta: { extra_content: c.extra } } : {}) };
  });
  const cached = usage?.prompt_tokens_details?.cached_tokens ?? 0;
  return {
    text: text || undefined,
    calls,
    usage: { input: Math.max(0, (usage?.prompt_tokens ?? 0) - cached), output: usage?.completion_tokens ?? 0, cacheRead: cached, cacheWrite: 0 },
    stop: calls.length ? 'tool_use' : finish === 'length' ? 'length' : 'end',
  };
}
