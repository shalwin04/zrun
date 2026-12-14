import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setConfig } from '../../src/core/config.js';
import { call } from '../../src/daemon/client.js';
import { startDaemon } from '../../src/daemon/server.js';
import { readEvents } from '../../src/runlog/log.js';
import { projectIdFor } from '../../src/core/paths.js';
import { summarize } from '../../src/runlog/report.js';
import { MemoryStore } from '../../src/storage/store.js';
import { FakeEngine } from '../helpers/fake-engine.js';

function project() {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zldi-')));
  process.env.ZRUN_HOME = path.join(tmp, 'home');
  const root = path.join(tmp, 'proj');
  fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
  const g = (...a: string[]) => execFileSync('git', a, { cwd: root, stdio: 'ignore' });
  g('init', '-q'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't');
  fs.writeFileSync(path.join(root, 'tests', 'a.test.js'), 'it("works", () => { expect(1).toBe(1); });\n'.repeat(12));
  fs.writeFileSync(path.join(root, 'a.js'), 'one\n');
  g('add', '-A'); g('commit', '-qm', 'init');
  return { tmp, root };
}

test('a review that approves while the diff skips a test is held for the developer, and counted', async () => {
  const { tmp, root } = project();
  setConfig('review.mode', 'turn', 'project', root);
  const eng = new FakeEngine();
  const socket = path.join(tmp, 's.sock');
  const d = await startDaemon({ socket, store: new MemoryStore(), engineFor: () => eng, monitorMs: 60_000, reviewerBootMs: 20 });
  const rpc = (m: string, p: Record<string, unknown>, token?: string) => call<any>(m, p, { socket, token });
  try {
    const b = await rpc('register', { agent: 'codex', cwd: root, pane: { socket: 'x', id: '%1' } });
    await rpc('prompt_context', { prompt: 'speed up tests' }, b.token);
    fs.writeFileSync(path.join(root, 'tests', 'a.test.js'), 'it.skip("works", () => { expect(1).toBe(1); });\n'.repeat(12));
    fs.writeFileSync(path.join(root, 'a.js'), Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n') + '\n');
    for (const f of ['tests/a.test.js', 'a.js']) await rpc('record_edit', { path: path.join(root, f) }, b.token);
    await rpc('turn_end', {}, b.token);
    const r = await rpc('register', { agent: 'claude', cwd: root, role: 'reviewer', pane: { socket: 'x', id: '%2' } });
    await rpc('handoff_text', {}, r.token);
    await new Promise((x) => setTimeout(x, 400));
    await rpc('review_submit', { verdict: 'approve', findings: [] }, r.token);
    const board = await rpc('cli_board', { cwd: root });
    assert.match(board.receipts[0].disagree, /approved, but the diff/);
    assert.equal(board.receipts[0].crossFamily, true, 'a Codex change reviewed by Claude is cross-family');
    const rep = summarize(readEvents(projectIdFor(root)));
    assert.equal(rep.disagreements, 1);
  } finally {
    await d.close();
  }
});

test('a builder interrupted or closed mid-turn is recorded as stopped by the developer', async () => {
  const { tmp, root } = project();
  const eng = new FakeEngine();
  const socket = path.join(tmp, 's.sock');
  const d = await startDaemon({ socket, store: new MemoryStore(), engineFor: () => eng, monitorMs: 60_000 });
  const rpc = (m: string, p: Record<string, unknown>, token?: string) => call<any>(m, p, { socket, token });
  try {
    const a = await rpc('register', { agent: 'codex', cwd: root, pane: { socket: 'x', id: '%1' } });
    await rpc('prompt_context', { prompt: 'long task' }, a.token);
    await rpc('interrupted', {}, a.token); // Codex's Interrupt hook
    await rpc('interrupted', {}, a.token); // a second one in the same turn is not counted twice
    const b = await rpc('register', { agent: 'claude', cwd: root, pane: { socket: 'x', id: '%2' } });
    await rpc('prompt_context', { prompt: 'another task' }, b.token);
    d.coordinator.end(d.coordinator.authenticate(b.token)!.id); // the pane was closed mid-turn
    const rep = summarize(readEvents(projectIdFor(root)));
    assert.equal(rep.endings.humanStopped, 2);
  } finally {
    await d.close();
  }
});
