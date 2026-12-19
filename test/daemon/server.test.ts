import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { call } from '../../src/daemon/client.js';
import { startDaemon } from '../../src/daemon/server.js';
import { MemoryStore } from '../../src/storage/store.js';

test('two sessions over the socket: claims, stale reads, state, notes', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zld-')));
  const root = path.join(tmp, 'proj');
  fs.mkdirSync(path.join(root, '.git'), { recursive: true });
  const file = path.join(root, 'x.txt');
  fs.writeFileSync(file, 'v1');
  const socket = path.join(tmp, 's.sock');
  const d = await startDaemon({ socket, store: new MemoryStore() });
  const rpc = (m: string, p: Record<string, unknown>, token?: string) => call<any>(m, p, { socket, token });
  try {
    const a = await rpc('register', { agent: 'claude', cwd: root });
    const b = await rpc('register', { agent: 'codex', cwd: root });

    assert.equal((await rpc('check_edit', { path: file }, a.token)).allow, true);
    const blocked = await rpc('check_edit', { path: file }, b.token);
    assert.equal(blocked.allow, false);

    await assert.rejects(rpc('check_edit', { path: file }, 'bogus'), /unauthorized/);

    await rpc('release', {}, a.token);
    await rpc('record_read', { path: file }, b.token);
    fs.writeFileSync(file, 'v2');
    assert.equal((await rpc('check_edit', { path: file }, b.token)).allow, false);

    await assert.rejects(rpc('state_put', { state: { goal: '' } }, a.token), /goal/);
    await rpc('state_put', { state: { goal: 'ship', status: 'in_progress', plan: [], next_action: 'test' } }, a.token);
    const ctx = await rpc('context', {}, b.token);
    assert.equal(ctx.working_state.state.goal, 'ship');
    assert.equal(ctx.agents.length, 2);

    await rpc('note_add', { text: 'hello' }, a.token);
    assert.equal((await rpc('notes_read', {}, b.token)).notes[0].text, 'hello');

    await rpc('end', {}, a.token);
    assert.equal((await rpc('cli_status', { cwd: root })).agents.length, 1);
  } finally {
    await d.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
