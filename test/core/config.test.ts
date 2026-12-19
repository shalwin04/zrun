import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DEFAULT_CONFIG, getConfigValue, loadConfig, parseValue, sanitize, setConfig } from '../../src/core/config.js';
import { applyDefaults } from '../../src/setup.js';

function sandbox() {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zlcfg-')));
  process.env.ZRUN_HOME = path.join(tmp, 'home');
  delete process.env.ZRUN_REVIEW;
  const proj = path.join(tmp, 'proj');
  fs.mkdirSync(path.join(proj, '.git'), { recursive: true });
  return { tmp, proj };
}

test('defaults when nothing is configured', () => {
  const { tmp, proj } = sandbox();
  assert.deepEqual(loadConfig(proj), DEFAULT_CONFIG);
  assert.equal(DEFAULT_CONFIG.review.mode, 'manual');
  assert.equal(DEFAULT_CONFIG.review.reviewer, 'same');
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('precedence: env over project over global over default', () => {
  const { tmp, proj } = sandbox();
  setConfig('review.mode', 'turn', 'global', proj);
  assert.equal(loadConfig(proj).review.mode, 'turn');
  setConfig('review.mode', 'commit', 'project', proj);
  assert.equal(loadConfig(proj).review.mode, 'commit');
  assert.equal(loadConfig(proj, { ZRUN_REVIEW: 'off' } as any).review.mode, 'off');
  // an invalid env value is ignored
  assert.equal(loadConfig(proj, { ZRUN_REVIEW: 'bogus' } as any).review.mode, 'commit');
  // other keys keep their defaults
  assert.equal(loadConfig(proj).review.maxRounds, 2);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('validation rejects bad values and unknown keys', () => {
  assert.throws(() => parseValue('review.mode', 'sometimes'), /must be one of/);
  assert.throws(() => parseValue('review.maxRounds', '0'), /whole number/);
  assert.throws(() => parseValue('review.maxRounds', 'x'), /whole number/);
  assert.throws(() => parseValue('nope.key', '1'), /unknown setting/);
  assert.equal(parseValue('review.maxPerHour', '12'), 12);
});

test('a corrupt or hostile config file never breaks loading', () => {
  const { tmp, proj } = sandbox();
  fs.mkdirSync(path.join(proj, '.zrun'), { recursive: true });
  fs.writeFileSync(path.join(proj, '.zrun', 'config.json'), '{not json');
  assert.deepEqual(loadConfig(proj), DEFAULT_CONFIG);
  fs.writeFileSync(path.join(proj, '.zrun', 'config.json'), JSON.stringify({ review: { mode: 'rm -rf', maxRounds: 999, minLines: 5, extra: 1 } }));
  const c = loadConfig(proj);
  assert.equal(c.review.mode, 'manual');
  assert.equal(c.review.maxRounds, 2);
  assert.equal(c.review.minLines, 5);
  assert.deepEqual(sanitize({ review: 'x' }), {});
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('setConfig keeps other keys and getConfigValue reads them', () => {
  const { tmp, proj } = sandbox();
  setConfig('review.mode', 'turn', 'global', proj);
  setConfig('review.strictness', 'all', 'global', proj);
  const c = loadConfig(proj);
  assert.equal(getConfigValue(c, 'review.mode'), 'turn');
  assert.equal(getConfigValue(c, 'review.strictness'), 'all');
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('non-interactive setup writes the defaults', () => {
  const { tmp, proj } = sandbox();
  applyDefaults(proj);
  const saved = JSON.parse(fs.readFileSync(path.join(tmp, 'home', 'config.json'), 'utf8'));
  assert.equal(saved.review.mode, 'manual');
  assert.equal(saved.review.reviewer, 'same');
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
