import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { AddressInfo } from 'node:net';
import { runCode } from '../../src/agent/index.js';
import { lineHub, steerLines } from '../../src/agent/chat.js';

type Msg = { content: string | null; tool_calls?: unknown[] };
const bash = (command: string): Msg => ({ content: null, tool_calls: [{ id: `c${Math.random()}`, type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command }) } }] });

/** A model server that answers from a script and keeps what it was sent. */
async function model(script: Msg[]) {
  const bodies: Array<{ model?: string; messages: Array<{ role: string; content?: unknown }> }> = [];
  let n = 0;
  const srv = http.createServer((q, res) => {
    let b = '';
    q.on('data', (d) => (b += d));
    q.on('end', () => {
      bodies.push(JSON.parse(b));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: script[Math.min(n++, script.length - 1)], finish_reason: 'stop' }], usage: { prompt_tokens: 7, completion_tokens: 3 } }));
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  return { url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, bodies, close: () => srv.close() };
}

const until = async (f: () => boolean, ms = 8000) => {
  for (let i = 0; i < ms / 20 && !f(); i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(f(), 'timed out waiting');
};
const text = (m: { content?: unknown }) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content));
const seen = (b: { messages: Array<{ content?: unknown }> }) => b.messages.map(text).join('\n');

function start(url: string, d: string, extra: string[] = []) {
  const input = new PassThrough();
  let err = '';
  let out = '';
  const done = runCode(['--chat', '--model', 'm', '--base-url', url, '--no-stream', '--no-env', '--sandbox', 'off', '--cwd', d, '--log', path.join(d, 'l.jsonl'), ...extra], { out: (s) => (out += s), err: (s) => (err += s), input }, { OPENAI_API_KEY: 'k' });
  return { input, done, err: () => err, out: () => out };
}

test('chat: the conversation carries from one message to the next, /exit leaves', async () => {
  const m = await model([{ content: 'one' }, { content: 'two' }]);
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zchat-'));
  try {
    const c = start(m.url, d);
    await until(() => c.err().includes('> '));
    c.input.write('hello there\n');
    await until(() => c.err().includes('1 calls'));
    c.input.write('and now this\n');
    await until(() => m.bodies.length === 2 && c.err().split('1 calls').length === 3);
    c.input.write('/exit\n');
    assert.equal(await c.done, 0);
    const second = seen(m.bodies[1]!);
    assert.match(second, /hello there/);
    assert.match(second, /one/);
    assert.match(second, /and now this/);
    assert.match(c.out(), /one/); // --no-stream prints each answer
    assert.match(c.out(), /two/);
    // the log can be resumed with every turn in it
    const { stateFromLog } = await import('../../src/agent/core/resume.js');
    const { readEvents } = await import('../../src/agent/index.js');
    const st = stateFromLog(readEvents(path.join(d, 'l.jsonl')), 'verify');
    assert.ok(typeof st !== 'string');
    assert.deepEqual((st as { messages: Array<{ role: string; text?: string }> }).messages.filter((x) => x.role === 'user').map((x) => x.text), ['hello there', 'and now this']);
  } finally {
    m.close();
  }
});

test('chat: a line typed while the agent works reaches it at its next step', async () => {
  const m = await model([bash('sleep 0.4'), { content: 'adjusted' }]);
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zchat-'));
  try {
    const c = start(m.url, d, ['first task']);
    await until(() => m.bodies.length === 1); // the command is running now
    c.input.write('also mention the weather\n\n');
    await until(() => c.err().includes('2 calls'));
    assert.match(seen(m.bodies[1]!), /also mention the weather/);
    c.input.write('/exit\n');
    await c.done;
  } finally {
    m.close();
  }
});

test('chat: a permission question is answered at the prompt, not by a message already typed', async () => {
  const m = await model([bash('cat .env'), { content: 'done' }]);
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zchat-'));
  try {
    const c = start(m.url, d, ['read the env']);
    await until(() => c.err().includes('[y]es'));
    c.input.write('y\n');
    await until(() => c.err().includes('2 calls'));
    assert.match(seen(m.bodies[1]!), /tool|cat \.env|No such file|ENOENT|\[exit/i);
    c.input.write('/exit\n');
    await c.done;
  } finally {
    m.close();
  }
});

test('chat: a turn that is stopped leaves the prompt open; --chat with --json is refused', async () => {
  const m = await model([bash('sleep 5'), { content: 'x' }]);
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zchat-'));
  try {
    const c = start(m.url, d, ['long job']);
    await until(() => m.bodies.length === 1);
    await new Promise((r) => setTimeout(r, 200));
    c.input.write('/stop\n');
    await until(() => /aborted/.test(c.err()));
    await until(() => c.err().endsWith('> '));
    c.input.write('/exit\n');
    assert.equal(await c.done, 0);
  } finally {
    m.close();
  }
  let err = '';
  assert.equal(await runCode(['--chat', '--json', '--model', 'm'], { out: () => {}, err: (s) => (err += s) }, { OPENAI_API_KEY: 'k' }), 2);
  assert.match(err, /--chat is for people/);
});

test('lineHub: fresh() ignores lines that were already waiting; steerLines drops blanks and handles /stop', async () => {
  const input = new PassThrough();
  const h = lineHub(input);
  input.write('early\n');
  await new Promise((r) => setTimeout(r, 30));
  const f = h.fresh();
  input.write('answer\n');
  assert.equal(await f, 'answer');
  assert.deepEqual(h.drain(), ['early']);
  let stopped = 0;
  assert.deepEqual(steerLines(['', ' a ', '/stop', 'b'], () => stopped++), ['a', 'b']);
  assert.equal(stopped, 1);
  h.close();
  assert.equal(await h.next(), null);
});

test('chat: /model and /provider switch the model between messages and keep the conversation', async () => {
  const m = await model([{ content: 'one' }, { content: 'two' }, { content: 'three' }]);
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zchat-'));
  try {
    const c = start(m.url, d);
    await until(() => c.err().includes('> '));
    c.input.write('first\n');
    await until(() => c.err().includes('1 calls'));
    c.input.write('/model other-model\n');
    await until(() => c.err().includes('now using'));
    c.input.write('second\n');
    await until(() => m.bodies.length === 2 && c.err().split('1 calls').length === 3);
    assert.equal(m.bodies[0]!.model, 'm');
    assert.equal(m.bodies[1]!.model, 'other-model');
    assert.match(seen(m.bodies[1]!), /first/);
    c.input.write('/provider nope\n');
    await until(() => c.err().includes('not switched'));
    c.input.write('/price 1,2\n');
    await until(() => c.err().includes('price set'));
    c.input.write('/exit\n');
    assert.equal(await c.done, 0);
  } finally {
    m.close();
  }
});
