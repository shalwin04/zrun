import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Coordinator, DEFAULTS } from '../../src/core/coordinator.js';
import { validateState } from '../../src/core/state.js';
import { call } from '../../src/daemon/client.js';
import { startDaemon } from '../../src/daemon/server.js';
import { MemoryStore } from '../../src/storage/store.js';
import { FakeEngine } from '../helpers/fake-engine.js';

// ---- shapes real agents sent in the first live run ----------------------------------------
test('state: JSON string inside a "state" wrapper, emoji plan strings, string decisions', () => {
  const wrapped = JSON.stringify({
    goal: 'portfolio', status: 'in_progress',
    plan: ['✅ Scaffold Next.js', '⏳ Write page.tsx', 'Update layout'],
    decisions: ['Tech: Next.js + Tailwind'], failed_attempts: ['page.tsx write blocked'],
    next_action: 'retry',
  });
  const r = validateState({ state: wrapped });
  assert.equal(r.ok, true, JSON.stringify(r));
  if (r.ok) {
    assert.deepEqual(r.state.plan.map((p) => p.state), ['done', 'doing', 'todo']);
    assert.equal(r.state.plan[0]!.step, 'Scaffold Next.js');
    assert.equal(r.state.decisions![0]!.what, 'Tech: Next.js + Tailwind');
  }
});

test('state: plan as JSON string, status/state synonyms', () => {
  const r = validateState({ goal: 'g', status: 'in-progress', plan: '[{"step":"a","status":"completed"},{"title":"b","state":"pending"}]', next_action: 'n' });
  assert.equal(r.ok, true, JSON.stringify(r));
  if (r.ok) assert.deepEqual(r.state.plan.map((p) => p.state), ['done', 'todo']);
});

test('state: still rejects what cannot be repaired, with an actionable message', () => {
  const r = validateState({ plan: [], next_action: 'n' });
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.error, /goal/);
});

// ---- false "developer edit" holds from shell commands and build output ---------------------
function setup() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zr-')));
  fs.mkdirSync(path.join(root, '.git'));
  fs.mkdirSync(path.join(root, 'src'));
  let t = 1_000_000;
  const co = new Coordinator(new MemoryStore(), () => t, DEFAULTS);
  const s = co.register({ agent: 'claude', cwd: root, root, projectId: 'p' });
  return { root, co, s, advance: (ms: number) => (t += ms) };
}

test('files changed while an agent shell command runs are not attributed to the developer', () => {
  const { root, co, s, advance } = setup();
  const f = path.join(root, 'src', 'page.tsx');
  co.shellStart(s);
  fs.writeFileSync(f, 'scaffolded by create-next-app');
  assert.equal(co.humanSave('p', root, f), false);
  co.shellEnd(s);
  advance(1000);
  fs.writeFileSync(f, 'late flush');
  assert.equal(co.humanSave('p', root, f), false, 'grace period after the command');
  advance(5000);
  fs.writeFileSync(f, 'now the developer');
  assert.equal(co.humanSave('p', root, f), true);
});

test('generated directories are never coordinated or treated as developer edits', () => {
  const { root, co, s } = setup();
  fs.mkdirSync(path.join(root, '.next', 'cache'), { recursive: true });
  const f = path.join(root, '.next', 'cache', 'x.js');
  fs.writeFileSync(f, 'build output');
  assert.equal(co.humanSave('p', root, f), false);
  assert.equal(co.checkEdit(s, f).allow, true);
  assert.equal(co.activeClaims('p').length, 0);
});

// ---- push of other agents' notes, and the status badge --------------------------------------
test('inbox delivers new notes and state from others once; badge counts held files', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zri-')));
  const root = path.join(tmp, 'proj');
  fs.mkdirSync(path.join(root, '.git'), { recursive: true });
  fs.writeFileSync(path.join(root, 'a.txt'), 'x');
  const socket = path.join(tmp, 's.sock');
  const eng = new FakeEngine();
  const d = await startDaemon({ socket, store: new MemoryStore(), engineFor: () => eng, monitorMs: 40 });
  const rpc = (m: string, p: Record<string, unknown>, token?: string) => call<any>(m, p, { socket, token });
  const oldHome = process.env.ZRUN_HOME;
  process.env.ZRUN_HOME = tmp;
  try {
    const a = await rpc('register', { agent: 'claude', cwd: root, pane: { socket: 'x', id: '%1' } });
    const b = await rpc('register', { agent: 'claude', cwd: root, pane: { socket: 'x', id: '%2' } });
    assert.equal((await rpc('inbox', {}, b.token)).text, '');

    await rpc('note_add', { text: 'I am changing layout.tsx metadata' }, a.token);
    await rpc('state_put', { state: { goal: 'site', status: 'in_progress', plan: [], next_action: 'build nav' } }, a.token);
    const first = (await rpc('inbox', {}, b.token)).text as string;
    assert.match(first, /layout\.tsx/);
    assert.match(first, /build nav/);
    assert.equal((await rpc('inbox', {}, b.token)).text, '', 'delivered once');
    const own = (await rpc('inbox', {}, a.token)).text as string;
    assert.doesNotMatch(own, /layout\.tsx|build nav/, 'own notes and state are not echoed back');
    assert.match(own, /joined the project/);

    assert.equal((await rpc('check_edit', { path: path.join(root, 'a.txt') }, a.token)).allow, true);
    eng.screens.set('%1', 'working');
    await new Promise((r) => setTimeout(r, 150));
    assert.match(eng.status.get('%1') ?? '', /claude#\w+ 1f/);
  } finally {
    if (oldHome === undefined) delete process.env.ZRUN_HOME;
    else process.env.ZRUN_HOME = oldHome;
    await d.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
