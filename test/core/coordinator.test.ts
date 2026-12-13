import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Coordinator, DEFAULTS } from '../../src/core/coordinator.js';
import { MemoryStore } from '../../src/storage/store.js';
import { validateState } from '../../src/core/state.js';

function setup() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zl-')));
  fs.mkdirSync(path.join(root, '.git'));
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'one');
  let t = 1_000_000;
  const co = new Coordinator(new MemoryStore(), () => t, DEFAULTS);
  const mk = (agent: string) => co.register({ agent, cwd: root, root, projectId: 'p1' });
  return { root, co, mk, advance: (ms: number) => (t += ms), file: path.join(root, 'src', 'a.ts') };
}

test('second agent is blocked from a claimed file', () => {
  const { co, mk, file } = setup();
  const a = mk('claude');
  const b = mk('codex');
  assert.equal(co.checkEdit(a, file).allow, true);
  const r = co.checkEdit(b, file);
  assert.equal(r.allow, false);
  assert.match((r as any).reason, /claude#/);
});

test('directory claim covers files inside it', () => {
  const { co, mk, file } = setup();
  const a = mk('claude');
  const b = mk('codex');
  assert.equal(co.claim(a, 'src').ok, true);
  assert.equal(co.checkEdit(b, file).allow, false);
});

test('claims expire and release frees them', () => {
  const { co, mk, file, advance } = setup();
  const a = mk('claude');
  const b = mk('codex');
  co.checkEdit(a, file);
  advance(DEFAULTS.agentLeaseMs + 1);
  assert.equal(co.checkEdit(b, file).allow, true);
  co.release(b);
  assert.equal(co.activeClaims('p1').length, 0);
});

test('stale read is rejected until the file is read again', () => {
  const { co, mk, file } = setup();
  const a = mk('claude');
  co.recordRead(a, file);
  fs.writeFileSync(file, 'two');
  const r = co.checkEdit(a, file);
  assert.equal(r.allow, false);
  co.recordRead(a, file);
  assert.equal(co.checkEdit(a, file).allow, true);
});

test('human save creates a hold; agent echo does not', () => {
  const { co, mk, root, file, advance } = setup();
  const a = mk('claude');
  fs.writeFileSync(file, 'human');
  assert.equal(co.humanSave('p1', root, file), true);
  const r = co.checkEdit(a, file);
  assert.equal(r.allow, false);
  assert.match((r as any).reason, /developer/);
  advance(DEFAULTS.humanLeaseMs + 1);
  assert.equal(co.checkEdit(a, file).allow, true);
  fs.writeFileSync(file, 'agent wrote');
  co.recordEdit(a, file);
  assert.equal(co.humanSave('p1', root, file), false);
});

test('dead sessions are swept with their claims', () => {
  const { co, mk, file, advance } = setup();
  const a = mk('claude');
  co.checkEdit(a, file);
  advance(DEFAULTS.sessionTimeoutMs + 1);
  assert.deepEqual(co.sweep(), [a.id]);
  assert.equal(co.activeClaims('p1').length, 0);
});

test('validateState', () => {
  assert.equal(validateState({}).ok, false);
  const ok = validateState({ goal: 'g', status: 'in_progress', plan: [{ step: 's', state: 'todo' }], next_action: 'n' });
  assert.equal(ok.ok, true);
});
