import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { priceOf, readUsage, transcriptSize } from '../../src/core/usage.js';
import { renderReport, summarize } from '../../src/runlog/report.js';

const line = (id: string, usage: Record<string, number>, model = 'claude-opus-5-5') => JSON.stringify({ type: 'assistant', requestedModel: model, message: { id, model, usage } }) + '\n';

test('usage is read from the transcript between two offsets, each message counted once, prefix = the first call', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zlu-'));
  process.env.ZRUN_HOME = path.join(dir, 'home');
  const f = path.join(dir, 't.jsonl');
  fs.writeFileSync(f, line('old', { input_tokens: 999, output_tokens: 999 }));
  const from = transcriptSize(f)!;
  fs.appendFileSync(f, JSON.stringify({ type: 'user', message: { content: 'go' } }) + '\n');
  fs.appendFileSync(f, line('m1', { input_tokens: 10, cache_creation_input_tokens: 1000, cache_read_input_tokens: 5000, output_tokens: 20 }));
  fs.appendFileSync(f, line('m1', { input_tokens: 10, cache_creation_input_tokens: 1000, cache_read_input_tokens: 5000, output_tokens: 50 })); // same message, grown
  fs.appendFileSync(f, line('m2', { input_tokens: 5, cache_read_input_tokens: 6000, output_tokens: 100 }));
  fs.appendFileSync(f, '{"type":"assistant","message":{"usage":'); // a half-written line is ignored
  const u = readUsage(f, from)!;
  assert.equal(u.calls, 2);
  assert.equal(u.input, 15);
  assert.equal(u.cacheWrite, 1000);
  assert.equal(u.cacheRead, 11000);
  assert.equal(u.output, 150);
  assert.equal(u.prefix, 6010, 'what the first call sent');
  assert.ok(u.usd > 0);
  assert.equal(readUsage(f, transcriptSize(f)!), undefined, 'nothing new');
  assert.equal(readUsage(path.join(dir, 'nope'), 0), undefined);
});

test('price: cache reads are cheap, unknown models are free, prices.json overrides', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zlu-'));
  process.env.ZRUN_HOME = path.join(dir, 'home');
  const u = { input: 1_000_000, cacheWrite: 0, cacheRead: 1_000_000, output: 0 };
  assert.equal(priceOf('claude-sonnet-4', u), 3 + 0.3);
  assert.equal(priceOf('some-local-model', u), 0);
  fs.mkdirSync(process.env.ZRUN_HOME, { recursive: true });
  fs.writeFileSync(path.join(process.env.ZRUN_HOME, 'prices.json'), JSON.stringify({ 'local-model': [1, 2] }));
  assert.equal(priceOf('some-local-model', u), 1.1);
});

test('report: tokens by role and the zrun tax', () => {
  const ev = (role: string, tokens: number, usd: number) => ({ t: 1, kind: 'usage' as const, label: 'x', role, model: 'm', calls: 2, input: tokens, cacheWrite: 0, cacheRead: 0, output: 0, prefix: tokens / 2, usd });
  const r = summarize([{ t: 0, kind: 'session' as const, agent: 'claude', role: 'builder', label: 'x' }, ev('builder', 1000, 1), ev('reviewer', 300, 0.3), ev('tester', 200, 0.2)]);
  assert.equal(r.usage.length, 3);
  assert.equal(Math.round(r.tax!.tokenRatio * 100), 50);
  assert.match(renderReport(r), /zrun tax: reviewer and tester use 50%/);
  assert.match(renderReport(summarize([])), /no runs recorded/);
});
