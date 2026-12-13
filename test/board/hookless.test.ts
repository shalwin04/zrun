import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { call } from '../../src/daemon/client.js';
import { startDaemon } from '../../src/daemon/server.js';
import { MemoryStore } from '../../src/storage/store.js';
import { FakeEngine } from '../helpers/fake-engine.js';

const until = async (f: () => boolean | Promise<boolean>, ms = 6000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await f()) return true;
    await new Promise((r) => setTimeout(r, 40));
  }
  return false;
};

test('a Codex builder gets a Claude tester and reviewer, like any builder', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zlhc-')));
  process.env.ZRUN_HOME = path.join(tmp, 'home');
  const root = path.join(tmp, 'proj');
  fs.mkdirSync(root, { recursive: true });
  const g = (...a: string[]) => execFileSync('git', a, { cwd: root, stdio: 'ignore' });
  g('init', '-q'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't');
  fs.writeFileSync(path.join(root, 'a.ts'), 'one\n'); g('add', '-A'); g('commit', '-qm', 'init');
  const { setConfig } = await import('../../src/core/config.js');
  setConfig('tester.mode', 'auto', 'project', root);
  const eng = new FakeEngine();
  const socket = path.join(tmp, 's.sock');
  const d = await startDaemon({ socket, store: new MemoryStore(), engineFor: () => eng, monitorMs: 60_000 });
  const rpc = (m: string, p: Record<string, unknown>, token?: string) => call<any>(m, p, { socket, token });
  try {
    const c = await rpc('register', { agent: 'codex', cwd: root, pane: { socket: 'x', id: '%1' } });
    await rpc('prompt_context', { prompt: 'change a' }, c.token);
    fs.writeFileSync(path.join(root, 'a.ts'), Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n') + '\n');
    await rpc('record_edit', { path: path.join(root, 'a.ts') }, c.token);
    await rpc('turn_end', {}, c.token);
    assert.equal(eng.spawned.length, 1, 'a helper pane is opened');
    assert.match(eng.spawned[0]!.command ?? '', /--role tester claude/);
  } finally {
    await d.close();
  }
});

test('an agent without hooks (Codex): its turn is read from the pane and the files, then it is handed on like any builder', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zlhl-')));
  process.env.ZRUN_HOME = path.join(tmp, 'home');
  const root = path.join(tmp, 'proj');
  fs.mkdirSync(root, { recursive: true });
  const g = (...a: string[]) => execFileSync('git', a, { cwd: root, stdio: 'ignore' });
  g('init', '-q');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  fs.writeFileSync(path.join(root, 'a.ts'), 'one\n');
  g('add', '-A');
  g('commit', '-qm', 'init');
  const eng = new FakeEngine();
  const socket = path.join(tmp, 's.sock');
  const d = await startDaemon({ socket, store: new MemoryStore(), engineFor: () => eng, monitorMs: 40 });
  const rpc = (m: string, p: Record<string, unknown>, token?: string) => call<any>(m, p, { socket, token });
  try {
    const c = await rpc('register', { agent: 'codex', cwd: root, pane: { socket: 'x', id: '%1' } });
    // idle at the prompt: shown as idle, not "working"
    eng.screens.set('%1', '› Ask Codex to do anything\n');
    assert.ok(await until(async () => (await rpc('cli_board', { cwd: root })).agents[0]?.phase === 'idle'), 'idle before any task');

    // busy: a task is typed and Codex works on it
    eng.screens.set('%1', '› fix the header\n• Working (4s • esc to interrupt)\n');
    assert.ok(await until(async () => (await rpc('cli_board', { cwd: root })).agents[0]?.phase === 'working'));
    fs.writeFileSync(path.join(root, 'a.ts'), 'one\ntwo\nthree\n');
    assert.ok(await until(async () => (await rpc('cli_board', { cwd: root })).claims.some((x: any) => x.pattern === 'a.ts')), 'its edit is seen and claimed');

    // quiet: the turn ends, a receipt is recorded for exactly what it changed
    eng.screens.set('%1', '• Updated the header.\n› Ask Codex to do anything\n');
    assert.ok(await until(async () => (await rpc('cli_board', { cwd: root })).receipts.length === 1), 'a receipt appears');
    const b = await rpc('cli_board', { cwd: root });
    assert.deepEqual(b.receipts[0].files, ['a.ts']);
    assert.match(b.receipts[0].task, /fix the header/);
    assert.equal(b.agents[0].phase, 'idle');
    void c;
  } finally {
    await d.close();
  }
});
