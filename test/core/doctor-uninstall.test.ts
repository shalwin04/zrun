import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setConfig } from '../../src/core/config.js';
import { doctor, MIN_CLAUDE, olderThan, parseVersion, removeStaleBlocks, renderChecks, staleBlocks } from '../../src/doctor.js';
import { upsertBlock } from '../../src/handoff/managed-block.js';
import { footprint, uninstall } from '../../src/uninstall.js';

function sandbox() {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zldoc-')));
  process.env.ZRUN_HOME = path.join(tmp, 'home');
  process.env.ZRUN_SOCKET = path.join(tmp, 'd.sock');
  process.env.ZRUN_TMUX_SOCKET = path.join(tmp, 't.sock');
  const proj = path.join(tmp, 'proj');
  fs.mkdirSync(path.join(proj, '.git'), { recursive: true });
  return { tmp, proj };
}

test('stale blocks are found and removed without touching the developer\'s own text', () => {
  const { tmp, proj } = sandbox();
  const mine = '# My rules\nUse tabs.\n';
  fs.writeFileSync(path.join(proj, 'CLAUDE.md'), upsertBlock(mine, 'handoff text'));
  fs.writeFileSync(path.join(proj, 'AGENTS.md'), upsertBlock('', 'handoff text'));
  assert.equal(staleBlocks(proj).length, 2);
  const done = removeStaleBlocks(proj);
  assert.equal(done.length, 2);
  assert.equal(fs.readFileSync(path.join(proj, 'CLAUDE.md'), 'utf8').trim(), mine.trim());
  assert.equal(fs.readFileSync(path.join(proj, 'AGENTS.md'), 'utf8'), '');
  assert.equal(staleBlocks(proj).length, 0);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('init footprint says what is stored and that global agent settings are not edited', () => {
  const { tmp, proj } = sandbox();
  const f = footprint(proj);
  const text = f.items.map((i) => `${i.where} ${i.what}`).join('\n');
  assert.match(text, /\.zrun/);
  assert.match(text, /CLAUDE\.md/);
  assert.match(text, /does not edit your global/);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('uninstall: blocks by default; project settings with --project; everything with --all', async () => {
  const { tmp, proj } = sandbox();
  fs.writeFileSync(path.join(proj, 'AGENTS.md'), upsertBlock('keep me\n', 'x'));
  fs.mkdirSync(path.join(proj, '.zrun'));
  fs.writeFileSync(path.join(proj, '.zrun', 'config.json'), '{}');
  setConfig('review.mode', 'turn', 'global', proj); // creates the data directory

  let r = await uninstall(proj, {});
  assert.equal(r.blocksRemoved.length, 1);
  assert.ok(fs.existsSync(path.join(proj, '.zrun')), 'project settings are kept by default');
  assert.ok(fs.existsSync(process.env.ZRUN_HOME!), 'data is kept by default');
  assert.equal(fs.readFileSync(path.join(proj, 'AGENTS.md'), 'utf8').trim(), 'keep me');

  r = await uninstall(proj, { project: true });
  assert.equal(r.projectDirRemoved, true);
  assert.ok(fs.existsSync(process.env.ZRUN_HOME!));

  r = await uninstall(proj, { all: true });
  assert.equal(r.dataRemoved, true);
  assert.ok(!fs.existsSync(path.join(tmp, 'home')));
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('doctor reports the environment and flags a leftover block', async () => {
  const { tmp, proj } = sandbox();
  fs.writeFileSync(path.join(proj, 'CLAUDE.md'), upsertBlock('', 'x'));
  const checks = await doctor(proj);
  const by = (n: string) => checks.find((c) => c.name === n)!;
  assert.equal(by('node').status, 'ok');
  assert.equal(by('data directory').status, 'ok');
  assert.equal(by('instruction files').status, 'warn');
  assert.equal(by('review').status, 'ok');
  assert.match(renderChecks(checks), /instruction files/);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('version compare: parse the first x.y.z, older means below the minimum', () => {
  assert.deepEqual(parseVersion('2.1.23 (Claude Code)'), [2, 1, 23]);
  assert.equal(parseVersion('no version'), null);
  assert.equal(olderThan([2, 1, 23], MIN_CLAUDE), true);
  assert.equal(olderThan([2, 1, 345], MIN_CLAUDE), false);
  assert.equal(olderThan([2, 2, 0], MIN_CLAUDE), false);
  assert.equal(olderThan([1, 9, 999], MIN_CLAUDE), true);
});

test('doctor: an old Claude Code warns, a current one and an installed Codex are ok', async () => {
  const { tmp, proj } = sandbox();
  const bin = path.join(tmp, 'bin');
  fs.mkdirSync(bin);
  const fake = (name: string, version: string) => {
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "${version}"; else echo "--settings --mcp-config --append-system-prompt"; fi\n`, { mode: 0o755 });
  };
  const savedPath = process.env.PATH;
  try {
    process.env.PATH = `${bin}:${savedPath}`;
    fake('claude', '2.1.23 (Claude Code)');
    fake('codex', 'codex-cli 0.1.0');
    let checks = await doctor(proj);
    assert.equal(checks.find((c) => c.name === 'claude')!.status, 'warn');
    assert.match(checks.find((c) => c.name === 'claude')!.detail, /older than 2\.1\.345/);
    assert.equal(checks.find((c) => c.name === 'codex')!.status, 'ok');
    fake('claude', '2.1.347 (Claude Code)');
    checks = await doctor(proj);
    assert.equal(checks.find((c) => c.name === 'claude')!.status, 'ok');
  } finally {
    process.env.PATH = savedPath;
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
