import http from 'node:http';

/**
 * A scripted stand-in for the Anthropic Messages API, so the real `claude` binary can run whole
 * turns (tool calls, hooks, MCP) without a login or a model. Each main request gets the next step;
 * helper requests (titles, summaries: few tools) get a plain "ok".
 */
export type Block = { type: 'text'; text: string } | { type: 'tool_use'; name: string; input: Record<string, unknown> };
export type Step = Block[] | ((req: any) => Block[]);
/** Either a fixed list of steps, or one function that decides every reply from the request (role routing). */
export type Script = Step[] | ((req: any, n: number) => Block[]);

export interface MockApi {
  url: string;
  /** Main-loop requests the agent made, in order. */
  requests: any[];
  close: () => Promise<void>;
}

export async function startMockApi(steps: Script): Promise<MockApi> {
  let n = 0;
  const requests: any[] = [];
  const sse = (res: http.ServerResponse, ev: string, d: unknown) => res.write(`event: ${ev}\ndata: ${JSON.stringify(d)}\n\n`);
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      let j: any = {};
      try {
        j = JSON.parse(body);
      } catch {
        /* not json */
      }
      if (!req.url?.startsWith('/v1/messages') || req.url.includes('count_tokens')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ input_tokens: 10 }));
      }
      const main = (j.tools ?? []).length > 3;
      let blocks: Block[] = [{ type: 'text', text: 'ok' }];
      if (main) {
        requests.push(j);
        if (typeof steps === 'function') blocks = steps(j, n++);
        else {
          const s = steps[Math.min(n++, steps.length - 1)]!;
          blocks = typeof s === 'function' ? s(j) : s;
        }
      }
      const stop = blocks.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn';
      const id = `toolu_${n}_`;
      const content = blocks.map((b, i) => (b.type === 'tool_use' ? { ...b, id: id + i } : b));
      if (!j.stream) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ id: `m${n}`, type: 'message', role: 'assistant', model: j.model, content, stop_reason: stop, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }));
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      sse(res, 'message_start', { type: 'message_start', message: { id: `m${n}`, type: 'message', role: 'assistant', model: j.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } });
      content.forEach((b: any, i) => {
        if (b.type === 'text') {
          sse(res, 'content_block_start', { type: 'content_block_start', index: i, content_block: { type: 'text', text: '' } });
          sse(res, 'content_block_delta', { type: 'content_block_delta', index: i, delta: { type: 'text_delta', text: b.text } });
        } else {
          sse(res, 'content_block_start', { type: 'content_block_start', index: i, content_block: { type: 'tool_use', id: b.id, name: b.name, input: {} } });
          sse(res, 'content_block_delta', { type: 'content_block_delta', index: i, delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input) } });
        }
        sse(res, 'content_block_stop', { type: 'content_block_stop', index: i });
      });
      sse(res, 'message_delta', { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 5 } });
      sse(res, 'message_stop', { type: 'message_stop' });
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}`, requests, close: () => new Promise<void>((r) => (server.closeAllConnections?.(), server.close(() => r()))) };
}

/** Every tool_result text the agent received so far, newest last. */
export function toolResults(requests: any[]): string[] {
  const last = requests[requests.length - 1];
  const out: string[] = [];
  for (const m of last?.messages ?? []) {
    if (!Array.isArray(m.content)) continue;
    for (const c of m.content) {
      if (c.type !== 'tool_result') continue;
      out.push(typeof c.content === 'string' ? c.content : (c.content ?? []).map((x: any) => x.text ?? '').join('\n'));
    }
  }
  return out;
}

/** Text the harness put in front of the agent as user messages (hook feedback, prompts). */
export function userTexts(requests: any[]): string[] {
  const last = requests[requests.length - 1];
  const out: string[] = [];
  for (const m of last?.messages ?? []) {
    if (m.role !== 'user') continue;
    if (typeof m.content === 'string') out.push(m.content);
    else for (const c of m.content ?? []) if (c.type === 'text') out.push(c.text);
  }
  return out;
}

const textOf = (c: any): string => (typeof c === 'string' ? c : (c ?? []).map((x: any) => (x.type === 'text' ? x.text : x.type === 'tool_result' ? textOf(x.content) : '')).join('\n'));

/** What the agent was just told: the text of the last user message (prompt, hook feedback or tool results). */
export function lastUserText(req: any): string {
  const m = [...(req.messages ?? [])].reverse().find((x: any) => x.role === 'user');
  return m ? textOf(m.content) : '';
}

/** Name of the tool whose result is the last message, if it is one. */
export function lastToolName(req: any): string | undefined {
  const msgs = req.messages ?? [];
  const last = msgs[msgs.length - 1];
  const res = Array.isArray(last?.content) ? last.content.find((c: any) => c.type === 'tool_result') : undefined;
  if (!res) return undefined;
  for (const m of [...msgs].reverse()) for (const c of Array.isArray(m.content) ? m.content : []) if (c.type === 'tool_use' && c.id === res.tool_use_id) return c.name;
  return undefined;
}

export const systemText = (req: any): string => (typeof req.system === 'string' ? req.system : (req.system ?? []).map((x: any) => x.text ?? '').join('\n'));
