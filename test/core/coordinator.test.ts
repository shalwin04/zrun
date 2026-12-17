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

// Pins the claim behaviour that must not change when claims move onto the lease store.
test('claims: same owner re-claims to extend and update intent; an explicit claim makes an auto one sticky; release counts', () => {
  const { co, mk, advance } = setup();
  const a = mk('claude');
  const first = co.claim(a, 'src/a.ts', 'one', 60_000, true) as any;
  assert.equal(first.ok, true);
  assert.equal(first.claim.auto, true);
  advance(30_000);
  const again = co.claim(a, 'src/a.ts', 'two', 60_000, false) as any;
  assert.equal(again.ok, true);
  assert.equal(again.claim.auto, false);
  assert.equal(again.claim.intent, 'two');
  assert.equal(co.activeClaims('p1').length, 1, 'still one claim');
  assert.equal(co.activeClaims('p1')[0]!.expiresAt, 1_000_000 + 30_000 + 60_000, 'expiry moved');
  assert.deepEqual(co.releaseAuto(a), [], 'sticky: not freed at turn end');
  assert.equal(co.release(a, 'src/a.ts'), 1);
  assert.equal(co.release(a, 'src/a.ts'), 0);
});

test('claims: a file claim blocks its directory and the reverse, for other sessions only', () => {
  const { co, mk } = setup();
  const a = mk('claude');
  const b = mk('codex');
  assert.equal(co.claim(a, 'src/a.ts').ok, true);
  const r = co.claim(b, 'src') as any;
  assert.equal(r.ok, false);
  assert.match(r.heldBy.label, /claude#/);
  assert.equal(co.claim(a, 'src').ok, true, 'the owner may widen its own claim');
  assert.equal(co.claim(b, 'src/a.ts').ok, false);
});

test('claims: ending a session frees its claims, forceRelease frees anyone\'s, claims in other projects are separate', () => {
  const { root, co, mk } = setup();
  const a = mk('claude');
  const other = co.register({ agent: 'codex', cwd: root, root, projectId: 'p2' });
  assert.equal(co.claim(a, 'src/a.ts').ok, true);
  assert.equal(co.claim(other, 'src/a.ts').ok, true, 'a different project does not clash');
  assert.equal(co.activeClaims('p1').length, 1);
  assert.equal(co.activeClaims().length, 2);
  co.end(a.id);
  assert.equal(co.activeClaims('p1').length, 0);
  assert.equal(co.forceRelease('p2', 'src/a.ts'), 1);
  assert.equal(co.activeClaims().length, 0);
});

test('claims: a developer hold and an agent claim on the same file can both exist; the claim outlives the hold', () => {
  const { root, co, mk, advance, file } = setup();
  const a = mk('claude');
  assert.equal(co.claim(a, 'src/a.ts', 'editing').ok, true);
  fs.writeFileSync(file, 'changed by the developer');
  advance(DEFAULTS.agentEchoMs + 1000);
  assert.equal(co.humanSave('p1', root, file), true);
  assert.equal(co.activeClaims('p1').length, 2, 'both are listed');
  advance(DEFAULTS.humanLeaseMs + 1000);
  const left = co.activeClaims('p1');
  assert.equal(left.length, 1, 'the hold expired first');
  assert.equal(left[0]!.owner, a.id);
});
