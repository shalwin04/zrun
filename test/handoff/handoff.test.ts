import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { call } from '../../src/daemon/client.js';
import { startDaemon } from '../../src/daemon/server.js';
import { renderHandoff } from '../../src/handoff/brief.js';
import { removeBlock, upsertBlock } from '../../src/handoff/managed-block.js';
import { MemoryStore } from '../../src/storage/store.js';

test('managed block: insert, replace, remove, never touches user text', () => {
  const user = '# My rules\nUse tabs.\n';
  const a = upsertBlock(user, 'ctx one');
  assert.ok(a.startsWith(user.trimEnd()));
  assert.ok(a.includes('ctx one'));
  const b = upsertBlock(a, 'ctx two');
  assert.ok(b.includes('ctx two') && !b.includes('ctx one'));
  assert.equal(b.match(/zrun:begin/g)?.length, 1);
  assert.equal(removeBlock(b).trim(), user.trim());
  assert.equal(removeBlock(upsertBlock('', 'x')), '');
});

test('renderHandoff includes state, repo and notes', () => {
  const text = renderHandoff({
    brief: 'A CLI tool',
    state: { version: 2, at: 0, by: 'claude#ab12', state: { goal: 'ship auth', status: 'in_progress', plan: [{ step: 'login', state: 'doing' }], next_action: 'write tests' } },
    notes: [{ at: 0, author: 'human', text: 'avoid login.ts' }],
    live: { branch: 'main', changed: [' M a.ts'], diffStat: '', recentCommits: ['abc init'] },
    from: 'claude',
    to: 'codex',
  });
  for (const s of ['from claude to codex', 'A CLI tool', 'ship auth', 'write tests', 'Branch: main', 'avoid login.ts']) {
    assert.ok(text.includes(s), s);
  }
});

test('handoff flow over the daemon: state written by one session is delivered to the next', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zlh-')));
  const root = path.join(tmp, 'proj');
  fs.mkdirSync(path.join(root, '.git'), { recursive: true });
  const socket = path.join(tmp, 's.sock');
  const d = await startDaemon({ socket, store: new MemoryStore() });
  const rpc = (m: string, p: Record<string, unknown>, token?: string) => call<any>(m, p, { socket, token });
  try {
    const a = await rpc('register', { agent: 'claude', cwd: root });
    assert.equal((await rpc('stop_check', {}, a.token)).needsUpdate, false, 'a chat-only turn needs no state');
    fs.writeFileSync(path.join(root, 'x.txt'), 'x');
    await rpc('record_edit', { path: path.join(root, 'x.txt') }, a.token);
    assert.equal((await rpc('stop_check', {}, a.token)).needsUpdate, true);
    await rpc('state_put', { state: { goal: 'ship auth', status: 'blocked', plan: [{ step: 'login', state: 'doing' }], next_action: 'fix 401' } }, a.token);
    assert.equal((await rpc('stop_check', {}, a.token)).needsUpdate, false);

    const h = await rpc('cli_handoff', { cwd: root, to: 'codex' });
    assert.equal(h.from, 'claude');
    assert.ok(h.text.includes('fix 401'));

    const b = await rpc('register', { agent: 'codex', cwd: root });
    assert.ok((await rpc('handoff_text', {}, b.token)).text.includes('ship auth'));
  } finally {
    await d.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('limit signal and blocked state raise an offer over the daemon', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zlo-')));
  const root = path.join(tmp, 'proj');
  fs.mkdirSync(path.join(root, '.git'), { recursive: true });
  const socket = path.join(tmp, 's.sock');
  const d = await startDaemon({ socket, store: new MemoryStore() });
  const rpc = (m: string, p: Record<string, unknown>, token?: string) => call<any>(m, p, { socket, token });
  try {
    const a = await rpc('register', { agent: 'claude', cwd: root });
    assert.equal((await rpc('offer_check', {}, a.token)).offer, null);
    await rpc('signal', { kind: 'limit', text: 'ordinary message' }, a.token);
    assert.equal((await rpc('offer_check', {}, a.token)).offer, null);
    await rpc('signal', { kind: 'limit', text: 'You have reached your usage limit' }, a.token);
    assert.equal((await rpc('offer_check', {}, a.token)).offer.reason, 'limit');
    await rpc('offer_dismiss', {}, a.token);
    assert.equal((await rpc('offer_check', {}, a.token)).offer, null);

    const b = await rpc('register', { agent: 'codex', cwd: root });
    await rpc('state_put', { state: { goal: 'g', status: 'blocked', plan: [], next_action: 'n' } }, b.token);
    const o = (await rpc('offer_check', {}, b.token)).offer;
    assert.equal(o.reason, 'blocked');
    assert.match(o.message, /claude/);
  } finally {
    await d.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
