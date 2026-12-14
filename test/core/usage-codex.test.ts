import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { readUsage, totalTokens } from '../../src/core/usage.js';

test("Codex: a turn's tokens are read from the rollout's token_count events, appended after the turn began", () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'zlcu-')), 'rollout.jsonl');
  const ev = (last: Record<string, number>) => JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: last } } });
  fs.writeFileSync(f, ev({ input_tokens: 999, cached_input_tokens: 0, output_tokens: 999 }) + '\n'); // an earlier turn
  const from = fs.statSync(f).size;
  fs.appendFileSync(f, JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-x' } }) + '\n');
  fs.appendFileSync(f, ev({ input_tokens: 1000, cached_input_tokens: 800, output_tokens: 50 }) + '\n');
  fs.appendFileSync(f, ev({ input_tokens: 1200, cached_input_tokens: 1000, output_tokens: 70 }) + '\n');
  const u = readUsage(f, from)!;
  assert.equal(u.calls, 2);
  assert.equal(u.model, 'gpt-x');
  assert.equal(u.input, 400); // 200 + 200 uncached
  assert.equal(u.cacheRead, 1800);
  assert.equal(u.output, 120);
  assert.equal(u.prefix, 1000, 'what the first call sent');
  assert.equal(totalTokens(u), 2320);
  assert.equal(u.usd, 0, 'no default price for this model');
});
