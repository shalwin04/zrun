import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { computePipeline, isLive, type PipelineInput } from '../../src/board/pipeline.js';
import { renderScreen, visible } from '../../src/board/render.js';
import type { BoardState } from '../../src/board/types.js';
import { initialView, reduce } from '../../src/board/view.js';
import { loadConfig, setConfig } from '../../src/core/config.js';
import { call } from '../../src/daemon/client.js';
import { startDaemon } from '../../src/daemon/server.js';
import { renderTestFailures, renderTesterPacket } from '../../src/tester/packet.js';
import { MemoryStore } from '../../src/storage/store.js';
import { TmuxEngine } from '../../src/term/tmux.js';
import { FakeEngine } from '../helpers/fake-engine.js';

const base = (o: Partial<PipelineInput> = {}): PipelineInput => ({
  builder: 'claude#aaaa', task: 'add login', phase: 'working', hasChecks: true, gaveUp: false, testerOn: true, testRound: 0, reviewOn: true,
  reviewActive: false, reviewRound: 0, hasTurn: false, ...o,
});
const states = (p: ReturnType<typeof computePipeline>) => p.stages.map((s) => `${s.id}:${s.state}`).join(' ');

test('pipeline: build > checks > tests > review > done, with skips and loop-backs', () => {
  assert.equal(states(computePipeline(base())), 'build:active checks:pending tests:pending review:pending done:pending');
  assert.equal(states(computePipeline(base({ phase: 'idle', hasTurn: true, checks: 'pass', tests: 'running', testerLabel: 'claude-tester#t1' }))), 'build:pass checks:pass tests:active review:pending done:pending');
  assert.equal(states(computePipeline(base({ phase: 'idle', hasTurn: true, checks: 'fail', gaveUp: true }))), 'build:pass checks:fail tests:pending review:pending done:pending');
  assert.equal(computePipeline(base({ phase: 'idle', hasTurn: true, checks: 'fail', gaveUp: true })).stages[1]!.detail, 'gave up');
  const done = computePipeline(base({ phase: 'idle', hasTurn: true, checks: 'pass', tests: 'pass', verdict: 'approve' }));
  assert.equal(states(done), 'build:pass checks:pass tests:pass review:pass done:pass');
  assert.equal(isLive(done), false, 'a finished pipeline is not worth the top of the screen');
  // stages that are off or unconfigured are skipped, and do not block done
  const lean = computePipeline(base({ phase: 'idle', hasTurn: true, hasChecks: false, testerOn: false, verdict: 'approve' }));
  assert.equal(states(lean), 'build:pass checks:skip tests:skip review:pass done:pass');
  // sent back by review: shows the loop
  const back = computePipeline(base({ phase: 'idle', hasTurn: true, checks: 'pass', tests: 'pass', verdict: 'changes', reviewRound: 1 }));
  assert.equal(back.stages[3]!.state, 'fail');
  assert.equal(back.loops, 1);
  assert.equal(isLive(back), true);
  assert.equal(computePipeline(base({ phase: 'idle', hasTurn: true, checks: 'pass', tests: 'pass', reviewActive: true, reviewerLabel: 'claude-reviewer#r1' })).stages[3]!.detail, 'claude-reviewer#r1');
});

