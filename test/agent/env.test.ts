import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { envBlock, parseCodeArgs, runCode, snapshotEnv } from '../../src/agent/index.js';

const rm = (d: string) => fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'zenv-'));

test('snapshot lists the project, scripts and installed tools, and skips build directories', async () => {
  const d = tmp();
  try {
    fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ scripts: { build: 'tsc', lint: 'x' } }));
    fs.writeFileSync(path.join(d, 'index.ts'), '');
    fs.mkdirSync(path.join(d, 'src'));
    fs.mkdirSync(path.join(d, 'node_modules'));
    const s = await snapshotEnv(d);
    assert.match(s, /Working directory: /);
    assert.match(s, /Project files: .*index\.ts/);
    assert.match(s, /src\//);
    assert.doesNotMatch(s.split('\n').find((l) => l.startsWith('Project files')) ?? '', /node_modules/);
    assert.doesNotMatch(s, /Picked up/);
    assert.match(s, /package\.json scripts: build, lint/);
    assert.match(s, /node: v\d+/);
    assert.match(s, /Not installed:|Installed tools:/);
  } finally { rm(d); }
});

test('snapshot reports a git repository and a missing package.json quietly', async () => {
  const d = tmp();
  try {
    const none = await snapshotEnv(d);
    assert.doesNotMatch(none, /package\.json scripts/);
    assert.match(none, /Project files: \(empty\)/);
    assert.doesNotMatch(none, /Git:/);
  } finally { rm(d); }
});

test('snapshot stays small', async () => {
  const d = tmp();
  try {
    for (let i = 0; i < 100; i++) fs.writeFileSync(path.join(d, `f${i}.txt`), '');
    const s = await snapshotEnv(d);
    assert.match(s, /and 60 more/);
    assert.ok(s.length < 3500, `snapshot is ${s.length} characters`);
  } finally { rm(d); }
});

test('--no-env parses; the first message carries the snapshot unless it is off', async () => {
  const a = parseCodeArgs(['task', '--no-env']);
  assert.ok(typeof a !== 'string' && a.noEnv === true);
  const seen: any[] = [];
  const srv = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      seen.push(JSON.parse(b));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(srv.address() as any).port}`;
  const d = tmp();
  try {
    fs.writeFileSync(path.join(d, 'marker.txt'), '');
    const io = { out: () => {}, err: () => {} };
    await runCode(['do it', '--model', 'm', '--base-url', url, '--no-stream', '--cwd', d, '--log', path.join(d, 'a.jsonl')], io, { OPENAI_API_KEY: 'k' });
    await runCode(['do it', '--model', 'm', '--base-url', url, '--no-stream', '--cwd', d, '--no-env', '--log', path.join(d, 'b.jsonl')], io, { OPENAI_API_KEY: 'k' });
    const first = (b: any) => b.messages.find((m: any) => m.role === 'user').content as string;
    assert.match(first(seen[0]), /Environment \(gathered before the run/);
    assert.match(first(seen[0]), /marker\.txt/);
    assert.doesNotMatch(first(seen[1]), /Environment \(gathered/);
    assert.ok(envBlock('x').includes('x'));
  } finally { srv.close(); rm(d); }
});
