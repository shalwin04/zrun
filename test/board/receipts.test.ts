import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { applyAutonomy, autonomyFor } from '../../src/core/autonomy.js';
import { loadConfig, setConfig } from '../../src/core/config.js';
import { notifyCommand } from '../../src/core/notify.js';
import { call } from '../../src/daemon/client.js';
import { startDaemon } from '../../src/daemon/server.js';
import { renderScreen } from '../../src/board/render.js';
import { initialView, reduce } from '../../src/board/view.js';
import type { BoardState, Receipt } from '../../src/board/types.js';
import { MemoryStore } from '../../src/storage/store.js';
import { FakeEngine } from '../helpers/fake-engine.js';

const rec = (o: Partial<Receipt> = {}): Receipt => ({ id: 'a@1', at: 0, builder: 'claude#aaaa', task: 'add login', files: ['a.ts', 'b.ts'], lines: 12, checks: 'pass', tests: 'off', review: 'pending', checkpoint: 'ck1', seen: false, ...o });
const st = (receipts: Receipt[]): BoardState => ({ root: '/p', name: 'p', projects: [], agents: [], claims: [], attention: [], pipelines: [], activity: [], reviewMode: 'turn', testerMode: 'off', receipts, unseen: receipts.filter((r) => !r.seen).length, autonomy: 'gated', at: 0 });

test('notification commands per platform', () => {
  assert.equal(notifyCommand('darwin', 'T', 'B')?.cmd, 'osascript');
  assert.equal(notifyCommand('linux', 'T', 'B')?.cmd, 'notify-send');
  assert.equal(notifyCommand('win32', 'T', 'B'), null);
  assert.ok(notifyCommand('darwin', 'say "hi"', 'a\\b')!.args.join(' ').includes('\\"hi\\"'), 'quotes are escaped');
});

test('autonomy dial sets the matching config and reads back', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zlauto-')));
  process.env.ZRUN_HOME = path.join(tmp, 'home');
  applyAutonomy('autonomous', 'project', tmp);
  assert.equal(loadConfig(tmp).tester.mode, 'auto');
  assert.equal(autonomyFor(tmp), 'autonomous');
  applyAutonomy('supervised', 'project', tmp);
  assert.equal(autonomyFor(tmp), 'supervised');
  setConfig('review.mode', 'commit', 'project', tmp);
  assert.equal(autonomyFor(tmp), 'custom');
});

test('receipts tab: moving marks seen, w plans a rewind to that receipt, header shows the badge', () => {
  const s = st([rec(), rec({ id: 'b@2', checkpoint: undefined })]);
  let v = reduce(initialView(), '3', { state: s, files: [], checkpoints: [] }).view;
  assert.equal(v.tab, 'receipts');
  const w = reduce(v, 'w', { state: s, files: [], checkpoints: [] });
  assert.deepEqual(w.action, { type: 'rewind_plan', id: 'ck1' });
  const m = reduce(v, 'j', { state: s, files: [], checkpoints: [] });
  assert.deepEqual(m.action, { type: 'seen', id: 'b@2' });
  v = m.view;
  assert.match(reduce(v, 'w', { state: s, files: [], checkpoints: [] }).view.message, /no checkpoint/);
  assert.deepEqual(reduce(v, 'D', { state: s, files: [], checkpoints: [] }).action, { type: 'seen', id: 'all' });
  const text = renderScreen(s, v, [], { cols: 120, rows: 24 }, false).join('\n');
  assert.match(text, /3 Receipts ·2/);
  assert.match(text, /checks:pass/);
  assert.match(text, /gated/);
});

