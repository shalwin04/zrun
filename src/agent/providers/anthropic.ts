import { postJson, postRaw, sse, withStreamRetry, type HttpOptions } from './http.js';
import type { Delta, Message, Provider, ProviderRequest, ProviderResponse, ToolCall } from '../core/types.js';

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
    async complete(req: ProviderRequest, signal?: AbortSignal, onDelta?: (d: Delta) => void): Promise<ProviderResponse> {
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
      const url = `${o.baseUrl ?? 'https://api.anthropic.com'}/v1/messages`;
      const hdr = { 'x-api-key': o.apiKey, 'anthropic-version': '2023-06-01' };
      if (o.stream) return withStreamRetry(() => streamOnce(url, hdr, { ...body, stream: true }, signal, o, onDelta), signal, 3, o.baseDelayMs ?? 1000);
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

/** One streamed Messages request folded into a ProviderResponse. */
async function streamOnce(url: string, headers: Record<string, string>, body: Record<string, unknown>, signal: AbortSignal | undefined, o: HttpOptions, onDelta?: (d: Delta) => void): Promise<ProviderResponse> {
  const res = await postRaw(url, headers, body, signal, o);
  const blocks = new Map<number, { type: string; id?: string; name?: string; text: string }>();
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  let stop: string | undefined;
  let any = false;
  for await (const ev of sse(res, signal, o.timeoutMs ?? 120_000)) {
    let j: { type?: string; index?: number; message?: { usage?: Record<string, number> }; content_block?: { type: string; id?: string; name?: string; text?: string }; delta?: { type?: string; text?: string; partial_json?: string; stop_reason?: string }; usage?: Record<string, number>; error?: { type?: string; message?: string } };
    try {
      j = JSON.parse(ev.data);
    } catch {
      continue;
    }
    any = true;
    if (j.type === 'error') {
      const m = `${j.error?.type ?? 'error'}: ${j.error?.message ?? ''}`;
      // overloaded and similar are worth another try; anything else is final
      throw new Error(/overloaded|api_error|rate_limit/.test(m) ? `stream error: ${m}` : `stream error (fatal): ${m}`);
    }
    if (j.type === 'message_start') {
      const u = j.message?.usage ?? {};
      usage.input = u.input_tokens ?? 0;
      usage.cacheRead = u.cache_read_input_tokens ?? 0;
      usage.cacheWrite = u.cache_creation_input_tokens ?? 0;
      usage.output = u.output_tokens ?? 0;
    } else if (j.type === 'content_block_start' && j.index !== undefined && j.content_block) {
      const b = j.content_block;
      blocks.set(j.index, { type: b.type, id: b.id, name: b.name, text: b.type === 'text' ? (b.text ?? '') : '' });
      if (b.type === 'tool_use') onDelta?.({ kind: 'call', name: b.name ?? '' });
    } else if (j.type === 'content_block_delta' && j.index !== undefined) {
      const b = blocks.get(j.index);
      if (!b) continue;
      if (j.delta?.type === 'text_delta' && j.delta.text) {
        b.text += j.delta.text;
        onDelta?.({ kind: 'text', text: j.delta.text });
      } else if (j.delta?.type === 'input_json_delta') b.text += j.delta.partial_json ?? '';
    } else if (j.type === 'message_delta') {
      if (j.delta?.stop_reason) stop = j.delta.stop_reason;
      if (j.usage?.output_tokens !== undefined) usage.output = j.usage.output_tokens;
    }
  }
  if (!any) throw new Error('stream ended with no content');
  const ordered = [...blocks.entries()].sort((a, b) => a[0] - b[0]).map((e) => e[1]);
  const text = ordered.filter((b) => b.type === 'text').map((b) => b.text).join('') || undefined;
  const calls: ToolCall[] = ordered
    .filter((b) => b.type === 'tool_use')
    .map((b) => {
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(b.text || '{}');
      } catch {
        args = { _unparsed: b.text };
      }
      return { id: String(b.id), name: String(b.name), args };
    });
  return { text, calls, usage, stop: calls.length ? 'tool_use' : stop === 'max_tokens' ? 'length' : 'end' };
}
