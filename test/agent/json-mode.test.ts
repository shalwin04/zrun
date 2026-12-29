import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { AddressInfo } from 'node:net';
import { runCode, runLoop, scriptedProvider, zeroUsage, createJsonIo, PROTOCOL_VERSION, type ProviderResponse } from '../../src/agent/index.js';

const u = zeroUsage();
const end = (t: string): ProviderResponse => ({ text: t, calls: [], usage: u, stop: 'end' });

/** A model server: the first reply asks to run a command, the second finishes. */
async function model(command: string) {
  let n = 0;
  const srv = http.createServer((q, res) => {
    q.resume();
    q.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      const msg = n++ === 0 ? { content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command }) } }] } : { content: 'finished' };
      res.end(JSON.stringify({ choices: [{ message: msg, finish_reason: 'stop' }], usage: { prompt_tokens: 7, completion_tokens: 3 } }));
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  return { url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, close: () => srv.close() };
}

const parse = (s: string) => s.split('\n').filter(Boolean).map((l) => JSON.parse(l) as { type: string; [k: string]: any });

test('--json: events on stdout, a permission request answered over stdin, and an end record', async () => {
  const m = await model('cat .env');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zjson-'));
  try {
    const input = new PassThrough();
    let out = '';
    const done = runCode(['task', '--json', '--model', 'm', '--base-url', m.url, '--no-stream', '--no-env', '--sandbox', 'off', '--price', '1,1', '--cwd', d, '--log', path.join(d, 'l.jsonl')], { out: (s) => (out += s), err: () => {}, input }, { OPENAI_API_KEY: 'k' });
    // wait for the question, then answer it
    for (let i = 0; i < 200 && !out.includes('permission_request'); i++) await new Promise((r) => setTimeout(r, 25));
    const ask = parse(out).find((e) => e.type === 'permission_request')!;
    assert.equal(ask.kind, 'secrets');
    assert.match(ask.summary, /cat \.env/);
    input.write(JSON.stringify({ type: 'permission', id: ask.id, answer: 'yes' }) + '\n');
    const code = await done;
    assert.equal(code, 0);
    const ev = parse(out);
    assert.equal(ev[0]!.type, 'hello');
    assert.equal(ev[0]!.v, PROTOCOL_VERSION);
    const types = ev.map((e) => e.type);
    assert.ok(types.includes('usage') && types.includes('tool') && types.includes('permission_result'));
    assert.equal(ev.find((e) => e.type === 'permission_result')!.outcome, 'asked-yes');
    const tool = ev.find((e) => e.type === 'tool')!;
    assert.equal(tool.name, 'bash');
    assert.deepEqual(tool.args, { command: 'cat .env' });
    const last = ev[ev.length - 1]!;
    assert.equal(last.type, 'end');
    assert.equal(last.ending, 'done');
    assert.equal(last.calls, 2);
    assert.equal(typeof last.cost, 'number');
    // nothing but JSON lines was written
    assert.ok(out.split('\n').filter(Boolean).every((l) => l.startsWith('{')));
  } finally {
    m.close();
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test('--json: closing stdin counts every question as no', async () => {
  const m = await model('cat .env');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zjson2-'));
  try {
    const input = new PassThrough();
    input.end();
    let out = '';
    const code = await runCode(['task', '--json', '--model', 'm', '--base-url', m.url, '--no-stream', '--no-env', '--sandbox', 'off', '--cwd', d, '--log', path.join(d, 'l.jsonl')], { out: (s) => (out += s), err: () => {}, input }, { OPENAI_API_KEY: 'k' });
    assert.equal(code, 0);
    // no question is sent to a wrapper that is gone: the answer is simply no
    assert.ok(!parse(out).some((e) => e.type === 'permission_request'));
    assert.match(parse(out).find((e) => e.type === 'tool')!.text, /the user declined/);
  } finally {
    m.close();
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test('createJsonIo: message queue, abort, always, bad lines', async () => {
  const input = new PassThrough();
  const written: string[] = [];
  let aborted = 0;
  const j = createJsonIo((s) => written.push(s), input, () => aborted++);
  input.write('not json\n');
  input.write(JSON.stringify({ type: 'message', text: ' also add tests ' }) + '\n');
  input.write(JSON.stringify({ type: 'abort' }) + '\n');
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(j.inbox(), ['also add tests']);
  assert.deepEqual(j.inbox(), []);
  assert.equal(aborted, 1);
  assert.ok(written.some((w) => /ignored a line/.test(w)));
  const p = j.ask({ kind: 'install', reason: 'r', summary: 's' });
  await new Promise((r) => setTimeout(r, 20));
  const id = parse(written.join('')).find((e) => e.type === 'permission_request')!.id;
  input.write(JSON.stringify({ type: 'permission', id, answer: 'always' }) + '\n');
  assert.equal(await p, true);
  assert.equal(await j.ask({ kind: 'install', reason: 'r', summary: 's2' }), true); // remembered, no new request
  assert.equal(parse(written.join('')).filter((e) => e.type === 'permission_request').length, 1);
  j.close();
});

test('loop inbox: a message sent while running is delivered, and a finished run continues for it', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zjson3-'));
  try {
    const queue = [['first extra']];
    let polls = 0;
    const seen: string[] = [];
    const r = await runLoop({
      system: 's', task: 't', root: d, tools: [],
      inbox: () => (++polls === 2 ? (queue.shift() ?? []) : []), // arrives while the model is finishing
      provider: scriptedProvider([
        end('done once'),
        (req) => { seen.push(...req.messages.filter((m) => m.role === 'user').map((m) => (m as { text: string }).text)); return end('done twice'); },
      ]),
    });
    assert.equal(r.ending, 'done');
    assert.equal(r.calls, 2);
    assert.deepEqual(seen, ['t', 'first extra']);
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});