test('daemon records a receipt per turn, patches it on review, marks seen, and notifies once', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zlrec-')));
  process.env.ZRUN_HOME = path.join(tmp, 'home');
  const root = path.join(tmp, 'proj');
  fs.mkdirSync(root);
  const g = (...a: string[]) => execFileSync('git', a, { cwd: root, stdio: 'ignore' });
  g('init', '-q'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't');
  fs.writeFileSync(path.join(root, 'a.ts'), 'one\n');
  g('add', '-A'); g('commit', '-qm', 'init');
  setConfig('review.mode', 'manual', 'project', root);
  setConfig('notify.mode', 'all', 'project', root);
  const sent: string[] = [];
  const socket = path.join(tmp, 's.sock');
  const d = await startDaemon({ socket, store: new MemoryStore(), engineFor: () => new FakeEngine(), monitorMs: 40, notify: (t, b) => sent.push(`${t}|${b}`) });
  const rpc = (m: string, p: Record<string, unknown>, token?: string) => call<any>(m, p, { socket, token });
  try {
    const b = await rpc('register', { agent: 'claude', cwd: root, pane: { socket: 'x', id: '%1' } });
    await new Promise((r) => setTimeout(r, 200)); // let the notifier's first pass prime on the quiet project
    await rpc('prompt_context', { prompt: 'edit a' }, b.token);
    fs.writeFileSync(path.join(root, 'a.ts'), 'one\ntwo\nthree\n');
    await rpc('record_edit', { path: path.join(root, 'a.ts') }, b.token);
    await rpc('turn_end', {}, b.token);
    let board = await rpc('cli_board', { cwd: root });
    assert.equal(board.receipts.length, 1);
    assert.equal(board.receipts[0].files[0], 'a.ts');
    assert.equal(board.receipts[0].review, 'pending');
    assert.equal(board.unseen, 1);
    assert.ok(board.receipts[0].checkpoint, 'receipt points at the pre-turn checkpoint');
    await rpc('cli_review_skip', { cwd: root });
    board = await rpc('cli_board', { cwd: root });
    assert.equal(board.receipts[0].review, 'waived');
    await rpc('cli_receipt_seen', { cwd: root, id: 'all' });
    board = await rpc('cli_board', { cwd: root });
    assert.equal(board.unseen, 0);
    // a change that passed every gate is announced once (notify.mode all)
    for (let i = 0; i < 50 && !sent.length; i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(sent.length, 1, `notified: ${sent}`);
    assert.match(sent[0]!, /passed every gate/);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(sent.length, 1, 'not repeated');
  } finally {
    await d.close();
  }
  // receipts survive a daemon restart
  const d2 = await startDaemon({ socket: path.join(tmp, 's2.sock'), store: new MemoryStore(), engineFor: () => new FakeEngine(), monitorMs: 60_000 });
  try {
    const rpc2 = (m: string, p: Record<string, unknown>) => call<any>(m, p, { socket: path.join(tmp, 's2.sock') });
    const again = await rpc2('cli_board', { cwd: root });
    assert.equal(again.receipts.length, 1);
    assert.equal(again.receipts[0].review, 'waived');
  } finally {
    await d2.close();
  }
});

test('announce holds only a few files, briefly: a long "might touch" list does not lock the project', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zlann-')));
  process.env.ZRUN_HOME = path.join(tmp, 'home');
  const root = path.join(tmp, 'proj');
  fs.mkdirSync(root);
  execFileSync('git', ['init', '-q'], { cwd: root });
  const socket = path.join(tmp, 's.sock');
  const d = await startDaemon({ socket, store: new MemoryStore(), engineFor: () => new FakeEngine(), monitorMs: 60_000 });
  const rpc = (m: string, p: Record<string, unknown>, token?: string) => call<any>(m, p, { socket, token });
  try {
    const a = await rpc('register', { agent: 'claude', cwd: root });
    const files = Array.from({ length: 9 }, (_, i) => `src/f${i}.ts`);
    await rpc('set_intent', { summary: 'big change', files }, a.token);
    const board = await rpc('cli_board', { cwd: root });
    assert.equal(board.claims.length, 4, 'only the first four announced files are held');
    await rpc('turn_end', {}, a.token);
    assert.equal((await rpc('cli_board', { cwd: root })).claims.length, 0, 'released when the turn ends');
  } finally {
    await d.close();
  }
});

test('risk shows on the receipt and on the builder row for medium and high, and stays quiet for low', () => {
  const agent: any = { id: 's1', label: 'claude#aaaa', agent: 'claude', role: 'builder', phase: 'idle', task: 't', waiting: false, limit: false, turn: 1, gate: { tries: 0, gaveUp: false, failed: [] }, reviewRound: 0, files: [], held: 0, idleSec: 5 };
  const draw = (risk?: 'low' | 'medium' | 'high') => {
    const s = st([rec({ risk })]);
    s.agents = [agent];
    const board = renderScreen(s, initialView(), [], { cols: 120, rows: 30 }, false).join('\n');
    const recs = renderScreen(s, { ...initialView(), tab: 'receipts' }, [], { cols: 120, rows: 30 }, false).join('\n');
    return { board, recs };
  };
  assert.match(draw('high').board, /risk high/);
  assert.match(draw('high').recs, /risk:high/);
  assert.match(draw('medium').board, /risk medium/);
  assert.doesNotMatch(draw('low').board, /risk/);
  assert.doesNotMatch(draw(undefined).recs, /risk:/);
});
