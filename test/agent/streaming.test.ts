import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { openaiProvider } from '../../src/agent/providers/openai.js';
import { anthropicProvider } from '../../src/agent/providers/anthropic.js';
import { runLoop } from '../../src/agent/core/loop.js';
import { sleep, AbortedError } from '../../src/agent/providers/http.js';
import type { Delta } from '../../src/agent/core/types.js';

function serve(handler: http.RequestListener): Promise<{ url: string; close: () => void }> {
  return new Promise((resolve) => {
    const s = http.createServer(handler).listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, close: () => s.close() }));
  });
}
const sseOut = (res: http.ServerResponse, lines: string[]) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const l of lines) res.write(`data: ${l}\n\n`);
  res.end();
};
const req = { system: 's', messages: [{ role: 'user' as const, text: 'hi' }], tools: [] };

test('openai stream: text, split tool calls, usage and thought signature', async () => {
  const srv = await serve((_q, res) =>
    sseOut(res, [
      JSON.stringify({ choices: [{ delta: { content: 'Hel' } }] }),
      JSON.stringify({ choices: [{ delta: { content: 'lo' } }] }),
      JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'bash', arguments: '{"comm' } }] } }] }),
      JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'and":"ls"}' }, extra_content: { google: { thought_signature: 'sig' } } }] } }] }),
      JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c2', function: { name: 'read', arguments: '{"path":"a"}' } }] } }] }),
      JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
      JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 40 } } }),
      '[DONE]',
    ]),
  );
  const seen: Delta[] = [];
  const p = openaiProvider({ model: 'm', baseUrl: srv.url, stream: true });
  const r = await p.complete(req, undefined, (d) => seen.push(d));
  srv.close();
  assert.equal(r.text, 'Hello');
  assert.equal(r.calls.length, 2);
  assert.deepEqual(r.calls[0]!.args, { command: 'ls' });
  assert.deepEqual(r.calls[0]!.meta, { extra_content: { google: { thought_signature: 'sig' } } });
  assert.equal(r.calls[1]!.name, 'read');
  assert.deepEqual(r.usage, { input: 60, output: 7, cacheRead: 40, cacheWrite: 0 });
  assert.equal(r.stop, 'tool_use');
  assert.deepEqual(seen.filter((d) => d.kind === 'call').map((d) => (d as { name: string }).name), ['bash', 'read']);
});

test('anthropic stream: text, tool input json, usage', async () => {
  const ev = (type: string, o: object) => JSON.stringify({ type, ...o });
  const srv = await serve((_q, res) =>
    sseOut(res, [
      ev('message_start', { message: { usage: { input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 1 } } }),
      ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }),
      ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'ok' } }),
      ev('content_block_start', { index: 1, content_block: { type: 'tool_use', id: 't1', name: 'bash' } }),
      ev('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: '{"command":' } }),
      ev('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: '"pwd"}' } }),
      ev('message_delta', { delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 20 } }),
    ]),
  );
  const p = anthropicProvider({ apiKey: 'k', model: 'm', baseUrl: srv.url, stream: true });
  const r = await p.complete(req);
  srv.close();
  assert.equal(r.text, 'ok');
  assert.deepEqual(r.calls[0], { id: 't1', name: 'bash', args: { command: 'pwd' } });
  assert.equal(r.usage.output, 20);
  assert.equal(r.usage.cacheRead, 5);
});

test('a stream that stalls is retried', async () => {
  let n = 0;
  const srv = await serve((_q, res) => {
    if (++n === 1) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'x' } }] })}\n\n`); // then goes silent
      return;
    }
    sseOut(res, [JSON.stringify({ choices: [{ delta: { content: 'done' }, finish_reason: 'stop' }] }), '[DONE]']);
  });
  const p = openaiProvider({ model: 'm', baseUrl: srv.url, stream: true, timeoutMs: 150, baseDelayMs: 10 });
  const r = await p.complete(req);
  srv.close();
  assert.equal(r.text, 'done');
  assert.equal(n, 2);
});

test('abort during a request ends the run as aborted, quickly', async () => {
  const srv = await serve(() => {
    /* never answers */
  });
  const ctl = new AbortController();
  setTimeout(() => ctl.abort(), 100);
  const t0 = Date.now();
  const r = await runLoop({ provider: openaiProvider({ model: 'm', baseUrl: srv.url }), tools: [], system: 's', task: 't', root: process.cwd(), signal: ctl.signal });
  srv.close();
  assert.equal(r.ending, 'aborted');
  assert.ok(Date.now() - t0 < 2000);
});

test('abort during retry backoff does not wait it out', async () => {
  const srv = await serve((_q, res) => {
    res.writeHead(503, { 'retry-after': '30' });
    res.end('busy');
  });
  const ctl = new AbortController();
  setTimeout(() => ctl.abort(), 100);
  const t0 = Date.now();
  const r = await runLoop({ provider: openaiProvider({ model: 'm', baseUrl: srv.url }), tools: [], system: 's', task: 't', root: process.cwd(), signal: ctl.signal });
  srv.close();
  assert.equal(r.ending, 'aborted');
  assert.ok(Date.now() - t0 < 2000);
});

test('request timeout gives up with a clear error', async () => {
  const srv = await serve(() => {});
  const p = openaiProvider({ model: 'm', baseUrl: srv.url, timeoutMs: 100, retries: 1 });
  await assert.rejects(p.complete(req), /no answer after/);
  srv.close();
});

test('sleep rejects when aborted', async () => {
  const ctl = new AbortController();
  setTimeout(() => ctl.abort(), 20);
  await assert.rejects(sleep(5000, ctl.signal), AbortedError);
});

test('cli streams progress to stderr by default', async () => {
  const { runCode } = await import('../../src/agent/index.js');
  const srv = await serve((_q, res) => sseOut(res, [JSON.stringify({ choices: [{ delta: { content: 'working on it' }, finish_reason: 'stop' }] }), '[DONE]']));
  let err = '';
  let out = '';
  const code = await runCode(['task', '--model', 'm', '--base-url', srv.url, '--no-env', '--log', `${process.env.TMPDIR ?? '/tmp'}/zs-${Date.now()}.jsonl`], { out: (x) => (out += x), err: (x) => (err += x) }, { OPENAI_API_KEY: 'k' });
  srv.close();
  assert.equal(code, 0);
  assert.match(err, /working on it/);
  assert.match(out, /working on it/);
});

test('killAllChildren stops running commands', async () => {
  const { makeShellTools, killAllChildren } = await import('../../src/agent/tools/shell.js');
  const bash = makeShellTools(false)[0]!;
  const p = bash.run({ command: 'sleep 30; echo late' }, { root: process.cwd() });
  setTimeout(() => killAllChildren(), 200);
  const t0 = Date.now();
  const r = await p;
  assert.ok(Date.now() - t0 < 5000);
  assert.doesNotMatch(r.text, /late/);
});