test('render: the flow strip sits at the top of the board, wide screens use two columns', () => {
  const pipe = computePipeline(base({ phase: 'idle', hasTurn: true, checks: 'pass', tests: 'running', testerLabel: 'claude-tester#t1', testRound: 1 }));
  const st: BoardState = {
    root: '/p/app', name: 'app', projects: [], agents: [], claims: [{ pattern: 'src/a.ts', owner: 'claude#aaaa', intent: '' }], attention: [],
    pipelines: [pipe], activity: ['claude#aaaa joined the project.'], reviewMode: 'turn', testerMode: 'auto', receipts: [], unseen: 0, autonomy: 'supervised', at: 0,
  };
  const narrow = renderScreen(st, initialView(), [], { cols: 80, rows: 30 }, false);
  const flow = narrow.findIndex((l) => l.includes('FLOW'));
  assert.ok(flow >= 0 && flow <= 3, 'the flow is right under the header');
  assert.match(narrow[flow + 1]!, /✓ build ─▶ ✓ checks ─▶ ● tests ─▶ ○ review ─▶ ○ done/);
  assert.match(narrow[flow]!, /↺ round 2/);
  assert.match(narrow.join('\n'), /tests: claude-tester#t1/);
  assert.ok(narrow.every((l) => visible(l) <= 80));
  const wide = renderScreen(st, initialView(), [], { cols: 130, rows: 30 }, false);
  assert.ok(wide.every((l) => visible(l) <= 130));
  const row = wide.find((l) => l.includes('NEEDS YOU') && l.includes('FILES HELD'));
  assert.ok(row, 'NEEDS YOU and FILES HELD share a row on a wide screen');
  assert.ok(wide.some((l) => l.includes('ACTIVITY')));
});

test('files: enter or e opens a file, enter on a folder still folds it', () => {
  const st: BoardState = { root: '/p', name: 'p', projects: [], agents: [], claims: [], attention: [], pipelines: [], activity: [], reviewMode: 'manual', testerMode: 'off', receipts: [], unseen: 0, autonomy: 'supervised', at: 0 };
  const rows = [
    { path: 'src', name: 'src', depth: 0, dir: true, changed: 0 },
    { path: 'a.ts', name: 'a.ts', depth: 0, dir: false, changed: 0 },
  ];
  const files = { ...initialView(), tab: 'files' as const };
  assert.equal(reduce(files, '\r', { state: st, files: rows }).view.open.has('src'), true);
  const onFile = { ...files, fileSel: 1 };
  assert.deepEqual(reduce(onFile, '\r', { state: st, files: rows }).action, { type: 'open', path: 'a.ts' });
  assert.deepEqual(reduce(onFile, 'e', { state: st, files: rows }).action, { type: 'open', path: 'a.ts' });
  assert.equal(reduce(files, 'e', { state: st, files: rows }).action.type, 'none', 'e on a folder does nothing');
});

test('tester config, packet and failure text', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zltc-'));
  process.env.ZRUN_HOME = path.join(tmp, 'home');
  assert.equal(loadConfig(tmp).tester.mode, 'off');
  setConfig('tester.mode', 'auto', 'global', tmp);
  setConfig('tester.maxRounds', '3', 'global', tmp);
  assert.equal(loadConfig(tmp).tester.mode, 'auto');
  assert.equal(loadConfig(tmp).tester.maxRounds, 3);
  assert.throws(() => setConfig('tester.mode', 'always', 'global', tmp));
  const turn = { at: 1, builder: 'claude#aaaa', task: 'add login', diff: { text: '+x', files: ['src/a.ts'], changedLines: 1, truncated: false } };
  const pkt = renderTesterPacket(turn, 1, ['test/**']);
  assert.match(pkt, /submit_tests/);
  assert.match(pkt, /src\/a\.ts/);
  const fail = renderTestFailures('claude-tester#t', 'two edge cases fail', [{ test: 'rejects empty password', message: 'returned 200' }], ['test/login.test.ts'], 1, 2);
  assert.match(fail, /rejects empty password: returned 200/);
  assert.match(fail, /test\/login\.test\.ts/);
});

function project(): { tmp: string; root: string } {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zlfl-')));
  process.env.ZRUN_HOME = path.join(tmp, 'home');
  const root = path.join(tmp, 'proj');
  fs.mkdirSync(path.join(root, 'test'), { recursive: true });
  const g = (...a: string[]) => execFileSync('git', a, { cwd: root, stdio: 'ignore' });
  g('init', '-q');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  fs.writeFileSync(path.join(root, 'a.ts'), 'one\n');
  g('add', '-A');
  g('commit', '-qm', 'init');
  return { tmp, root };
}

