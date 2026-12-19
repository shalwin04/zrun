import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { call } from '../../src/daemon/client.js';
import { startDaemon } from '../../src/daemon/server.js';
import { MemoryStore } from '../../src/storage/store.js';

test('a reviewer session is read-only; a builder in the same project is unaffected', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zlrole-')));
  const root = path.join(tmp, 'proj');
  fs.mkdirSync(path.join(root, '.git'), { recursive: true });
  const socket = path.join(tmp, 's.sock');
  const d = await startDaemon({ socket, store: new MemoryStore() });
  const rpc = (m: string, p: Record<string, unknown>, token?: string) => call<any>(m, p, { socket, token });
  try {
    const b = await rpc('register', { agent: 'claude', cwd: root });
    const r = await rpc('register', { agent: 'claude', cwd: root, role: 'reviewer' });
    assert.equal(b.role, 'builder');
    assert.equal(r.role, 'reviewer');
    assert.match(r.label, /claude-reviewer#/);
    assert.doesNotMatch(b.label, /reviewer/);

    const file = path.join(root, 'a.ts');
    fs.writeFileSync(file, 'x');
    const denied = await rpc('check_edit', { path: file }, r.token);
    assert.equal(denied.allow, false);
    assert.match(denied.reason, /read-only/);
    assert.equal((await rpc('check_edit', { path: file }, b.token)).allow, true);

    // the reviewer cannot take a claim by editing, so the builder is never blocked by it
    assert.equal((await rpc('check_edit', { path: file }, b.token)).allow, true);

    // an unknown role falls back to builder
    const x = await rpc('register', { agent: 'codex', cwd: root, role: 'admin' });
    assert.equal(x.role, 'builder');
  } finally {
    await d.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
