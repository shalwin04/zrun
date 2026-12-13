import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setConfig } from '../../src/core/config.js';
import { call } from '../../src/daemon/client.js';
import { serverBuild, startDaemon } from '../../src/daemon/server.js';
import { MemoryStore } from '../../src/storage/store.js';
import { FakeEngine } from '../helpers/fake-engine.js';

test('ping reports build and attached sessions (stale daemon detection)', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zlping-')));
  process.env.ZRUN_HOME = path.join(tmp, 'home');
  const socket = path.join(tmp, 's.sock');
  const d = await startDaemon({ socket, store: new MemoryStore(), engineFor: () => new FakeEngine(), monitorMs: 60_000 });
  try {
    const p = await call<any>('ping', {}, { socket });
    assert.equal(p.pid, process.pid);
    assert.equal(p.build, serverBuild());
    assert.equal(p.sessions, 0);
  } finally {
    await d.close();
  }
});

test('review with no reviewer opens one beside the builder and sends the change once it is up', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zlspawn-')));
  process.env.ZRUN_HOME = path.join(tmp, 'home');
  const root = path.join(tmp, 'proj');
  fs.mkdirSync(root);
  const g = (...a: string[]) => execFileSync('git', a, { cwd: root, stdio: 'ignore' });
  g('init', '-q');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  fs.writeFileSync(path.join(root, 'a.ts'), 'one\n');
  g('add', '-A');
  g('commit', '-qm', 'init');
  setConfig('review.mode', 'turn', 'project', root);

  const eng = new FakeEngine();
  const socket = path.join(tmp, 's.sock');
  const d = await startDaemon({ socket, store: new MemoryStore(), engineFor: () => eng, monitorMs: 60_000, reviewerBootMs: 20 });
  const rpc = (m: string, p: Record<string, unknown>, token?: string) => call<any>(m, p, { socket, token });
  try {
    const b = await rpc('register', { agent: 'claude', cwd: root, pane: { socket: 'x', id: '%1' } });
    await rpc('prompt_context', { prompt: 'add lines' }, b.token);
    fs.writeFileSync(path.join(root, 'a.ts'), Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n') + '\n');
    await rpc('record_edit', { path: path.join(root, 'a.ts') }, b.token);
    await rpc('state_put', { state: { goal: 'g', status: 'in_progress', plan: [], next_action: 'n' } }, b.token);
    await rpc('turn_end', {}, b.token);

    assert.equal(eng.spawned.length, 1, 'a reviewer pane was opened');
    const sp = eng.spawned[0]!;
    assert.equal(sp.detached, true);
    assert.equal(sp.from, '%1');
    assert.match(sp.command ?? '', /--role reviewer/);

    // a second trigger while the reviewer is booting must not open another pane
    await rpc('cli_review', { cwd: root });
    assert.equal(eng.spawned.length, 1);

    // reviewer comes up: its SessionStart delivers the waiting change
    const r = await rpc('register', { agent: 'claude', cwd: root, role: 'reviewer', pane: { socket: 'x', id: '%2' } });
    await rpc('handoff_text', {}, r.token);
    await new Promise((res) => setTimeout(res, 300));
    assert.ok(eng.pasted.some((p) => p.pane === '%2'), 'change was pasted into the reviewer pane');
  } finally {
    await d.close();
  }
});