test('flow: checks, then the tester, then review; failures loop back; review never sees failing checks', async () => {
  const { tmp, root } = project();
  setConfig('review.mode', 'turn', 'project', root);
  setConfig('tester.mode', 'auto', 'project', root);
  fs.mkdirSync(path.join(root, '.zrun'), { recursive: true });
  fs.writeFileSync(path.join(root, '.zrun', 'harness.json'), JSON.stringify({ checks: [{ name: 'unit', run: 'true', on: 'turn' }], gateRetries: 1 }));
  const eng = new FakeEngine();
  const socket = path.join(tmp, 's.sock');
  const d = await startDaemon({ socket, store: new MemoryStore(), engineFor: () => eng, monitorMs: 60_000, reviewerBootMs: 20 });
  const rpc = (m: string, p: Record<string, unknown>, token?: string) => call<any>(m, p, { socket, token });
  const edit = async (b: any, content: string, prompt: string) => {
    await rpc('prompt_context', { prompt }, b.token);
    fs.writeFileSync(path.join(root, 'a.ts'), content);
    await rpc('record_edit', { path: path.join(root, 'a.ts') }, b.token);
    await rpc('state_put', { state: { goal: 'g', status: 'in_progress', plan: [], next_action: 'n' } }, b.token);
  };
  const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i}`).join('\n') + '\n';
  const settle = () => new Promise((r) => setTimeout(r, 250));
  try {
    const b = await rpc('register', { agent: 'claude', cwd: root, pane: { socket: 'x', id: '%1' } });

    // 1. checks fail and the gate gives up: nothing is sent on to the tester or the reviewer
    await edit(b, lines(30), 'build it');
    await rpc('gate_plan', {}, b.token);
    await rpc('gate_report', { failed: ['unit'] }, b.token);
    await rpc('gate_report', { failed: ['unit'] }, b.token); // retries (1) exhausted
    await rpc('turn_end', {}, b.token);
    assert.equal(eng.spawned.length, 0, 'no tester or reviewer pane while checks fail');
    assert.match((await rpc('cli_review', { cwd: root })).reason, /checks are failing/);
    assert.match((await rpc('cli_test', { cwd: root })).reason, /checks are failing/);
    let board = await rpc('cli_board', { cwd: root });
    assert.equal(board.pipelines[0].stages.find((x: any) => x.id === 'checks').state, 'fail');

    // 2. checks pass: a tester pane opens on the LEFT of the builder, and review waits for it
    await edit(b, lines(31), 'fix it');
    await rpc('gate_plan', {}, b.token);
    await rpc('gate_report', { failed: [] }, b.token);
    await rpc('turn_end', {}, b.token);
    assert.equal(eng.spawned.length, 1);
    assert.match(eng.spawned[0]!.command ?? '', /--role tester/);
    assert.equal(eng.spawned[0]!.split, 'left');
    assert.equal(eng.spawned[0]!.from, '%1');

    // the tester comes up and is handed the change
    const t = await rpc('register', { agent: 'claude', cwd: root, role: 'tester', pane: { socket: 'x', id: '%2' } });
    await rpc('handoff_text', {}, t.token);
    await settle();
    const pasted = eng.pasted.filter((p) => p.pane === '%2');
    assert.equal(pasted.length, 1);
    assert.match(pasted[0]!.text, /Test request \(round 1\)/);
    board = await rpc('cli_board', { cwd: root });
    assert.equal(board.pipelines[0].stages.find((x: any) => x.id === 'tests').state, 'active');
    assert.equal(eng.spawned.length, 1, 'review has not started: the tester is still working');

    // the tester may only write tests
    assert.equal((await rpc('check_edit', { path: path.join(root, 'a.ts') }, t.token)).allow, false);
    assert.match((await rpc('check_edit', { path: path.join(root, 'a.ts') }, t.token)).reason, /only write test files/);
    assert.equal((await rpc('check_edit', { path: path.join(root, 'test', 'a.test.ts') }, t.token)).allow, true);
    assert.equal((await rpc('stop_check', {}, t.token)).needsUpdate, false);

    // 3. the tester finds a defect: it goes back to the builder (typed into its pane), review is held
    await rpc('tests_submit', { verdict: 'fail', summary: 'edge case', files: ['test/a.test.ts'], failures: [{ test: 'handles empty', message: 'throws' }] }, t.token);
    assert.ok(eng.pasted.some((p) => p.pane === '%1' && /handles empty: throws/.test(p.text)), 'failures typed into the builder pane');
    assert.equal(eng.spawned.length, 1, 'review was not started: no reviewer pane opened while tests fail');
    board = await rpc('cli_board', { cwd: root });
    assert.equal(board.pipelines[0].stages.find((x: any) => x.id === 'tests').state, 'fail');

    // 4. the builder fixes it, checks pass, the tester re-runs and passes: review starts (a reviewer pane opens)
    await edit(b, lines(32), 'fix the edge case');
    await rpc('gate_plan', {}, b.token);
    await rpc('gate_report', { failed: [] }, b.token);
    await rpc('turn_end', {}, b.token);
    await settle();
    await new Promise((r) => setTimeout(r, 1800)); // a helper that served a change is cleared first, then handed the next
    const tp = eng.pasted.filter((p) => p.pane === '%2');
    assert.ok(tp.some((p) => p.text === '/clear'), 'the tester starts the next change from a clean conversation');
    assert.match(tp.at(-1)!.text, /round 2/);
    await rpc('tests_submit', { verdict: 'pass', summary: 'ok', files: ['test/a.test.ts'] }, t.token);
    const reviewerSpawn = eng.spawned.find((s) => /--role reviewer/.test(s.command ?? ''));
    assert.ok(reviewerSpawn, 'review started after the tests passed');
    assert.equal(reviewerSpawn!.from, '%1', 'the reviewer opens next to the builder');
    assert.equal(reviewerSpawn!.split, 'left', 'new panes open on the left');
    board = await rpc('cli_board', { cwd: root });
    assert.equal(board.pipelines[0].stages.find((x: any) => x.id === 'tests').state, 'pass');
    assert.equal(board.testerMode, 'auto');
  } finally {
    await d.close();
  }
});

test('only a tester can submit tests; a builder cannot', async () => {
  const { tmp, root } = project();
  const socket = path.join(tmp, 's.sock');
  const d = await startDaemon({ socket, store: new MemoryStore(), engineFor: () => new FakeEngine(), monitorMs: 60_000 });
  try {
    const b = await call<any>('register', { agent: 'claude', cwd: root }, { socket });
    await assert.rejects(call('tests_submit', { verdict: 'pass' }, { socket, token: b.token }), /only the tester/);
  } finally {
    await d.close();
  }
});

const tmuxOk = new TmuxEngine('/nonexistent').available().ok;
test('real tmux: left and up splits put the new pane before the one it splits', { skip: !tmuxOk }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zlsp-'));
  const sock = path.join(dir, 't.sock');
  const eng = new TmuxEngine(sock);
  try {
    const a = eng.spawn({ session: 'sp', cwd: dir, newWindow: 'agents', command: 'cat' });
    const l = eng.spawn({ session: 'sp', cwd: dir, from: a, split: 'left', command: 'cat' });
    const u = eng.spawn({ session: 'sp', cwd: dir, from: l, split: 'up', command: 'cat' });
    const out = execFileSync('tmux', ['-S', sock, 'list-panes', '-t', '=sp:=agents', '-F', '#{pane_id} #{pane_left} #{pane_top}'], { encoding: 'utf8' })
      .trim().split('\n').map((x) => x.split(' '));
    const pos = (id: string) => out.find((r) => r[0] === id)!.slice(1).map(Number) as [number, number];
    assert.ok(pos(l)[0] < pos(a)[0], 'the left pane is left of the original');
    assert.ok(pos(u)[1] < pos(l)[1] || pos(u)[0] === pos(l)[0], 'the up pane is above the one it split');
    assert.ok(pos(u)[1] < pos(l)[1]);
  } finally {
    eng.killServer();
  }
});

test('stuck: the same failing test twice in a row stops the automatic rounds and the board asks the developer', async () => {
  const { tmp, root } = project();
  setConfig('review.mode', 'turn', 'project', root);
  setConfig('tester.mode', 'auto', 'project', root);
  setConfig('tester.maxRounds', '3', 'project', root);
  const eng = new FakeEngine();
  const socket = path.join(tmp, 'st.sock');
  const d = await startDaemon({ socket, store: new MemoryStore(), engineFor: () => eng, monitorMs: 60_000, reviewerBootMs: 20 });
  const rpc = (m: string, p: Record<string, unknown>, token?: string) => call<any>(m, p, { socket, token });
  const edit = async (b: any, n: number) => {
    await rpc('prompt_context', { prompt: 'work' }, b.token);
    fs.writeFileSync(path.join(root, 'a.ts'), Array.from({ length: n }, (_, i) => `l${i}`).join('\n') + '\n');
    await rpc('record_edit', { path: path.join(root, 'a.ts') }, b.token);
    await rpc('state_put', { state: { goal: 'g', status: 'in_progress', plan: [], next_action: 'n' } }, b.token);
    await rpc('gate_plan', {}, b.token);
    await rpc('gate_report', { failed: [] }, b.token);
    await rpc('turn_end', {}, b.token);
  };
  try {
    const b = await rpc('register', { agent: 'claude', cwd: root, pane: { socket: 'x', id: '%1' } });
    await edit(b, 30);
    const t = await rpc('register', { agent: 'claude', cwd: root, role: 'tester', pane: { socket: 'x', id: '%2' } });
    await rpc('handoff_text', {}, t.token);
    await new Promise((r) => setTimeout(r, 250));
    const fail = { verdict: 'fail', summary: 's', files: [], failures: [{ test: 'same one', message: 'x' }] };
    await rpc('tests_submit', fail, t.token);
    await edit(b, 31);
    await new Promise((r) => setTimeout(r, 1800));
    await rpc('tests_submit', fail, t.token);
    const board = await rpc('cli_board', { cwd: root });
    assert.ok(board.activity.some((a: string) => /is stuck/.test(a)), JSON.stringify(board.activity));
  } finally {
    await d.close();
  }
});
