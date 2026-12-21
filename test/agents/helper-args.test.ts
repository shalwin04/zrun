import { test } from 'node:test';
import assert from 'node:assert/strict';
import { helperClaudeArgs } from '../../src/agents/run.js';
import { DEFAULT_CONFIG, parseValue, sanitize, configKeys } from '../../src/core/config.js';

const cfg = (over: any = {}) => ({
  review: { ...DEFAULT_CONFIG.review, ...(over.review ?? {}) },
  tester: { ...DEFAULT_CONFIG.tester, ...(over.tester ?? {}) },
  helpers: { ...DEFAULT_CONFIG.helpers, ...(over.helpers ?? {}) },
});

test('builders get no extra flags', () => {
  assert.deepEqual(helperClaudeArgs('builder', cfg({ review: { model: 'haiku' } })), []);
});

test('helpers are lean by default and use the default model', () => {
  assert.deepEqual(helperClaudeArgs('reviewer', cfg()), ['--strict-mcp-config']);
  assert.deepEqual(helperClaudeArgs('tester', cfg()), ['--strict-mcp-config']);
});

test('each helper takes its own model; lean can be turned off', () => {
  const c = cfg({ review: { model: 'sonnet' }, tester: { model: 'haiku' }, helpers: { lean: 'off' } });
  assert.deepEqual(helperClaudeArgs('reviewer', c), ['--model', 'sonnet']);
  assert.deepEqual(helperClaudeArgs('tester', c), ['--model', 'haiku']);
});

test('helpers.tools lean gives each helper a small built-in tool set', () => {
  const c = cfg({ helpers: { lean: 'off', tools: 'lean' } });
  assert.deepEqual(helperClaudeArgs('reviewer', c), ['--tools', 'Read,Grep,Glob,Bash']);
  assert.deepEqual(helperClaudeArgs('tester', c), ['--tools', 'Read,Grep,Glob,Bash,Edit,Write']);
  assert.deepEqual(helperClaudeArgs('builder', c), []);
});

test('model settings are validated and sanitized', () => {
  assert.equal(parseValue('tester.model', 'haiku'), 'haiku');
  assert.equal(parseValue('review.model', 'claude-sonnet-4-6[1m]'), 'claude-sonnet-4-6[1m]');
  assert.equal(parseValue('tester.model', ''), '');
  assert.throws(() => parseValue('tester.model', 'a b; rm -rf /'));
  assert.deepEqual(sanitize({ tester: { model: 'x y' }, helpers: { lean: 'off' } }), { tester: {}, helpers: { lean: 'off' } });
  assert.ok(configKeys().includes('review.model') && configKeys().includes('helpers.lean') && configKeys().includes('helpers.tools'));
});
