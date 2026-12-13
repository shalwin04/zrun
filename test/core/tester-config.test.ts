import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { QUESTIONS } from '../../src/setup.js';

const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/cli.js');

test('the tester can be configured: setup asks, "zrun tester" and "zrun config tester" set it', () => {
  assert.ok(QUESTIONS.some((q) => q.key === 'tester.mode'), 'the setup wizard asks about the tester');
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zltc-')));
  const env = { ...process.env, ZRUN_HOME: path.join(tmp, 'h'), ZRUN_NO_SETUP: '1' };
  const run = (...a: string[]) => spawnSync(process.execPath, [cli, ...a], { cwd: tmp, env, encoding: 'utf8' });
  assert.match(run('tester').stdout, /tester: off/);
  assert.match(run('tester', 'auto').stdout, /tester = auto/);
  assert.match(run('tester').stdout, /tester: auto/);
  assert.match(run('config', 'tester', 'off').stdout, /tester\.mode = off/);
  assert.equal(run('tester', 'sometimes').status, 2);
});
